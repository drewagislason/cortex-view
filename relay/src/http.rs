// Copyright (c) 2026 Drew Gislason

//! A small HTTP/1.1 server: request reading, response writing and routing for the relay.
//!
//! Only `std` is used for networking. The design is the classic C pattern: one thread accepts
//! connections, and each connection is handled on its own thread (`thread::spawn`, which is
//! `pthread_create` underneath). A connection thread reads one request, answers it, and closes
//! the connection (`Connection: close`), except for the live event stream, which stays open.
//!
//! The shared scene lives behind a `Mutex`, the Rust equivalent of a `pthread_mutex_t` guarding
//! a struct. Live-stream clients are listed in the same mutex as channels (`mpsc`, a thread-safe
//! queue). A write locks the mutex, changes the scene, and drops a copy of the event into every
//! client's queue; each stream thread then writes it to its socket and flushes.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{Shutdown, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{Value, json};

use crate::json5;
use crate::scene::{API_VERSION, ApiError, Event, Scene};

/// Largest command body accepted, in bytes (1 MB).
const MAX_BODY: usize = 1024 * 1024;

/// Largest request head (request line plus headers), in bytes.
const MAX_HEAD: usize = 64 * 1024;

/// Seconds between SSE keepalive comments.
const KEEPALIVE: Duration = Duration::from_secs(15);

/// How long a connection may take to send its request.
const READ_TIMEOUT: Duration = Duration::from_secs(30);

/// Relay settings.
#[derive(Debug, Clone)]
pub struct Config {
    /// TCP port to listen on, on both `127.0.0.1` and `[::1]`.
    pub port: u16,
    /// Directory served at `/` (the viewer: `index.html` and `web/`).
    pub web_root: PathBuf,
}

/// Everything shared by the connection threads.
pub struct Shared {
    inner: Mutex<Inner>,
    web_root: PathBuf,
}

struct Inner {
    scene: Scene,
    clients: HashMap<u64, Sender<String>>,
    next_client: u64,
}

/// Current wall-clock time in Unix milliseconds.
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

impl Shared {
    /// Creates the shared state.
    pub fn new(web_root: PathBuf) -> Self {
        Shared {
            inner: Mutex::new(Inner {
                scene: Scene::new(),
                clients: HashMap::new(),
                next_client: 0,
            }),
            web_root,
        }
    }
}

/// A parsed HTTP request.
#[derive(Debug)]
struct Request {
    method: String,
    path: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// Why reading a request failed.
enum ReadError {
    /// Connection closed or timed out before a request arrived.
    Closed,
    /// The request was malformed; reply with this error.
    Bad(ApiError),
}

fn read_request(stream: &TcpStream) -> Result<Request, ReadError> {
    let mut reader = BufReader::new(stream);
    let mut head = Vec::new();
    loop {
        let mut line = Vec::new();
        let n = reader
            .read_until(b'\n', &mut line)
            .map_err(|_| ReadError::Closed)?;
        if n == 0 {
            return Err(ReadError::Closed);
        }
        head.extend_from_slice(&line);
        if head.len() > MAX_HEAD {
            return Err(ReadError::Bad(ApiError::new(
                431,
                "invalid_body",
                "request headers are too large",
            )));
        }
        if line == b"\r\n" || line == b"\n" {
            break;
        }
    }
    let text = String::from_utf8_lossy(&head);
    let mut lines = text.split("\r\n").flat_map(|l| l.split('\n'));
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let (Some(method), Some(target), Some(version)) = (parts.next(), parts.next(), parts.next())
    else {
        return Err(ReadError::Bad(ApiError::body("malformed request line")));
    };
    if !version.starts_with("HTTP/1.") {
        return Err(ReadError::Bad(ApiError::body("unsupported HTTP version")));
    }
    let mut headers = Vec::new();
    for l in lines {
        if l.is_empty() {
            continue;
        }
        if let Some((k, v)) = l.split_once(':') {
            headers.push((k.trim().to_string(), v.trim().to_string()));
        }
    }
    let path = target.split(['?', '#']).next().unwrap_or("").to_string();
    let mut req = Request {
        method: method.to_string(),
        path,
        headers,
        body: Vec::new(),
    };

    if req.header("transfer-encoding").is_some() {
        return Err(ReadError::Bad(ApiError::body(
            "Transfer-Encoding is not supported; send Content-Length",
        )));
    }
    let len: usize = match req.header("content-length") {
        Some(v) => v
            .parse()
            .map_err(|_| ReadError::Bad(ApiError::body("bad Content-Length")))?,
        None => 0,
    };
    if len > MAX_BODY {
        // Read and discard up to 16 MB more so the client can finish sending and then read
        // our 413 reply, instead of seeing the connection drop mid-send.
        let mut left = len.min(16 * 1024 * 1024);
        let mut buf = [0u8; 8192];
        while left > 0 {
            let want = left.min(buf.len());
            match reader.read(&mut buf[..want]) {
                Ok(0) | Err(_) => break,
                Ok(n) => left -= n,
            }
        }
        return Err(ReadError::Bad(ApiError::new(
            413,
            "too_large",
            format!("body is larger than {MAX_BODY} bytes"),
        )));
    }
    req.body = vec![0; len];
    if len > 0 && reader.read_exact(&mut req.body).is_err() {
        return Err(ReadError::Closed);
    }
    Ok(req)
}

/// CORS headers sent on every response.
const CORS: &str = "Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\n\
Access-Control-Allow-Headers: Content-Type, If-Match, If-None-Match\r\n\
Access-Control-Expose-Headers: ETag\r\n";

fn reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        404 => "Not Found",
        405 => "Method Not Allowed",
        409 => "Conflict",
        412 => "Precondition Failed",
        413 => "Content Too Large",
        431 => "Request Header Fields Too Large",
        _ => "Error",
    }
}

/// Writes a complete response and flushes it.
fn respond(
    stream: &mut TcpStream,
    status: u16,
    ctype: &str,
    extra: &str,
    body: &[u8],
    head_only: bool,
) -> std::io::Result<()> {
    let mut head = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: {ctype}\r\nContent-Length: {}\r\n{CORS}{extra}Connection: close\r\n\r\n",
        reason(status),
        body.len()
    );
    if status == 204 {
        head = format!("HTTP/1.1 204 No Content\r\n{CORS}{extra}Connection: close\r\n\r\n");
    }
    stream.write_all(head.as_bytes())?;
    if !head_only {
        stream.write_all(body)?;
    }
    stream.flush()
}

fn respond_json(
    stream: &mut TcpStream,
    status: u16,
    extra: &str,
    v: &Value,
) -> std::io::Result<()> {
    respond(
        stream,
        status,
        "application/json",
        extra,
        v.to_string().as_bytes(),
        false,
    )
}

fn respond_error(stream: &mut TcpStream, e: &ApiError) -> std::io::Result<()> {
    let mut extra = String::new();
    if let Some(seq) = e.etag {
        extra.push_str(&format!("ETag: \"{seq}\"\r\n"));
    }
    if e.status == 405 {
        extra.push_str("Allow: GET, PUT, DELETE, OPTIONS\r\n");
    }
    respond_json(stream, e.status, &extra, &e.to_json())
}

fn not_found(what: &str) -> ApiError {
    ApiError::new(404, "not_found", format!("{what} not found"))
}

fn method_not_allowed(method: &str, path: &str) -> ApiError {
    ApiError::new(
        405,
        "method_not_allowed",
        format!("{method} is not allowed on {path}"),
    )
}

/// Percent-decodes a URL path. Returns `None` for bad escapes or invalid UTF-8.
fn percent_decode(s: &str) -> Option<String> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' {
            let h = s.get(i + 1..i + 3)?;
            if !h.bytes().all(|c| c.is_ascii_hexdigit()) {
                return None;
            }
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Parses a request body as JSON or JSON5 into a JSON object.
fn parse_body(body: &[u8], required: bool) -> Result<Value, ApiError> {
    if body.iter().all(u8::is_ascii_whitespace) {
        if required {
            return Err(ApiError::body("the request body is empty"));
        }
        return Ok(json!({}));
    }
    let text = std::str::from_utf8(body).map_err(|_| ApiError::body("the body is not UTF-8"))?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let json = json5::to_json(text);
    let v: Value = serde_json::from_str(&json)
        .map_err(|e| ApiError::body(format!("the body is not valid JSON or JSON5: {e}")))?;
    if !v.is_object() {
        return Err(ApiError::body("the body must be a JSON object"));
    }
    Ok(v)
}

/// Formats one SSE message.
fn sse_message(name: &str, seq: Option<u64>, data: &Value) -> String {
    // The data line comes right after the event line; the id line follows it.
    let mut s = format!("event: {name}\ndata: {data}\n");
    if let Some(q) = seq {
        s.push_str(&format!("id: {q}\n"));
    }
    s.push('\n');
    s
}

/// Handles one connection: read a request, route it, answer it.
fn handle(mut stream: TcpStream, shared: Arc<Shared>) {
    let _ = stream.set_read_timeout(Some(READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(READ_TIMEOUT));
    let req = match read_request(&stream) {
        Ok(r) => r,
        Err(ReadError::Closed) => return,
        Err(ReadError::Bad(e)) => {
            let _ = respond_error(&mut stream, &e);
            let _ = stream.shutdown(Shutdown::Write);
            return;
        }
    };
    if req.method == "OPTIONS" {
        let _ = respond(&mut stream, 204, "", "", b"", false);
        let _ = stream.shutdown(Shutdown::Write);
        return;
    }
    let Some(path) = percent_decode(&req.path) else {
        let _ = respond_error(
            &mut stream,
            &ApiError::body("bad percent-encoding in the URL"),
        );
        return;
    };

    if path == "/api" || path.starts_with("/api/") {
        if path == "/api/events" && (req.method == "GET" || req.method == "HEAD") {
            stream_events(stream, shared);
            return;
        }
        let r = route_api(&req, &path, &shared);
        let _ = match r {
            Ok((status, extra, body)) => respond(
                &mut stream,
                status,
                if path == "/api/log" && status == 200 {
                    "application/x-ndjson"
                } else {
                    "application/json"
                },
                &extra,
                body.as_bytes(),
                req.method == "HEAD",
            ),
            Err(e) => respond_error(&mut stream, &e),
        };
    } else {
        let r = serve_static(&req, &path, &shared.web_root);
        let _ = match r {
            Ok((ctype, body)) => respond(
                &mut stream,
                200,
                ctype,
                "Cache-Control: no-cache\r\n",
                &body,
                req.method == "HEAD",
            ),
            Err(e) => respond_error(&mut stream, &e),
        };
    }
    let _ = stream.shutdown(Shutdown::Write);
}

type ApiResult = Result<(u16, String, String), ApiError>;

fn route_api(req: &Request, path: &str, shared: &Shared) -> ApiResult {
    let m = req.method.as_str();
    let get = m == "GET" || m == "HEAD";
    let mut inner = shared.inner.lock().unwrap_or_else(|p| p.into_inner());

    let ok_json = |v: Value, seq: Option<u64>| -> ApiResult {
        let extra = seq
            .map(|s| format!("ETag: \"{s}\"\r\n"))
            .unwrap_or_default();
        Ok((200, extra, v.to_string()))
    };

    if path == "/api" {
        if !get {
            return Err(method_not_allowed(m, path));
        }
        let v = json!({
            "name": "cortex-relay",
            "api_version": API_VERSION,
            "seq": inner.scene.seq(),
            "clients": inner.clients.len(),
            "record": null,
        });
        return ok_json(v, None);
    }
    if path == "/api/events" {
        return Err(method_not_allowed(m, path));
    }
    if path == "/api/state" {
        if !get {
            return Err(method_not_allowed(m, path));
        }
        let seq = inner.scene.seq();
        return ok_json(inner.scene.snapshot_json(now_ms()), Some(seq));
    }
    if path == "/api/log" {
        if !get {
            return Err(method_not_allowed(m, path));
        }
        return Ok((200, String::new(), inner.scene.log_ndjson()));
    }
    if path == "/api/objects" {
        if !get {
            return Err(method_not_allowed(m, path));
        }
        let seq = inner.scene.seq();
        let objs = inner.scene.state_json(0)["objects"].clone();
        return ok_json(json!({ "seq": seq, "objects": objs }), Some(seq));
    }
    if let Some(id) = path.strip_prefix("/api/objects/") {
        if id.is_empty() || id.contains('/') {
            return Err(not_found("endpoint"));
        }
        return match m {
            "GET" | "HEAD" => {
                crate::scene::check_id(id)?;
                let seq = inner.scene.seq();
                match inner.scene.object(id) {
                    Some(o) => ok_json(json!({ "seq": seq, "object": o }), Some(seq)),
                    None => {
                        let mut e = not_found(&format!("object '{id}'"));
                        e.field = Some("id".into());
                        Err(e)
                    }
                }
            }
            "PUT" => {
                let data = parse_body(&req.body, true)?;
                inner.scene.check_if_match(req.header("if-match"))?;
                let ev = inner.scene.add_object(id, data, now_ms())?;
                publish(&mut inner, &ev);
                Ok((
                    202,
                    format!("ETag: \"{}\"\r\n", ev.seq),
                    json!({"ok": true, "seq": ev.seq, "type": "object.put", "id": id}).to_string(),
                ))
            }
            "DELETE" => {
                inner.scene.check_if_match(req.header("if-match"))?;
                let ev = inner.scene.delete_object(id, now_ms())?;
                publish(&mut inner, &ev);
                Ok((
                    202,
                    format!("ETag: \"{}\"\r\n", ev.seq),
                    json!({"ok": true, "seq": ev.seq, "type": "object.delete", "id": id})
                        .to_string(),
                ))
            }
            _ => Err(method_not_allowed(m, path)),
        };
    }
    // Known endpoints from later milestones answer 405/501? They are simply not found yet.
    Err(not_found("endpoint"))
}

/// Sends a committed event to every live-stream client. Called with the lock held, so events
/// reach each client in sequence order.
fn publish(inner: &mut Inner, ev: &Event) {
    let msg = sse_message("event", Some(ev.seq), &ev.to_json());
    inner.clients.retain(|_, tx| tx.send(msg.clone()).is_ok());
}

/// Serves `GET /api/events`: hello, snapshot, then live events until the client leaves.
fn stream_events(mut stream: TcpStream, shared: Arc<Shared>) {
    let (tx, rx): (Sender<String>, Receiver<String>) = mpsc::channel();
    // Take the snapshot and subscribe under one lock, so the first live event is seq + 1.
    let (id, hello, snapshot) = {
        let mut inner = shared.inner.lock().unwrap_or_else(|p| p.into_inner());
        let now = now_ms();
        let seq = inner.scene.seq();
        let hello = sse_message(
            "hello",
            None,
            &json!({"api_version": API_VERSION, "server_wall_ms": now, "seq": seq}),
        );
        let snapshot = sse_message("snapshot", Some(seq), &inner.scene.snapshot_json(now));
        let id = inner.next_client;
        inner.next_client += 1;
        inner.clients.insert(id, tx);
        (id, hello, snapshot)
    };
    let _ = stream.set_write_timeout(Some(Duration::from_secs(30)));
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\n\
X-Accel-Buffering: no\r\n{CORS}Connection: close\r\n\r\n"
    );
    // The headers and the first two events go out together and are flushed at once.
    let start = format!("{head}{hello}{snapshot}");
    let mut ok = stream
        .write_all(start.as_bytes())
        .and_then(|_| stream.flush())
        .is_ok();

    // Watch for the client closing its side, so a quiet stream notices disconnects.
    let closed = Arc::new(AtomicBool::new(false));
    if let Ok(mut rs) = stream.try_clone() {
        let closed = closed.clone();
        thread::spawn(move || {
            let mut buf = [0u8; 256];
            let _ = rs.set_read_timeout(None);
            loop {
                match rs.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {}
                }
            }
            closed.store(true, Ordering::Relaxed);
        });
    }

    let mut last_write = Instant::now();
    while ok && !closed.load(Ordering::Relaxed) {
        match rx.recv_timeout(Duration::from_secs(1)) {
            Ok(msg) => {
                ok = stream
                    .write_all(msg.as_bytes())
                    .and_then(|_| stream.flush())
                    .is_ok();
                last_write = Instant::now();
            }
            Err(RecvTimeoutError::Timeout) => {
                if last_write.elapsed() >= KEEPALIVE {
                    ok = stream
                        .write_all(b": keepalive\n\n")
                        .and_then(|_| stream.flush())
                        .is_ok();
                    last_write = Instant::now();
                }
            }
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    let mut inner = shared.inner.lock().unwrap_or_else(|p| p.into_inner());
    inner.clients.remove(&id);
    let _ = stream.shutdown(Shutdown::Both);
}

fn mime_type(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "json" => "application/json",
        "ndjson" | "jsonl" => "application/x-ndjson",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "ico" => "image/x-icon",
        "txt" | "md" => "text/plain; charset=utf-8",
        "wasm" => "application/wasm",
        _ => "application/octet-stream",
    }
}

/// Serves a static file from the web root. Rejects `..` path segments.
fn serve_static(
    req: &Request,
    path: &str,
    root: &Path,
) -> Result<(&'static str, Vec<u8>), ApiError> {
    if req.method != "GET" && req.method != "HEAD" {
        return Err(method_not_allowed(&req.method, path));
    }
    let mut file = root.to_path_buf();
    for seg in path.split('/') {
        if seg.is_empty() || seg == "." {
            continue;
        }
        if seg == ".." || seg.contains('\\') || seg.contains('\0') {
            return Err(not_found("file"));
        }
        file.push(seg);
    }
    if file.is_dir() {
        file.push("index.html");
    }
    // Refuse symlinks that point outside the root.
    if let (Ok(real), Ok(real_root)) = (file.canonicalize(), root.canonicalize())
        && !real.starts_with(&real_root)
    {
        return Err(not_found("file"));
    }
    match std::fs::read(&file) {
        Ok(body) if file.is_file() => Ok((mime_type(&file), body)),
        _ => Err(not_found("file")),
    }
}

/// Binds one loopback listener, or explains why it could not.
fn bind(addr: &str) -> Result<TcpListener, String> {
    TcpListener::bind(addr).map_err(|e| format!("cannot listen on {addr}: {e}"))
}

/// Starts the relay: binds `127.0.0.1:port` and `[::1]:port`, then serves until killed.
///
/// # Errors
///
/// Returns an error message naming the address and port if either address cannot be bound,
/// for example because the port is in use. No other port is tried.
pub fn serve(cfg: &Config) -> Result<(), String> {
    let v4 = bind(&format!("127.0.0.1:{}", cfg.port))?;
    let v6 = bind(&format!("[::1]:{}", cfg.port))?;
    let shared = Arc::new(Shared::new(cfg.web_root.clone()));
    println!(
        "cortex-view-relay {} listening on http://127.0.0.1:{} and http://[::1]:{}",
        env!("CARGO_PKG_VERSION"),
        cfg.port,
        cfg.port
    );
    println!("serving the viewer from {}", cfg.web_root.display());
    let _ = std::io::stdout().flush();
    let s2 = shared.clone();
    thread::spawn(move || accept_loop(v6, s2));
    accept_loop(v4, shared);
    Ok(())
}

fn accept_loop(listener: TcpListener, shared: Arc<Shared>) {
    for conn in listener.incoming() {
        match conn {
            Ok(stream) => {
                let _ = stream.set_nodelay(true);
                let s = shared.clone();
                thread::spawn(move || handle(stream, s));
            }
            Err(_) => thread::sleep(Duration::from_millis(10)),
        }
    }
}

/// Starts the relay on already-bound listeners (used by tests).
pub fn serve_listeners(listeners: Vec<TcpListener>, web_root: PathBuf) -> SocketAddr {
    let shared = Arc::new(Shared::new(web_root));
    let first = listeners[0].local_addr().unwrap();
    for l in listeners {
        let s = shared.clone();
        thread::spawn(move || accept_loop(l, s));
    }
    first
}
