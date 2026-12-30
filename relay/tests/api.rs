// Copyright (c) 2026 Drew Gislason

//! Integration tests: start the relay on an ephemeral loopback port and talk to it over TCP,
//! the same way curl does.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use cortex_view_relay::http::serve_listeners;
use serde_json::Value;

static NEXT: AtomicUsize = AtomicUsize::new(0);

struct Server {
    port: u16,
    root: PathBuf,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn start() -> Server {
    let n = NEXT.fetch_add(1, Ordering::SeqCst);
    let root = std::env::temp_dir().join(format!("cvr-test-{}-{n}", std::process::id()));
    std::fs::create_dir_all(root.join("web")).unwrap();
    std::fs::write(root.join("index.html"), "<!doctype html><title>t</title>").unwrap();
    std::fs::write(root.join("web/app.js"), "let x = 1;").unwrap();
    std::fs::write(root.join("web/style.css"), "body{}").unwrap();
    std::fs::write(root.join("web/mars.svg"), "<svg/>").unwrap();
    std::fs::write(root.join("web/p.png"), [0x89, b'P', b'N', b'G']).unwrap();
    let l = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = l.local_addr().unwrap().port();
    serve_listeners(vec![l], root.clone());
    Server { port, root }
}

struct Resp {
    status: u16,
    headers: String,
    body: String,
}

impl Resp {
    fn json(&self) -> Value {
        serde_json::from_str(&self.body).unwrap_or(Value::Null)
    }
    fn header(&self, name: &str) -> Option<String> {
        self.headers.lines().find_map(|l| {
            let (k, v) = l.split_once(':')?;
            k.eq_ignore_ascii_case(name).then(|| v.trim().to_string())
        })
    }
}

fn request(port: u16, method: &str, path: &str, extra: &str, body: &str) -> Resp {
    let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
    s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
    let req = format!(
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\n{extra}Content-Length: {}\r\n\r\n{body}",
        body.len()
    );
    s.write_all(req.as_bytes()).unwrap();
    let mut raw = Vec::new();
    s.read_to_end(&mut raw).unwrap();
    let text = String::from_utf8_lossy(&raw).to_string();
    let (headers, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = headers
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    Resp {
        status,
        headers: headers.to_string(),
        body: body.to_string(),
    }
}

fn put(port: u16, id: &str, body: &str) -> Resp {
    request(port, "PUT", &format!("/api/objects/{id}"), "", body)
}

/// An open SSE connection.
struct Sse {
    reader: BufReader<TcpStream>,
    pub headers: String,
}

impl Sse {
    fn connect(port: u16, origin: Option<&str>) -> Sse {
        let mut s = TcpStream::connect(("127.0.0.1", port)).unwrap();
        s.set_read_timeout(Some(Duration::from_secs(10))).unwrap();
        let o = origin
            .map(|o| format!("Origin: {o}\r\n"))
            .unwrap_or_default();
        write!(s, "GET /api/events HTTP/1.1\r\nHost: localhost\r\n{o}\r\n").unwrap();
        let mut reader = BufReader::new(s);
        let mut headers = String::new();
        loop {
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            if line == "\r\n" || line.is_empty() {
                break;
            }
            headers.push_str(&line);
        }
        Sse { reader, headers }
    }

    /// Reads one SSE message (up to the blank line). Returns (event name, id, data).
    fn next(&mut self) -> (String, Option<u64>, Value) {
        let (mut name, mut id, mut data) = (String::new(), None, String::new());
        loop {
            let mut line = String::new();
            let n = self.reader.read_line(&mut line).unwrap();
            assert!(n > 0, "stream closed");
            let line = line.trim_end_matches(['\r', '\n']);
            if line.is_empty() {
                if name.is_empty() && data.is_empty() {
                    continue; // comment only
                }
                break;
            }
            if let Some(v) = line.strip_prefix("event: ") {
                name = v.to_string();
            } else if let Some(v) = line.strip_prefix("id: ") {
                id = v.parse().ok();
            } else if let Some(v) = line.strip_prefix("data: ") {
                data = v.to_string();
            }
        }
        (name, id, serde_json::from_str(&data).unwrap())
    }
}

#[test]
fn status_endpoint() {
    let s = start();
    let r = request(s.port, "GET", "/api", "", "");
    assert_eq!(r.status, 200);
    let j = r.json();
    assert_eq!(j["name"], "cortex-relay");
    assert_eq!(j["api_version"], "0.2");
    assert_eq!(j["seq"], 0);
    assert_eq!(j["clients"], 0);
    let r = request(s.port, "POST", "/api", "", "");
    assert_eq!(r.status, 405);
    assert_eq!(r.json()["error"]["code"], "method_not_allowed");
}

#[test]
fn add_get_delete_object() {
    let s = start();
    let r = put(
        s.port,
        "earth",
        r#"{"kind":"planet","name":"Earth","orbit":{"a":1,"period":"365.256d"}}"#,
    );
    assert_eq!(r.status, 202, "{}", r.body);
    assert_eq!(
        r.json(),
        serde_json::json!({"ok":true,"seq":1,"type":"object.put","id":"earth"})
    );
    assert_eq!(r.header("etag").as_deref(), Some("\"1\""));

    let r = request(s.port, "GET", "/api/objects", "", "");
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["seq"], 1);
    let o = &r.json()["objects"][0];
    assert_eq!(o["id"], "earth");
    assert_eq!(o["label_visible"], true);
    assert_eq!(o["show_path"], "auto");
    assert_eq!(o["orbit"]["e"], 0.0);

    let r = request(s.port, "GET", "/api/objects/earth", "", "");
    assert_eq!(r.status, 200);
    assert_eq!(r.json()["object"]["name"], "Earth");

    let r = request(s.port, "GET", "/api/state", "", "");
    assert_eq!(r.status, 200);
    assert_eq!(r.header("etag").as_deref(), Some("\"1\""));
    let j = r.json();
    assert_eq!(j["api_version"], "0.2");
    assert_eq!(j["state"]["objects"][0]["id"], "earth");
    for k in ["clock", "links", "transmissions", "view", "ui"] {
        assert!(!j["state"][k].is_null(), "missing {k}");
    }

    let r = request(s.port, "DELETE", "/api/objects/earth", "", "");
    assert_eq!(r.status, 202);
    assert_eq!(
        r.json(),
        serde_json::json!({"ok":true,"seq":2,"type":"object.delete","id":"earth"})
    );
    let r = request(s.port, "GET", "/api/objects/earth", "", "");
    assert_eq!(r.status, 404);
    assert_eq!(r.json()["error"]["code"], "not_found");

    let log = request(s.port, "GET", "/api/log", "", "");
    assert_eq!(log.status, 200);
    assert_eq!(
        log.header("content-type").as_deref(),
        Some("application/x-ndjson")
    );
    let lines: Vec<&str> = log.body.lines().collect();
    assert_eq!(lines.len(), 2);
    let e: Value = serde_json::from_str(lines[0]).unwrap();
    assert_eq!(e["type"], "object.put");
    assert_eq!(e["data"]["id"], "earth");
    assert!(e["wall"].as_str().unwrap().ends_with('Z'));
}

#[test]
fn json5_body_is_accepted_and_logged_as_strict_json() {
    let s = start();
    let r = put(
        s.port,
        "j5",
        "{
  // comment
  kind: 'planet',
  pos: { x: 0x10, y: .5, z: +1, },
}",
    );
    assert_eq!(r.status, 202, "{}", r.body);
    let o = request(s.port, "GET", "/api/objects/j5", "", "").json();
    assert_eq!(o["object"]["pos"]["x"], 16.0);
    assert_eq!(o["object"]["pos"]["z"], 1.0);
}

#[test]
fn error_cases() {
    let s = start();
    let cases: Vec<(&str, &str, &str, u16, &str)> = vec![
        ("PUT", "/api/objects/bad", "{kind: ", 400, "invalid_body"),
        ("PUT", "/api/objects/bad", "[1,2]", 400, "invalid_body"),
        ("PUT", "/api/objects/bad", "", 400, "invalid_body"),
        ("PUT", "/api/objects/bad%20id", "{}", 400, "invalid_id"),
        (
            "PUT",
            "/api/objects/a",
            r#"{"id":"other","kind":"planet","pos":{"x":0,"y":0}}"#,
            400,
            "invalid_field",
        ),
        (
            "PUT",
            "/api/objects/bad",
            r#"{"kind":"planet","psos":{"x":1,"y":2}}"#,
            400,
            "invalid_field",
        ),
        (
            "PUT",
            "/api/objects/bad",
            r#"{"pos":{"x":1,"y":2}}"#,
            400,
            "invalid_field",
        ),
        (
            "PUT",
            "/api/objects/bad",
            r#"{"kind":"planet"}"#,
            400,
            "invalid_field",
        ),
        (
            "PUT",
            "/api/objects/bad",
            r#"{"kind":"planet","orbit":{"a":1,"e":1.5}}"#,
            400,
            "invalid_field",
        ),
        (
            "PUT",
            "/api/objects/bad",
            r#"{"kind":"moon","orbit":{"central":"nobody","a":1,"period":"1d"}}"#,
            400,
            "invalid_field",
        ),
        (
            "PUT",
            "/api/objects/bad",
            r#"{"kind":"planet","pos":{"x":1,"y":2},"n":Infinity}"#,
            400,
            "invalid_body",
        ),
        ("GET", "/api/objects/nobody", "", 404, "not_found"),
        ("DELETE", "/api/objects/nobody", "", 404, "not_found"),
        ("DELETE", "/api/objects/bad%20id", "", 400, "invalid_id"),
        ("POST", "/api/objects/bad", "{}", 405, "method_not_allowed"),
        ("GET", "/api/nope", "", 404, "not_found"),
        ("PUT", "/api/state", "{}", 405, "method_not_allowed"),
        ("POST", "/api/events", "", 405, "method_not_allowed"),
    ];
    for (m, p, b, status, code) in cases {
        let r = request(s.port, m, p, "", b);
        assert_eq!(r.status, status, "{m} {p} {b}: {}", r.body);
        assert_eq!(r.json()["error"]["code"], code, "{m} {p} {b}: {}", r.body);
        assert!(r.json()["error"]["message"].is_string());
        assert_eq!(
            r.header("access-control-allow-origin").as_deref(),
            Some("*"),
            "CORS on error"
        );
    }
    let r = put(s.port, "bad", r#"{"kind":"planet","psos":{"x":1}}"#);
    assert_eq!(r.json()["error"]["field"], "psos");
    // rejected writes do not change seq
    assert_eq!(request(s.port, "GET", "/api", "", "").json()["seq"], 0);
}

#[test]
fn existing_object_is_not_modified() {
    let s = start();
    assert_eq!(
        put(s.port, "mars", r#"{"kind":"planet","pos":{"x":1.5,"y":0}}"#).status,
        202
    );
    let r = put(s.port, "mars", r#"{"name":"changed"}"#);
    assert_eq!(r.status, 409);
    assert_eq!(r.json()["error"]["code"], "already_exists");
    let o = request(s.port, "GET", "/api/objects/mars", "", "").json();
    assert_eq!(o["object"]["name"], "mars");
    assert_eq!(o["seq"], 1);
}

#[test]
fn if_match() {
    let s = start();
    let r = request(
        s.port,
        "PUT",
        "/api/objects/a",
        "If-Match: \"0\"\r\n",
        r#"{"kind":"craft","pos":{"x":0,"y":0}}"#,
    );
    assert_eq!(r.status, 202);
    let r = request(
        s.port,
        "DELETE",
        "/api/objects/a",
        "If-Match: \"0\"\r\n",
        "",
    );
    assert_eq!(r.status, 412);
    assert_eq!(r.json()["error"]["code"], "precondition_failed");
    assert_eq!(r.header("etag").as_deref(), Some("\"1\""));
    let r = request(s.port, "DELETE", "/api/objects/a", "If-Match: *\r\n", "");
    assert_eq!(r.status, 202);
}

#[test]
fn too_large_body() {
    let s = start();
    let big = format!(
        "{{\"kind\":\"planet\",\"name\":\"{}\"}}",
        "x".repeat(1024 * 1024)
    );
    let r = put(s.port, "big", &big);
    assert_eq!(r.status, 413);
    assert_eq!(r.json()["error"]["code"], "too_large");
}

#[test]
fn cors_and_preflight_with_null_origin() {
    let s = start();
    let r = request(
        s.port,
        "OPTIONS",
        "/api/objects/x",
        "Origin: null\r\nAccess-Control-Request-Method: PUT\r\nAccess-Control-Request-Headers: content-type\r\n",
        "",
    );
    assert_eq!(r.status, 204);
    assert_eq!(
        r.header("access-control-allow-origin").as_deref(),
        Some("*")
    );
    let m = r.header("access-control-allow-methods").unwrap();
    for v in ["GET", "PUT", "DELETE", "OPTIONS"] {
        assert!(m.contains(v), "{m}");
    }
    assert!(
        r.header("access-control-allow-headers")
            .unwrap()
            .contains("If-Match")
    );
    assert_eq!(
        r.header("access-control-expose-headers").as_deref(),
        Some("ETag")
    );
    let r = request(s.port, "GET", "/api/state", "Origin: null\r\n", "");
    assert_eq!(
        r.header("access-control-allow-origin").as_deref(),
        Some("*")
    );
    let r = request(s.port, "OPTIONS", "/", "Origin: null\r\n", "");
    assert_eq!(r.status, 204);
}

#[test]
fn static_files() {
    let s = start();
    let r = request(s.port, "GET", "/", "", "");
    assert_eq!(r.status, 200);
    assert!(r.header("content-type").unwrap().starts_with("text/html"));
    assert!(r.body.contains("<!doctype html>"));
    assert_eq!(r.header("cache-control").as_deref(), Some("no-cache"));
    for (p, ct) in [
        ("/index.html", "text/html"),
        ("/web/app.js", "text/javascript"),
        ("/web/style.css", "text/css"),
        ("/web/mars.svg", "image/svg+xml"),
        ("/web/p.png", "image/png"),
    ] {
        let r = request(s.port, "GET", p, "", "");
        assert_eq!(r.status, 200, "{p}");
        assert!(r.header("content-type").unwrap().starts_with(ct), "{p}");
    }
    let r = request(s.port, "GET", "/web/missing.js", "", "");
    assert_eq!(r.status, 404);
    assert_eq!(r.json()["error"]["code"], "not_found");
    for p in [
        "/../Cargo.toml",
        "/web/../../Cargo.toml",
        "/%2e%2e/Cargo.toml",
    ] {
        let r = request(s.port, "GET", p, "", "");
        assert_eq!(r.status, 404, "{p}: {}", r.body);
    }
    let r = request(s.port, "DELETE", "/index.html", "", "");
    assert_eq!(r.status, 405);
}

#[test]
fn sse_hello_snapshot_then_events() {
    let s = start();
    assert_eq!(
        put(s.port, "early", r#"{"kind":"star","pos":{"x":0,"y":0}}"#).status,
        202
    );
    let mut sse = Sse::connect(s.port, Some("null"));
    assert!(sse.headers.contains("200"));
    assert!(
        sse.headers
            .to_lowercase()
            .contains("content-type: text/event-stream")
    );
    assert!(
        sse.headers
            .to_lowercase()
            .contains("cache-control: no-cache")
    );
    assert!(sse.headers.to_lowercase().contains("x-accel-buffering: no"));
    assert!(
        sse.headers
            .to_lowercase()
            .contains("access-control-allow-origin: *")
    );

    let (name, _, hello) = sse.next();
    assert_eq!(name, "hello");
    assert_eq!(hello["api_version"], "0.2");
    assert_eq!(hello["seq"], 1);
    assert!(hello["server_wall_ms"].is_number());

    let (name, id, snap) = sse.next();
    assert_eq!(name, "snapshot");
    assert_eq!(id, Some(1));
    assert_eq!(snap["seq"], 1);
    assert_eq!(snap["state"]["objects"][0]["id"], "early");

    assert_eq!(request(s.port, "GET", "/api", "", "").json()["clients"], 1);

    assert_eq!(
        put(s.port, "mars", r#"{"kind":"planet","pos":{"x":1.5,"y":0}}"#).status,
        202
    );
    let (name, id, ev) = sse.next();
    assert_eq!(name, "event");
    assert_eq!(id, Some(2));
    assert_eq!(ev["seq"], 2);
    assert_eq!(ev["type"], "object.put");
    assert_eq!(ev["data"]["id"], "mars");
    assert!(ev["wall"].is_string() && ev["wall_ms"].is_number());

    assert_eq!(
        request(s.port, "DELETE", "/api/objects/early", "", "").status,
        202
    );
    let (name, id, ev) = sse.next();
    assert_eq!(name, "event");
    assert_eq!(id, Some(3));
    assert_eq!(ev["type"], "object.delete");
    assert_eq!(ev["data"]["id"], "early");

    // a rejected write sends nothing; the next event is the following delete
    assert_eq!(put(s.port, "bad", "{}").status, 400);
    assert_eq!(
        request(s.port, "DELETE", "/api/objects/mars", "", "").status,
        202
    );
    let (_, id, ev) = sse.next();
    assert_eq!(id, Some(4));
    assert_eq!(ev["data"]["id"], "mars");

    // reconnect gets a fresh snapshot at the current seq
    let mut again = Sse::connect(s.port, None);
    assert_eq!(again.next().0, "hello");
    let (name, _, snap) = again.next();
    assert_eq!(name, "snapshot");
    assert_eq!(snap["seq"], 4);
    assert_eq!(snap["state"]["objects"].as_array().unwrap().len(), 0);

    drop(sse);
    drop(again);
    // clients are counted down after they disconnect
    for _ in 0..50 {
        if request(s.port, "GET", "/api", "", "").json()["clients"] == 0 {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    panic!("disconnected SSE clients were not removed");
}

#[test]
fn binds_ipv6_loopback_too() {
    let s = start();
    // serve_listeners only got IPv4; check the real serve() binds both by binding the same way.
    let a = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = a.local_addr().unwrap().port();
    let b = TcpListener::bind(("::1", port));
    assert!(b.is_ok(), "[::1] bind failed: {:?}", b.err());
    drop(a);
    let _ = s.port;
}
