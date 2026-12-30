// Copyright (c) 2026 Drew Gislason

//! The scene: the objects the relay holds, and the rules for adding and deleting them.
//!
//! The relay is the "model" in the model/view/controller split: it keeps the authoritative
//! list of objects, gives every committed change a sequence number (`seq`), and hands the
//! change to every connected browser. In C terms this module is a struct holding an array of
//! objects plus functions that validate a command and then apply it.
//!
//! This first milestone supports adding an object (`object.put` on a new id) and deleting an
//! object (`object.delete`). Changing an existing object is deliberately refused for now; see
//! [`Scene::add_object`].

use serde_json::{Map, Value, json};

/// API version reported by `GET /api`, `hello` events and snapshots.
pub const API_VERSION: &str = "0.2";

/// Largest number of objects in one scene.
pub const MAX_OBJECTS: usize = 2000;

/// Largest number of waypoints in one path.
pub const MAX_WAYPOINTS: usize = 20000;

/// Kilometres in one astronomical unit.
const AU_KM: f64 = 149_597_870.7;

/// The Sun's gravitational parameter, km^3/s^2; the default central body for orbits.
const GM_SUN: f64 = 1.327_124_400_18e11;

/// Default scene epoch: J2000, 2000-01-01T12:00:00Z.
const DEFAULT_EPOCH: &str = "2000-01-01T12:00:00Z";

/// Unix seconds of the default epoch.
const DEFAULT_EPOCH_UNIX: f64 = 946_728_000.0;

const KINDS: [&str; 8] = [
    "star", "planet", "moon", "dwarf", "asteroid", "comet", "craft", "relay",
];

const OBJECT_KEYS: [&str; 15] = [
    "id",
    "kind",
    "name",
    "label",
    "label_visible",
    "color",
    "radius_hint",
    "radius_km",
    "image",
    "trail",
    "show_path",
    "pos",
    "t",
    "path",
    "orbit",
];

/// An API error: an HTTP status plus the JSON error body fields `code`, `message` and
/// optionally `field`.
#[derive(Debug, Clone, PartialEq)]
pub struct ApiError {
    /// HTTP status code, for example 400 or 404.
    pub status: u16,
    /// Machine-readable error code, for example `"invalid_field"`.
    pub code: &'static str,
    /// Human-readable explanation.
    pub message: String,
    /// Name of the offending field, when there is one.
    pub field: Option<String>,
    /// Current `ETag` to return with a 412 response.
    pub etag: Option<u64>,
}

impl ApiError {
    /// Builds an error without a field name.
    pub fn new(status: u16, code: &'static str, message: impl Into<String>) -> Self {
        ApiError {
            status,
            code,
            message: message.into(),
            field: None,
            etag: None,
        }
    }

    /// Builds a 400 `invalid_field` error naming `field`.
    pub fn field(field: impl Into<String>, message: impl Into<String>) -> Self {
        let mut e = ApiError::new(400, "invalid_field", message);
        e.field = Some(field.into());
        e
    }

    /// Builds a 400 `invalid_body` error.
    pub fn body(message: impl Into<String>) -> Self {
        ApiError::new(400, "invalid_body", message)
    }

    /// The JSON error body, `{"error":{"code":...,"message":...,"field":...}}`.
    pub fn to_json(&self) -> Value {
        let mut err = Map::new();
        err.insert("code".into(), json!(self.code));
        err.insert("message".into(), json!(self.message));
        if let Some(f) = &self.field {
            err.insert("field".into(), json!(f));
        }
        json!({ "error": err })
    }
}

/// One committed change, as logged and as sent on the live stream.
#[derive(Debug, Clone)]
pub struct Event {
    /// Sequence number, starting at 1 for the first change.
    pub seq: u64,
    /// Relay wall-clock time in Unix milliseconds.
    pub wall_ms: u64,
    /// Command type, `"object.put"` or `"object.delete"`.
    pub kind: String,
    /// Command data, including the `id`.
    pub data: Value,
}

impl Event {
    /// The event envelope `{"seq":..,"wall":..,"wall_ms":..,"type":..,"data":{..}}`.
    pub fn to_json(&self) -> Value {
        json!({
            "seq": self.seq,
            "wall": format_wall(self.wall_ms),
            "wall_ms": self.wall_ms,
            "type": self.kind,
            "data": self.data,
        })
    }
}

/// The scene held by the relay.
#[derive(Debug, Default)]
pub struct Scene {
    seq: u64,
    objects: Vec<Value>,
    log: Vec<Event>,
}

impl Scene {
    /// Creates an empty scene with `seq` 0.
    pub fn new() -> Self {
        Scene::default()
    }

    /// Sequence number of the last committed change (0 if none).
    pub fn seq(&self) -> u64 {
        self.seq
    }

    /// Number of objects in the scene.
    pub fn len(&self) -> usize {
        self.objects.len()
    }

    /// True if the scene has no objects.
    pub fn is_empty(&self) -> bool {
        self.objects.is_empty()
    }

    fn position(&self, id: &str) -> Option<usize> {
        self.objects
            .iter()
            .position(|o| o["id"].as_str() == Some(id))
    }

    /// Returns the canonical form of the object named `id`, if it exists.
    pub fn object(&self, id: &str) -> Option<&Value> {
        self.position(id).map(|i| &self.objects[i])
    }

    /// Checks an optional `If-Match` header value against the current sequence number.
    ///
    /// `*` always matches. A quoted or bare decimal sequence number must equal the current
    /// `seq`. Anything else fails the precondition.
    ///
    /// # Errors
    ///
    /// Returns 412 `precondition_failed` when the header does not match.
    pub fn check_if_match(&self, header: Option<&str>) -> Result<(), ApiError> {
        let Some(h) = header else { return Ok(()) };
        let h = h.trim();
        if h == "*" {
            return Ok(());
        }
        let inner = h
            .strip_prefix('"')
            .and_then(|s| s.strip_suffix('"'))
            .unwrap_or(h);
        if !inner.is_empty()
            && inner.bytes().all(|b| b.is_ascii_digit())
            && inner.parse::<u64>().ok() == Some(self.seq)
        {
            return Ok(());
        }
        let mut e = ApiError::new(
            412,
            "precondition_failed",
            format!("If-Match {h} does not match the current seq {}", self.seq),
        );
        e.etag = Some(self.seq);
        Err(e)
    }

    /// Adds a new object. `data` is the request body; `id` comes from the URL.
    ///
    /// The body is validated exactly as the viewer validates `object.put`. On success the
    /// object is stored in canonical form, `seq` increases by 1, and the committed event is
    /// returned so the caller can send it to browsers.
    ///
    /// Milestone limit: if an object with this id already exists, the request is refused with
    /// 409 `already_exists`, because modifying objects is not implemented yet.
    ///
    /// # Errors
    ///
    /// 400 for an invalid id, body or field, or when the scene already holds 2000 objects;
    /// 409 when the object already exists.
    pub fn add_object(&mut self, id: &str, data: Value, wall_ms: u64) -> Result<Event, ApiError> {
        check_id(id)?;
        let Value::Object(mut d) = data else {
            return Err(ApiError::body("the body must be a JSON object"));
        };
        if let Some(bid) = d.get("id")
            && bid.as_str() != Some(id)
        {
            let mut e = ApiError::field("id", "body id does not match the id in the URL");
            e.code = "invalid_field";
            return Err(e);
        }
        d.insert("id".into(), json!(id));

        if self.position(id).is_some() {
            return Err(ApiError::new(
                409,
                "already_exists",
                format!(
                    "object '{id}' already exists; modifying objects is not supported in this milestone"
                ),
            ));
        }
        if self.objects.len() >= MAX_OBJECTS {
            return Err(ApiError::new(
                400,
                "limit_reached",
                format!("at most {MAX_OBJECTS} objects"),
            ));
        }
        let obj = self.build_object(id, &d)?;
        self.objects.push(obj);
        let mut logged = d;
        Ok(self.commit(
            "object.put",
            Value::Object(std::mem::take(&mut logged)),
            wall_ms,
        ))
    }

    /// Deletes the object named `id`.
    ///
    /// # Errors
    ///
    /// 400 `invalid_id` for a malformed id; 404 `not_found` if no such object exists.
    pub fn delete_object(&mut self, id: &str, wall_ms: u64) -> Result<Event, ApiError> {
        check_id(id)?;
        let Some(i) = self.position(id) else {
            let mut e = ApiError::new(404, "not_found", format!("object '{id}' does not exist"));
            e.field = Some("id".into());
            return Err(e);
        };
        self.objects.remove(i);
        Ok(self.commit("object.delete", json!({ "id": id }), wall_ms))
    }

    fn commit(&mut self, kind: &str, data: Value, wall_ms: u64) -> Event {
        self.seq += 1;
        let ev = Event {
            seq: self.seq,
            wall_ms,
            kind: kind.to_string(),
            data,
        };
        self.log.push(ev.clone());
        ev
    }

    /// The committed events since the relay started, as NDJSON (one JSON object per line).
    pub fn log_ndjson(&self) -> String {
        let mut s = String::new();
        for ev in &self.log {
            s.push_str(&ev.to_json().to_string());
            s.push('\n');
        }
        s
    }

    /// The `state` object of a snapshot: clock, objects, links, transmissions, view and UI.
    pub fn state_json(&self, wall_ms: u64) -> Value {
        json!({
            "clock": {
                "t": 0,
                "rate": 1,
                "paused": false,
                "epoch": DEFAULT_EPOCH,
                "anchor_wall_ms": wall_ms,
            },
            "objects": self.objects,
            "links": [],
            "transmissions": [],
            "view": {
                "zoom": null, "tilt": 0, "rotation": 0,
                "center": {"x": 0, "y": 0, "z": 0}, "follow": null,
                "orbits": true, "paths": true, "trails": true, "labels": true, "grid": true,
            },
            "ui": {
                "status": true, "clock": true, "time": true, "view": true, "layers": true,
                "legend": true, "transmissions": true, "info": true, "replay": true,
                "gestures": true,
            },
        })
    }

    /// The full snapshot document returned by `GET /api/state` and sent as the SSE
    /// `snapshot` event.
    pub fn snapshot_json(&self, wall_ms: u64) -> Value {
        json!({
            "api_version": API_VERSION,
            "seq": self.seq,
            "wall": format_wall(wall_ms),
            "wall_ms": wall_ms,
            "state": self.state_json(wall_ms),
        })
    }

    /// Validates a new object's fields and returns its canonical form.
    fn build_object(&self, id: &str, d: &Map<String, Value>) -> Result<Value, ApiError> {
        for k in d.keys() {
            if !OBJECT_KEYS.contains(&k.as_str()) {
                return Err(ApiError::field(k.clone(), format!("unknown field \"{k}\"")));
            }
        }
        let Some(kind) = d.get("kind") else {
            return Err(ApiError::field(
                "kind",
                format!(
                    "kind is required when creating an object ({})",
                    KINDS.join("|")
                ),
            ));
        };
        let kind_ok = kind.as_str().is_some_and(|k| KINDS.contains(&k));
        if !kind_ok {
            return Err(ApiError::field(
                "kind",
                format!("must be one of {}", KINDS.join(", ")),
            ));
        }

        let mut o = Map::new();
        o.insert("id".into(), json!(id));
        o.insert("kind".into(), kind.clone());
        o.insert("name".into(), json!(id));
        o.insert("label".into(), Value::Null);
        o.insert("label_visible".into(), json!(true));
        o.insert("color".into(), Value::Null);
        o.insert("radius_hint".into(), Value::Null);
        o.insert("radius_km".into(), Value::Null);
        o.insert("image".into(), Value::Null);
        o.insert("trail".into(), json!(false));
        o.insert("show_path".into(), json!("auto"));

        if let Some(v) = d.get("name") {
            o.insert("name".into(), json!(check_text("name", v, 128)?));
        }
        if let Some(v) = d.get("label") {
            let l = if v.is_null() {
                Value::Null
            } else {
                json!(check_text("label", v, 256)?)
            };
            o.insert("label".into(), l);
        }
        if let Some(v) = d.get("label_visible") {
            if !v.is_boolean() {
                return Err(ApiError::field("label_visible", "must be true or false"));
            }
            o.insert("label_visible".into(), v.clone());
        }
        if let Some(v) = d.get("color") {
            o.insert("color".into(), json!(check_color("color", v)?));
        }
        if let Some(v) = d.get("radius_hint") {
            o.insert(
                "radius_hint".into(),
                json!(in_range("radius_hint", v, 0.5, 200.0)?),
            );
        }
        if let Some(v) = d.get("radius_km") {
            match v.as_f64() {
                Some(r) if r > 0.0 => o.insert("radius_km".into(), json!(r)),
                _ => return Err(ApiError::field("radius_km", "must be > 0")),
            };
        }
        if let Some(v) = d.get("image") {
            let img = if v.is_null() {
                Value::Null
            } else {
                build_image(v)?
            };
            o.insert("image".into(), img);
        }
        if let Some(v) = d.get("trail") {
            let t = if v == &json!(true) {
                json!(true)
            } else if v == &json!(false) || v.is_null() {
                json!(false)
            } else {
                let s = parse_dur("trail", v)?;
                if s < 0.0 {
                    return Err(ApiError::field("trail", "must be >= 0"));
                }
                json!(s)
            };
            o.insert("trail".into(), t);
        }
        if let Some(v) = d.get("show_path") {
            let m = match v {
                Value::Bool(true) => "on",
                Value::Bool(false) => "off",
                Value::String(s) if s == "auto" => "auto",
                Value::String(s) if s == "on" => "on",
                Value::String(s) if s == "off" => "off",
                _ => {
                    return Err(ApiError::field(
                        "show_path",
                        "must be true, false or \"auto\"",
                    ));
                }
            };
            o.insert("show_path".into(), json!(m));
        }

        let n_motion = ["pos", "path", "orbit"]
            .iter()
            .filter(|k| d.contains_key(**k))
            .count();
        if n_motion > 1 {
            return Err(ApiError::field(
                "pos",
                "give only one of \"pos\", \"path\" or \"orbit\" per command",
            ));
        }
        if d.contains_key("t") && !d.contains_key("pos") {
            return Err(ApiError::field(
                "t",
                "\"t\" only goes together with \"pos\" (a timestamped waypoint)",
            ));
        }
        if let Some(p) = d.get("pos") {
            let v = check_vec("pos", p)?;
            if let Some(t) = d.get("t") {
                // pos plus t: a single timestamped waypoint, stored as a cubic path
                let t = parse_time("t", t)?;
                o.insert(
                    "path".into(),
                    json!({"interp": "cubic", "points": [{"t": t, "pos": v}]}),
                );
            } else {
                o.insert("pos".into(), v);
            }
        } else if let Some(p) = d.get("path") {
            o.insert("path".into(), build_path(p)?);
        } else if let Some(orb) = d.get("orbit") {
            o.insert("orbit".into(), self.build_orbit(id, orb)?);
        } else {
            return Err(ApiError::field(
                "pos",
                "a new object needs a position: give \"pos\", \"path\" or \"orbit\"",
            ));
        }
        Ok(Value::Object(o))
    }

    fn build_orbit(&self, self_id: &str, o: &Value) -> Result<Value, ApiError> {
        let Some(o) = o.as_object() else {
            return Err(ApiError::field("orbit", "must be an object"));
        };
        const KEYS: [&str; 12] = [
            "central",
            "ref",
            "phase_deg",
            "a",
            "e",
            "i",
            "raan",
            "argp",
            "m0",
            "epoch",
            "period",
            "gm",
        ];
        for k in o.keys() {
            if !KEYS.contains(&k.as_str()) {
                return Err(ApiError::field(
                    format!("orbit.{k}"),
                    format!("unknown field \"{k}\""),
                ));
            }
        }
        if let Some(r) = o.get("ref") {
            for k in o.keys() {
                if k != "ref" && k != "phase_deg" {
                    return Err(ApiError::field(
                        "orbit",
                        "with \"ref\" only \"phase_deg\" may be given",
                    ));
                }
            }
            let Some(r) = r.as_str() else {
                return Err(ApiError::field("orbit.ref", "must be an object id"));
            };
            if r == self_id {
                return Err(ApiError::field(
                    "orbit.ref",
                    "an object cannot reference its own orbit",
                ));
            }
            let target = self.object(r).ok_or_else(|| {
                ApiError::field(
                    "orbit.ref",
                    format!("unknown object '{r}'; create it first"),
                )
            })?;
            let explicit = target.get("orbit").is_some_and(|t| t.get("ref").is_none());
            if !explicit {
                return Err(ApiError::field(
                    "orbit.ref",
                    format!("object '{r}' has no explicit orbit (elements) to copy"),
                ));
            }
            let phase = match o.get("phase_deg") {
                Some(p) => in_range("orbit.phase_deg", p, -3600.0, 3600.0)?,
                None => 0.0,
            };
            return Ok(json!({ "ref": r, "phase_deg": phase }));
        }
        if o.contains_key("phase_deg") {
            return Err(ApiError::field(
                "orbit.phase_deg",
                "phase_deg is only used together with \"ref\"",
            ));
        }
        let Some(a_v) = o.get("a") else {
            return Err(ApiError::field(
                "orbit.a",
                "semi-major axis \"a\" (AU) is required",
            ));
        };
        let a = in_range("orbit.a", a_v, 1e-9, 1e5)?;
        let e = match o.get("e") {
            Some(v) => in_range("orbit.e", v, 0.0, 0.99999)?,
            None => 0.0,
        };
        let mut central: Option<String> = None;
        if let Some(c) = o.get("central")
            && !c.is_null()
        {
            let Some(c) = c.as_str() else {
                return Err(ApiError::field("orbit.central", "must be an object id"));
            };
            if c == self_id {
                return Err(ApiError::field(
                    "orbit.central",
                    "an object cannot orbit itself",
                ));
            }
            if self.object(c).is_none() {
                return Err(ApiError::field(
                    "orbit.central",
                    format!("unknown object '{c}'; create it first"),
                ));
            }
            central = Some(c.to_string());
        }
        if o.contains_key("period") && o.contains_key("gm") {
            return Err(ApiError::field(
                "orbit",
                "give either \"period\" or \"gm\", not both",
            ));
        }
        let period = if let Some(p) = o.get("period") {
            parse_dur("orbit.period", p)?
        } else if o.contains_key("gm") || central.is_none() {
            let gm = match o.get("gm") {
                Some(g) => match g.as_f64() {
                    Some(g) if g > 0.0 => g,
                    _ => {
                        return Err(ApiError::field("orbit.gm", "gm (km^3/s^2) must be > 0"));
                    }
                },
                None => GM_SUN,
            };
            let ak = a * AU_KM;
            std::f64::consts::TAU * (ak * ak * ak / gm).sqrt()
        } else {
            return Err(ApiError::field(
                "orbit",
                "an orbit around another object needs \"period\" or \"gm\"",
            ));
        };
        if !period.is_finite() || period <= 0.0 {
            return Err(ApiError::field("orbit.period", "period must be > 0"));
        }
        let num = |k: &str, def: f64, lo: f64, hi: f64| -> Result<f64, ApiError> {
            match o.get(k) {
                Some(v) => in_range(&format!("orbit.{k}"), v, lo, hi),
                None => Ok(def),
            }
        };
        let epoch = match o.get("epoch") {
            Some(v) => parse_time("orbit.epoch", v)?,
            None => 0.0,
        };
        let mut out = Map::new();
        out.insert("a".into(), json!(a));
        out.insert("e".into(), json!(e));
        out.insert("i".into(), json!(num("i", 0.0, -360.0, 360.0)?));
        out.insert("raan".into(), json!(num("raan", 0.0, -3600.0, 3600.0)?));
        out.insert("argp".into(), json!(num("argp", 0.0, -3600.0, 3600.0)?));
        out.insert("m0".into(), json!(num("m0", 0.0, -3.6e6, 3.6e6)?));
        out.insert("epoch".into(), json!(epoch));
        out.insert("period".into(), json!(period));
        if let Some(c) = central {
            out.insert("central".into(), json!(c));
        }
        Ok(Value::Object(out))
    }
}

/// Checks that `id` is 1-64 characters from `A-Z a-z 0-9 _ - .`.
///
/// # Errors
///
/// 400 `invalid_id` if not.
pub fn check_id(id: &str) -> Result<(), ApiError> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-' || b == b'.');
    if ok {
        Ok(())
    } else {
        let mut e = ApiError::new(
            400,
            "invalid_id",
            "object id must be 1-64 characters from A-Z a-z 0-9 _ - .",
        );
        e.field = Some("id".into());
        Err(e)
    }
}

fn check_text(field: &str, v: &Value, max: usize) -> Result<String, ApiError> {
    match v.as_str() {
        Some(s) if s.chars().count() <= max => Ok(s.to_string()),
        Some(_) => Err(ApiError::field(
            field,
            format!("text is longer than {max} characters"),
        )),
        None => Err(ApiError::field(field, "must be a string")),
    }
}

fn check_color(field: &str, v: &Value) -> Result<String, ApiError> {
    let bad = || {
        ApiError::field(
            field,
            "color must be #rgb, #rrggbb, #rrggbbaa or a CSS color name",
        )
    };
    let Some(c) = v.as_str() else {
        return Err(bad());
    };
    if let Some(hex) = c.strip_prefix('#') {
        let ok = matches!(hex.len(), 3 | 4 | 6 | 8) && hex.bytes().all(|b| b.is_ascii_hexdigit());
        return if ok { Ok(c.to_string()) } else { Err(bad()) };
    }
    let ok = (3..=24).contains(&c.len()) && c.bytes().all(|b| b.is_ascii_alphabetic());
    if ok { Ok(c.to_string()) } else { Err(bad()) }
}

fn in_range(field: &str, v: &Value, lo: f64, hi: f64) -> Result<f64, ApiError> {
    match v.as_f64() {
        Some(n) if n >= lo && n <= hi => Ok(n),
        _ => Err(ApiError::field(
            field,
            format!("must be a number between {lo} and {hi}"),
        )),
    }
}

fn check_vec(field: &str, v: &Value) -> Result<Value, ApiError> {
    let Some(m) = v.as_object() else {
        return Err(ApiError::field(
            field,
            "must be an object like {\"x\":1,\"y\":0,\"z\":0}",
        ));
    };
    for k in m.keys() {
        if k != "x" && k != "y" && k != "z" {
            return Err(ApiError::field(
                format!("{field}.{k}"),
                "unknown coordinate (use x, y, z)",
            ));
        }
    }
    let mut out = Map::new();
    for k in ["x", "y", "z"] {
        let n = match m.get(k) {
            None if k == "z" => 0.0,
            Some(x) => match x.as_f64() {
                Some(n) if n.abs() <= 1e5 => n,
                _ => {
                    return Err(ApiError::field(
                        format!("{field}.{k}"),
                        "must be a finite number within +-100000",
                    ));
                }
            },
            None => {
                return Err(ApiError::field(
                    format!("{field}.{k}"),
                    "must be a finite number within +-100000",
                ));
            }
        };
        out.insert(k.into(), json!(n));
    }
    Ok(Value::Object(out))
}

fn check_url(field: &str, v: Option<&Value>) -> Result<String, ApiError> {
    let bad = || {
        ApiError::field(
            field,
            "image url must be http(s), a data:image/ URI, or a relative path like web/img/mars.svg",
        )
    };
    let Some(u) = v.and_then(Value::as_str) else {
        return Err(bad());
    };
    if u.is_empty() || u.chars().count() > 4096 {
        return Err(bad());
    }
    if let Some(colon) = u.find(':') {
        let scheme = u[..colon].to_ascii_lowercase();
        let lower = u.to_ascii_lowercase();
        let slash_before = u[..colon].contains('/');
        if !slash_before
            && !(scheme == "http" || scheme == "https" || lower.starts_with("data:image/"))
        {
            return Err(bad());
        }
    }
    Ok(u.to_string())
}

fn build_image(raw: &Value) -> Result<Value, ApiError> {
    if let Some(s) = raw.as_str() {
        let _ = s;
        return Ok(json!({ "url": check_url("image.url", Some(raw))?, "lod": [] }));
    }
    let Some(m) = raw.as_object() else {
        return Err(ApiError::field(
            "image",
            "must be a URL string or {\"url\":..., \"size_px\":..., \"lod\":[...]}",
        ));
    };
    for k in m.keys() {
        if !["url", "size_px", "lod"].contains(&k.as_str()) {
            return Err(ApiError::field(
                format!("image.{k}"),
                format!("unknown field \"{k}\""),
            ));
        }
    }
    let mut out = Map::new();
    out.insert("url".into(), json!(check_url("image.url", m.get("url"))?));
    if let Some(s) = m.get("size_px") {
        out.insert(
            "size_px".into(),
            json!(in_range("image.size_px", s, 1.0, 4096.0)?),
        );
    }
    let mut lod = Vec::new();
    if let Some(l) = m.get("lod") {
        let Some(arr) = l.as_array() else {
            return Err(ApiError::field("image.lod", "must be an array"));
        };
        for (k, e) in arr.iter().enumerate() {
            let f = format!("image.lod[{k}]");
            let Some(e) = e.as_object() else {
                return Err(ApiError::field(f, "must be an object"));
            };
            for key in e.keys() {
                if !["min_zoom", "url", "size_px"].contains(&key.as_str()) {
                    return Err(ApiError::field(
                        format!("{f}.{key}"),
                        format!("unknown field \"{key}\""),
                    ));
                }
            }
            let mut le = Map::new();
            let mz = e
                .get("min_zoom")
                .ok_or_else(|| ApiError::field(format!("{f}.min_zoom"), "required"))?;
            le.insert(
                "min_zoom".into(),
                json!(in_range(&format!("{f}.min_zoom"), mz, 0.0, 1e12)?),
            );
            le.insert(
                "url".into(),
                json!(check_url(&format!("{f}.url"), e.get("url"))?),
            );
            if let Some(s) = e.get("size_px") {
                le.insert(
                    "size_px".into(),
                    json!(in_range(&format!("{f}.size_px"), s, 1.0, 4096.0)?),
                );
            }
            lod.push((le["min_zoom"].as_f64().unwrap_or(0.0), Value::Object(le)));
        }
        lod.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    }
    out.insert(
        "lod".into(),
        Value::Array(lod.into_iter().map(|(_, v)| v).collect()),
    );
    Ok(Value::Object(out))
}

fn build_path(raw: &Value) -> Result<Value, ApiError> {
    let owned;
    let p = if let Some(arr) = raw.as_array() {
        owned = json!({ "points": arr });
        &owned
    } else {
        raw
    };
    let Some(p) = p.as_object() else {
        return Err(ApiError::field(
            "path",
            "must be an array of waypoints or {\"interp\":..., \"points\":[...]}",
        ));
    };
    for k in p.keys() {
        if k != "interp" && k != "points" {
            return Err(ApiError::field(
                format!("path.{k}"),
                format!("unknown field \"{k}\""),
            ));
        }
    }
    let interp = match p.get("interp") {
        None => "cubic",
        Some(Value::String(s)) if s == "cubic" || s == "linear" => s.as_str(),
        _ => {
            return Err(ApiError::field(
                "path.interp",
                "must be \"cubic\" or \"linear\"",
            ));
        }
    };
    let pts = p.get("points").and_then(Value::as_array);
    let Some(pts) = pts.filter(|a| !a.is_empty()) else {
        return Err(ApiError::field(
            "path.points",
            "at least one waypoint is required",
        ));
    };
    if pts.len() > MAX_WAYPOINTS {
        return Err(ApiError::field(
            "path.points",
            format!("at most {MAX_WAYPOINTS} waypoints"),
        ));
    }
    let mut out: Vec<(f64, Value)> = Vec::with_capacity(pts.len());
    for (k, w) in pts.iter().enumerate() {
        let f = format!("path.points[{k}]");
        let Some(w) = w.as_object() else {
            return Err(ApiError::field(
                f,
                "must be an object {\"t\":..., \"pos\":{...}}",
            ));
        };
        for key in w.keys() {
            if !["t", "pos", "vel_kms"].contains(&key.as_str()) {
                return Err(ApiError::field(
                    format!("{f}.{key}"),
                    format!("unknown field \"{key}\""),
                ));
            }
        }
        let t = match w.get("t") {
            Some(t) => parse_time(&format!("{f}.t"), t)?,
            None => return Err(ApiError::field(format!("{f}.t"), "required")),
        };
        let pos = match w.get("pos") {
            Some(p) => check_vec(&format!("{f}.pos"), p)?,
            None => return Err(ApiError::field(format!("{f}.pos"), "required")),
        };
        let mut pt = Map::new();
        pt.insert("t".into(), json!(t));
        pt.insert("pos".into(), pos);
        if let Some(v) = w.get("vel_kms") {
            pt.insert("vel_kms".into(), check_vec(&format!("{f}.vel_kms"), v)?);
        }
        out.push((t, Value::Object(pt)));
    }
    out.sort_by(|a, b| a.0.partial_cmp(&b.0).unwrap_or(std::cmp::Ordering::Equal));
    for k in 1..out.len() {
        if out[k].0 == out[k - 1].0 {
            return Err(ApiError::field(
                "path.points",
                "waypoint times must be unique",
            ));
        }
    }
    Ok(json!({ "interp": interp, "points": out.into_iter().map(|(_, v)| v).collect::<Vec<_>>() }))
}

/// Parses a duration: a number of seconds, or a string such as `"90"`, `"1.5h"`, `"30min"`.
fn parse_dur(field: &str, v: &Value) -> Result<f64, ApiError> {
    if let Some(n) = v.as_f64() {
        return Ok(n);
    }
    let err = || {
        ApiError::field(
            field,
            "must be a number of seconds or a duration string like \"1h\"",
        )
    };
    let Some(s) = v.as_str() else {
        return Err(err());
    };
    let t = s.trim();
    if !t.is_empty()
        && let Ok(n) = t.parse::<f64>()
        && n.is_finite()
    {
        return Ok(n);
    }
    let k = t.find(|c: char| c.is_ascii_alphabetic()).unwrap_or(t.len());
    let num = t[..k].trim();
    let unit = t[k..].trim().to_ascii_lowercase();
    let n = match num {
        "" | "+" => 1.0,
        "-" => -1.0,
        _ => num.parse::<f64>().map_err(|_| err())?,
    };
    let mult = match unit.as_str() {
        "ms" => 0.001,
        "" | "s" | "sec" | "secs" | "second" | "seconds" => 1.0,
        "m" | "min" | "mins" | "minute" | "minutes" => 60.0,
        "h" | "hr" | "hrs" | "hour" | "hours" => 3600.0,
        "d" | "day" | "days" => 86400.0,
        "w" | "wk" | "week" | "weeks" => 604800.0,
        "y" | "yr" | "yrs" | "year" | "years" => 365.25 * 86400.0,
        _ => return Err(err()),
    };
    if !n.is_finite() {
        return Err(err());
    }
    Ok(n * mult)
}

/// Parses a sim time: seconds since the scene epoch, or an ISO 8601 string.
fn parse_time(field: &str, v: &Value) -> Result<f64, ApiError> {
    if let Some(n) = v.as_f64() {
        return Ok(n);
    }
    if let Some(s) = v.as_str()
        && let Some(unix) = parse_iso(s)
    {
        return Ok(unix - DEFAULT_EPOCH_UNIX);
    }
    Err(ApiError::field(
        field,
        "time must be a number of seconds or an ISO 8601 string",
    ))
}

/// Days since 1970-01-01 for a proleptic Gregorian date.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn leap(y: i64) -> bool {
    (y % 4 == 0 && y % 100 != 0) || y % 400 == 0
}

/// Parses `YYYY-MM-DD[(T| )hh:mm[:ss[.fff]]][Z|+hh:mm|-hh:mm]` into Unix seconds.
fn parse_iso(s: &str) -> Option<f64> {
    let s = s.trim();
    let b = s.as_bytes();
    let digits = |r: std::ops::Range<usize>| -> Option<i64> {
        let t = s.get(r)?;
        if t.is_empty() || !t.bytes().all(|c| c.is_ascii_digit()) {
            return None;
        }
        t.parse().ok()
    };
    if b.len() < 10 || b[4] != b'-' || b[7] != b'-' {
        return None;
    }
    let y = digits(0..4)?;
    let mo = digits(5..7)?;
    let d = digits(8..10)?;
    if !(1..=12).contains(&mo) || d < 1 {
        return None;
    }
    let mdays = [
        31,
        if leap(y) { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    if d > mdays[(mo - 1) as usize] {
        return None;
    }
    let mut i = 10;
    let (mut hh, mut mi, mut ss, mut frac) = (0, 0, 0, 0.0);
    if i < b.len() && (b[i] == b'T' || b[i] == b't' || b[i] == b' ') {
        hh = digits(i + 1..i + 3)?;
        if b.get(i + 3) != Some(&b':') {
            return None;
        }
        mi = digits(i + 4..i + 6)?;
        i += 6;
        if b.get(i) == Some(&b':') {
            ss = digits(i + 1..i + 3)?;
            i += 3;
            if b.get(i) == Some(&b'.') {
                let start = i + 1;
                let mut j = start;
                while j < b.len() && b[j].is_ascii_digit() {
                    j += 1;
                }
                if j == start {
                    return None;
                }
                frac = format!("0.{}", &s[start..j]).parse().ok()?;
                i = j;
            }
        }
    }
    if hh > 23 || mi > 59 || ss > 59 {
        return None; // leap seconds are rejected
    }
    let mut off = 0i64;
    let rest = &s[i..];
    let rest = rest.trim_start();
    if !rest.is_empty() {
        if rest.eq_ignore_ascii_case("Z") {
            // UTC
        } else {
            let sign = match rest.as_bytes()[0] {
                b'+' => 1,
                b'-' => -1,
                _ => return None,
            };
            let z: String = rest[1..].chars().filter(|c| *c != ':').collect();
            if z.len() != 4 || !z.bytes().all(|c| c.is_ascii_digit()) {
                return None;
            }
            if rest[1..].contains(':') && rest.len() != 6 {
                return None;
            }
            if !rest[1..].contains(':') && rest.len() != 5 {
                return None;
            }
            let zh: i64 = z[..2].parse().ok()?;
            let zm: i64 = z[2..].parse().ok()?;
            if zm > 59 {
                return None;
            }
            off = sign * (zh * 3600 + zm * 60);
        }
    }
    let secs = days_from_civil(y, mo, d) * 86400 + hh * 3600 + mi * 60 + ss;
    Some(secs as f64 + frac - off as f64)
}

/// Formats Unix milliseconds as `YYYY-MM-DDTHH:MM:SS.sssZ`.
pub fn format_wall(ms: u64) -> String {
    let secs = (ms / 1000) as i64;
    let millis = ms % 1000;
    let days = secs.div_euclid(86400);
    let rem = secs.rem_euclid(86400);
    // civil from days
    let z = days + 719468;
    let era = z.div_euclid(146097);
    let doe = z - era * 146097;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = if m <= 2 { y + 1 } else { y };
    format!(
        "{y:04}-{:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z",
        m,
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wall_format() {
        assert_eq!(format_wall(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(format_wall(1_798_653_013_123), "2026-12-30T17:50:13.123Z");
    }

    #[test]
    fn iso_times() {
        assert_eq!(parse_iso("2000-01-01T12:00:00Z"), Some(DEFAULT_EPOCH_UNIX));
        let a = parse_iso("2026-12-30T17:50:13Z").unwrap();
        let b = parse_iso("2026-12-30T05:50:13-12:00").unwrap();
        assert_eq!(a, b);
        assert!((parse_iso("2026-12-30T17:50:13.123Z").unwrap() - a - 0.123).abs() < 1e-6);
        assert!(parse_iso("2016-12-31T23:59:60Z").is_none());
        assert!(parse_iso("2026-02-30").is_none());
    }

    #[test]
    fn durations() {
        assert_eq!(
            parse_dur("x", &json!("365.256d")).unwrap(),
            365.256 * 86400.0
        );
        assert_eq!(parse_dur("x", &json!("20d")).unwrap(), 20.0 * 86400.0);
        assert_eq!(parse_dur("x", &json!(5)).unwrap(), 5.0);
        assert!(parse_dur("x", &json!("soon")).is_err());
    }

    #[test]
    fn add_and_delete() {
        let mut s = Scene::new();
        let ev = s
            .add_object(
                "earth",
                json!({"kind":"planet","orbit":{"a":1,"period":"365.256d"}}),
                0,
            )
            .unwrap();
        assert_eq!(ev.seq, 1);
        assert_eq!(s.object("earth").unwrap()["orbit"]["e"], 0.0);
        let e = s.add_object("earth", json!({"name":"x"}), 0).unwrap_err();
        assert_eq!(e.status, 409);
        assert_eq!(s.seq(), 1);
        let ev = s.delete_object("earth", 0).unwrap();
        assert_eq!(ev.seq, 2);
        assert_eq!(s.delete_object("earth", 0).unwrap_err().status, 404);
        assert!(s.is_empty());
    }
}
