/*
 * Copyright (c) 2026 Drew Gislason
 *
 * cortex-core.js - the scene model of the Cortex viewer. NO DOM in here.
 *
 *   - time helpers (ISO 8601, durations, friendly rates like "1h/s")
 *   - ephemeris: static positions, waypoint paths (linear / cubic Hermite),
 *     Keplerian orbits (moons can orbit planets)
 *   - Scene: the state (clock, objects, links, transmissions, view, ui) and
 *     Scene.apply(command, wallMs), the ONLY function that changes it.
 *
 * Everything the outside world does is a "command":
 *     { "type": "object.put", "data": { ... } }
 * The same command format is used by the HTTP relay, the SSE stream, the
 * .ndjson record/replay files, ?poll= files and window.cortex.send().
 * See API.md for the full list.
 *
 * Plain classic script (no modules, no build step) so it works from file://
 * and from any static host. It also loads in Node for the unit tests.
 */
(function (root) {
  'use strict';

  // ---------------------------------------------------------------- constants
  const AU_KM = 149597870.7;                 // km per astronomical unit
  const C_KM_S = 299792.458;                 // speed of light, km/s
  const LIGHT_S_PER_AU = AU_KM / C_KM_S;     // ~499.005 s
  const GM_SUN_KM3_S2 = 1.32712440018e11;    // default central body for orbits
  const DEFAULT_EPOCH = '2000-01-01T12:00:00Z';
  const KINDS = ['star', 'planet', 'moon', 'dwarf', 'asteroid', 'comet', 'craft', 'relay'];
  const LINK_STATES = ['idle', 'up', 'down'];
  const UI_GROUPS = ['status', 'clock', 'time', 'view', 'layers', 'legend', 'transmissions', 'info', 'replay', 'gestures'];
  const MAX_WAYPOINTS = 20000, MAX_TX = 1000, MAX_OBJECTS = 2000, MAX_LINKS = 10000;

  class CommandError extends Error {
    constructor(code, message, field) {
      super(message);
      this.code = code;
      this.field = field || null;
    }
  }
  const bad = (field, msg) => new CommandError('invalid_field', msg, field);
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  const isNum = (v) => typeof v === 'number' && isFinite(v);

  // ------------------------------------------------------------------- time
  const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?)?\s*(Z|[+-]\d{2}:?\d{2})?$/i;

  /** ISO 8601 -> Unix seconds (UTC; no zone = UTC). Throws on garbage. */
  function parseISO(s) {
    const m = ISO_RE.exec(String(s).trim());
    const fail = () => new Error("'" + s + "' is not a valid ISO 8601 date/time (example: 2035-06-01T12:00:00Z)");
    if (!m) throw fail();
    const [, Y, Mo, D, h, mi, sec, frac, zone] = m;
    const y = +Y, mo = +Mo, d = +D, hh = +(h || 0), mm = +(mi || 0), ss = +(sec || 0);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 60) throw fail();
    const ms = Date.UTC(y, mo - 1, d, hh, mm, ss);
    if (new Date(ms).getUTCDate() !== d) throw fail(); // e.g. Feb 30
    let off = 0;
    if (zone && zone.toUpperCase() !== 'Z') {
      const z = zone.replace(':', '');
      off = (+z.slice(1, 3) * 3600 + +z.slice(3, 5) * 60) * (z[0] === '-' ? -1 : 1);
    }
    return ms / 1000 + (frac ? parseFloat('0' + frac) : 0) - off;
  }

  function formatISO(ms) { return new Date(ms).toISOString(); }

  const UNIT_S = {
    ms: 0.001, '': 1, s: 1, sec: 1, secs: 1, second: 1, seconds: 1,
    m: 60, min: 60, mins: 60, minute: 60, minutes: 60,
    h: 3600, hr: 3600, hrs: 3600, hour: 3600, hours: 3600,
    d: 86400, day: 86400, days: 86400,
    w: 604800, wk: 604800, week: 604800, weeks: 604800,
    y: 365.25 * 86400, yr: 365.25 * 86400, yrs: 365.25 * 86400, year: 365.25 * 86400, years: 365.25 * 86400,
  };

  /** "90", "1.5h", "30 min", "365.25d", "-2d", "h" -> seconds. */
  function parseDuration(s) {
    const t = String(s).trim();
    const err = () => new Error("'" + s + "' is not a duration (examples: 90, 1h, 30min, 2.5d; units ms s m h d w y)");
    if (t !== '' && isFinite(Number(t))) return Number(t);
    const k = t.search(/[a-z]/i);
    const numPart = (k < 0 ? t : t.slice(0, k)).trim();
    const unit = (k < 0 ? '' : t.slice(k)).trim().toLowerCase();
    const n = numPart === '' || numPart === '+' ? 1 : numPart === '-' ? -1 : Number(numPart);
    if (!isFinite(n) || !(unit in UNIT_S)) throw err();
    return n * UNIT_S[unit];
  }

  /** Rate = sim seconds per wall second. "100", "x100", "1h/s", "1d/10s", "1s/10min", "realtime". */
  function parseRate(s) {
    const t = String(s).trim().toLowerCase();
    const err = () => new Error("'" + s + '\' is not a rate (examples: 100, "1h/s", "1d/10s", "1s/10min", "x0.5", "realtime")');
    if (t === 'realtime' || t === 'real') return 1;
    let v;
    if (t.indexOf('/') >= 0) {
      const [a, b] = t.split('/');
      const wall = parseDuration(b);
      if (wall === 0) throw err();
      v = parseDuration(a) / wall;
    } else if (t[0] === 'x') v = Number(t.slice(1));
    else if (t[t.length - 1] === 'x') v = Number(t.slice(0, -1));
    else v = Number(t);
    if (t === '' || !isFinite(v)) throw err();
    return v;
  }

  // -------------------------------------------------------------- ephemeris
  const TAU = Math.PI * 2;

  /** Solve Kepler's equation M = E - e sin E (Newton). Returns E (radians). */
  function solveKepler(M, e) {
    M = ((M + Math.PI) % TAU + TAU) % TAU - Math.PI;
    let E = e < 0.8 ? M : (M < 0 ? -Math.PI : Math.PI);
    for (let k = 0; k < 50; k++) {
      const d = E - (E - e * Math.sin(E) - M) / (1 - e * Math.cos(E));
      const done = Math.abs(d - E) < 1e-13;
      E = d;
      if (done) break;
    }
    return E;
  }

  /** Rotate an in-plane orbital vector (xo, yo) into ecliptic coordinates. */
  function orbitalToEcliptic(el, xo, yo) {
    const rad = Math.PI / 180;
    const so = Math.sin(el.argp * rad), co = Math.cos(el.argp * rad);
    const sn = Math.sin(el.raan * rad), cn = Math.cos(el.raan * rad);
    const si = Math.sin(el.i * rad), ci = Math.cos(el.i * rad);
    const xw = xo * co - yo * so, yw = xo * so + yo * co;
    return { x: xw * cn - yw * ci * sn, y: xw * sn + yw * ci * cn, z: yw * si };
  }

  /** Position relative to the central body + the eccentric anomaly E. */
  function keplerState(el, t, phaseDeg) {
    const n = TAU / el.period_s;
    const M = (el.m0 + (phaseDeg || 0)) * Math.PI / 180 + n * (t - el.epoch_t);
    const E = solveKepler(M, el.e);
    const xo = el.a * (Math.cos(E) - el.e);
    const yo = el.a * Math.sqrt(1 - el.e * el.e) * Math.sin(E);
    return { pos: orbitalToEcliptic(el, xo, yo), E: E };
  }

  const add3 = (a, b) => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
  const dist3 = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);

  function tangent(pts, k) {
    const v = pts[k].vel_kms;
    if (v) return { x: v.x / AU_KM, y: v.y / AU_KM, z: v.z / AU_KM };
    const a = Math.max(k - 1, 0), b = Math.min(k + 1, pts.length - 1);
    const dt = pts[b].t - pts[a].t;
    if (dt === 0) return { x: 0, y: 0, z: 0 };
    return { x: (pts[b].pos.x - pts[a].pos.x) / dt, y: (pts[b].pos.y - pts[a].pos.y) / dt, z: (pts[b].pos.z - pts[a].pos.z) / dt };
  }

  /** Waypoint path position at time t; holds the end points outside the range. */
  function pathAt(path, t) {
    const pts = path.points, n = pts.length;
    if (n === 0) return { x: 0, y: 0, z: 0 };
    if (t <= pts[0].t) return pts[0].pos;
    if (t >= pts[n - 1].t) return pts[n - 1].pos;
    let lo = 0, hi = n - 1; // pts[lo].t <= t < pts[hi].t
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (pts[mid].t <= t) lo = mid; else hi = mid; }
    const p0 = pts[lo], p1 = pts[hi], h = p1.t - p0.t, s = (t - p0.t) / h;
    if (path.interp === 'linear') {
      return { x: p0.pos.x + (p1.pos.x - p0.pos.x) * s, y: p0.pos.y + (p1.pos.y - p0.pos.y) * s, z: p0.pos.z + (p1.pos.z - p0.pos.z) * s };
    }
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    const m0 = tangent(pts, lo), m1 = tangent(pts, hi);
    return {
      x: h00 * p0.pos.x + h10 * h * m0.x + h01 * p1.pos.x + h11 * h * m1.x,
      y: h00 * p0.pos.y + h10 * h * m0.y + h01 * p1.pos.y + h11 * h * m1.y,
      z: h00 * p0.pos.z + h10 * h * m0.z + h01 * p1.pos.z + h11 * h * m1.z,
    };
  }

  /** Resolve an orbit to {el, phase, central} (follows one "ref" hop). */
  function resolveOrbit(scene, orbit) {
    if (orbit.ref) {
      const target = scene.objects.get(orbit.ref);
      if (!target || target.motion.type !== 'orbit' || target.motion.orbit.ref) return null;
      return { el: target.motion.orbit, phase: orbit.phase_deg, central: target.motion.orbit.central };
    }
    return { el: orbit, phase: 0, central: orbit.central };
  }

  /** Position (AU) of object `id` at sim time t, or null if unresolvable. */
  function positionAt(scene, id, t, depth) {
    depth = depth || 0;
    if (depth > 8) return null;
    const o = scene.objects.get(id);
    if (!o) return null;
    const m = o.motion;
    if (m.type === 'pos') return m.pos;
    if (m.type === 'path') return pathAt(m.path, t);
    const r = resolveOrbit(scene, m.orbit);
    if (!r) return null;
    const rel = keplerState(r.el, t, r.phase).pos;
    if (!r.central) return rel;
    const c = positionAt(scene, r.central, t, depth + 1);
    return c ? add3(rel, c) : null;
  }

  /** Points along an orbit ellipse (for drawing). arc = {E0, E1} or null for the full ellipse. */
  function orbitPoints(el, centerPos, n, E0, E1) {
    const pts = [];
    const b = el.a * Math.sqrt(1 - el.e * el.e);
    for (let k = 0; k <= n; k++) {
      const E = E0 + (E1 - E0) * (k / n);
      const p = orbitalToEcliptic(el, el.a * (Math.cos(E) - el.e), b * Math.sin(E));
      pts.push({ x: p.x + centerPos.x, y: p.y + centerPos.y, z: p.z + centerPos.z });
    }
    return pts;
  }

  // ----------------------------------------------------------- normalizing
  function checkVec(field, v, allowZ) {
    if (!isObj(v)) throw bad(field, 'must be an object like {"x":1,"y":0,"z":0}');
    for (const k of Object.keys(v)) if (k !== 'x' && k !== 'y' && k !== 'z') throw bad(field + '.' + k, 'unknown coordinate (use x, y, z)');
    const p = { x: v.x, y: v.y, z: v.z === undefined ? 0 : v.z };
    for (const k of ['x', 'y', 'z']) {
      if (!isNum(p[k]) || Math.abs(p[k]) > 1e5) throw bad(field + '.' + k, 'must be a finite number within +-100000');
    }
    return p;
  }

  function checkKeys(data, allowed, what) {
    for (const k of Object.keys(data)) {
      if (allowed.indexOf(k) < 0) throw bad(k, 'unknown field "' + k + '" in ' + what + ' (allowed: ' + allowed.join(', ') + ')');
    }
  }

  function checkColor(field, c) {
    if (typeof c !== 'string' || !(/^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(c) || /^[a-z]{3,24}$/i.test(c))) {
      throw bad(field, 'color must be #rgb, #rrggbb, #rrggbbaa or a CSS color name');
    }
    return c;
  }

  function checkText(field, s, max) {
    if (typeof s !== 'string') throw bad(field, 'must be a string');
    if (s.length > max) throw bad(field, 'text is longer than ' + max + ' characters');
    return s;
  }

  function checkId(what, id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(id)) throw bad('id', what + ' id must be 1-64 characters from A-Z a-z 0-9 _ - .');
    return id;
  }

  function checkUrl(field, u) {
    if (typeof u !== 'string' || !u || u.length > 4096 || (u.indexOf(':') >= 0 && !/^(https?:\/\/|data:image\/)/i.test(u))) {
      throw bad(field, 'image url must be http(s), a data:image/ URI, or a relative path like web/img/mars.svg');
    }
    return u;
  }

  function inRange(field, v, lo, hi) {
    if (!isNum(v) || v < lo || v > hi) throw bad(field, 'must be a number between ' + lo + ' and ' + hi);
    return v;
  }

  // ------------------------------------------------------------------ scene
  function defaultView() {
    return { zoom: null, tilt: 0, rotation: 0, center: { x: 0, y: 0, z: 0 }, follow: null,
             orbits: true, paths: true, trails: true, labels: true, grid: true };
  }
  function defaultUi() { const u = {}; UI_GROUPS.forEach((g) => { u[g] = true; }); return u; }

  class Scene {
    constructor(wallMs) { this.reset(true, wallMs || 0); }

    reset(all, wallMs) {
      this.clock = { t: 0, rate: 1, paused: false, epoch: DEFAULT_EPOCH, anchor: wallMs };
      this.objects = new Map();
      this.links = new Map();
      this.transmissions = new Map();
      this.txCounter = 0;
      if (all || !this.view) {
        this.view = defaultView();
        this.ui = defaultUi();
        this.viewExplicit = false; // true once a command set zoom/center/follow
      }
    }

    epochUnix() { try { return parseISO(this.clock.epoch); } catch (e) { return 0; } }

    /** Sim time (seconds since epoch) at wall time wallMs. */
    clockNow(wallMs) {
      const c = this.clock;
      return c.paused ? c.t : c.t + (wallMs - c.anchor) / 1000 * c.rate;
    }

    /** Sim time as a Date-like unix ms. */
    simUnixMs(wallMs) { return (this.epochUnix() + this.clockNow(wallMs)) * 1000; }

    position(id, t) { return positionAt(this, id, t); }

    /** A time value: number = sim seconds; string = ISO 8601. */
    parseTime(field, v, epochUnix) {
      if (isNum(v)) return v;
      if (typeof v === 'string') {
        try { return parseISO(v) - (epochUnix === undefined ? this.epochUnix() : epochUnix); } catch (e) { throw bad(field, e.message); }
      }
      throw bad(field, 'time must be a number of seconds or an ISO 8601 string');
    }

    parseDur(field, v) {
      if (isNum(v)) return v;
      if (typeof v === 'string') { try { return parseDuration(v); } catch (e) { throw bad(field, e.message); } }
      throw bad(field, 'must be a number of seconds or a duration string like "1h"');
    }

    /**
     * Apply one command at wall time wallMs (ms). Never throws.
     * Returns {ok:true, effect?} or {ok:false, error:{code,message,field}}.
     * effect = {type:'flash'|'fit', ...} for one-shot visuals the page handles.
     */
    apply(cmd, wallMs) {
      try {
        if (!isObj(cmd) || typeof cmd.type !== 'string') throw new CommandError('invalid_command', 'a command is an object like {"type":"object.put","data":{...}}');
        let data = cmd.data;
        if (data === undefined) { // flat form: {"type":..., "id":..., ...}
          data = {};
          for (const k of Object.keys(cmd)) if (['type', 'seq', 'wall', 'wall_ms', 'sim_t', 'client'].indexOf(k) < 0) data[k] = cmd[k];
        }
        if (!isObj(data)) throw new CommandError('invalid_command', '"data" must be an object');
        const h = this['cmd_' + cmd.type.replace(/\./g, '_')];
        if (typeof h !== 'function') throw new CommandError('unknown_type', 'unknown command type "' + cmd.type + '"');
        const effect = h.call(this, data, wallMs);
        return effect ? { ok: true, effect } : { ok: true };
      } catch (e) {
        if (e instanceof CommandError) return { ok: false, error: { code: e.code, message: e.message, field: e.field } };
        throw e;
      }
    }

    // ---- reset
    cmd_reset(d, wallMs) {
      checkKeys(d, ['all'], 'reset');
      if (d.all !== undefined && typeof d.all !== 'boolean') throw bad('all', 'must be true or false');
      this.reset(d.all === true, wallMs);
    }

    // ---- objects
    cmd_object_put(d) {
      checkKeys(d, ['id', 'kind', 'name', 'label', 'label_visible', 'color', 'radius_hint', 'radius_km', 'image', 'trail', 'show_path', 'pos', 't', 'path', 'orbit'], 'object.put');
      const id = checkId('object', d.id);
      const existing = this.objects.get(id);
      if (!existing) {
        if (d.kind === undefined) throw bad('kind', 'kind is required when creating an object (' + KINDS.join('|') + ')');
        if (this.objects.size >= MAX_OBJECTS) throw new CommandError('limit_reached', 'at most ' + MAX_OBJECTS + ' objects');
      }
      const u = {};
      if (d.kind !== undefined) { if (KINDS.indexOf(d.kind) < 0) throw bad('kind', 'must be one of ' + KINDS.join(', ')); u.kind = d.kind; }
      if (d.name !== undefined) u.name = checkText('name', d.name, 128);
      if (d.label !== undefined) u.label = d.label === null ? null : checkText('label', d.label, 256);
      if (d.label_visible !== undefined) { if (typeof d.label_visible !== 'boolean') throw bad('label_visible', 'must be true or false'); u.label_visible = d.label_visible; }
      if (d.color !== undefined) u.color = checkColor('color', d.color);
      if (d.radius_hint !== undefined) u.radius_hint = inRange('radius_hint', d.radius_hint, 0.5, 200);
      if (d.radius_km !== undefined) { if (!isNum(d.radius_km) || d.radius_km <= 0) throw bad('radius_km', 'must be > 0'); u.radius_km = d.radius_km; }
      if (d.image !== undefined) u.image = d.image === null ? null : this.buildImage(d.image);
      if (d.trail !== undefined) {
        if (d.trail === true) u.trail_s = -1;
        else if (d.trail === false || d.trail === null) u.trail_s = 0;
        else { const s = this.parseDur('trail', d.trail); if (s < 0) throw bad('trail', 'must be >= 0'); u.trail_s = s; }
      }
      if (d.show_path !== undefined) {
        const m = { true: 'on', false: 'off', auto: 'auto', on: 'on', off: 'off' }[String(d.show_path)];
        if (!m) throw bad('show_path', 'must be true, false or "auto"');
        u.show_path = m;
      }
      const nMotion = (d.pos !== undefined) + (d.path !== undefined) + (d.orbit !== undefined);
      if (nMotion > 1) throw bad('pos', 'give only one of "pos", "path" or "orbit" per command');
      if (d.t !== undefined && d.pos === undefined) throw bad('t', '"t" only goes together with "pos" (a timestamped waypoint)');
      let motion = null, waypoint = null;
      if (d.pos !== undefined) {
        const p = checkVec('pos', d.pos);
        if (d.t === undefined) motion = { type: 'pos', pos: p };
        else waypoint = { t: this.parseTime('t', d.t), pos: p };
      } else if (d.path !== undefined) motion = { type: 'path', path: this.buildPath(d.path) };
      else if (d.orbit !== undefined) motion = { type: 'orbit', orbit: this.buildOrbit(id, d.orbit) };
      else if (!existing) throw bad('pos', 'a new object needs a position: give "pos", "path" or "orbit"');

      // ---- all validated: now mutate
      const o = existing || {
        id, kind: u.kind, name: id, label: null, label_visible: true, color: null, radius_hint: null,
        radius_km: null, image: null, trail_s: 0, show_path: 'auto', motion: { type: 'pos', pos: { x: 0, y: 0, z: 0 } },
      };
      Object.assign(o, u);
      if (motion) o.motion = motion;
      if (waypoint) {
        if (o.motion.type !== 'path') o.motion = { type: 'path', path: { interp: 'cubic', points: [] } };
        const pts = o.motion.path.points;
        let lo = 0, hi = pts.length;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (pts[mid].t < waypoint.t) lo = mid + 1; else hi = mid; }
        if (lo < pts.length && pts[lo].t === waypoint.t) pts[lo] = waypoint; else pts.splice(lo, 0, waypoint);
        if (pts.length > MAX_WAYPOINTS) pts.splice(0, pts.length - MAX_WAYPOINTS);
      }
      if (!existing) this.objects.set(id, o);
    }

    buildImage(raw) {
      let img = raw;
      if (typeof raw === 'string') img = { url: raw };
      if (!isObj(img)) throw bad('image', 'must be a URL string or {"url":..., "size_px":..., "lod":[...]}');
      checkKeys(img, ['url', 'size_px', 'lod'], 'image');
      const out = { url: checkUrl('image.url', img.url) };
      if (img.size_px !== undefined) out.size_px = inRange('image.size_px', img.size_px, 1, 4096);
      out.lod = [];
      if (img.lod !== undefined) {
        if (!Array.isArray(img.lod)) throw bad('image.lod', 'must be an array');
        img.lod.forEach((l, k) => {
          const f = 'image.lod[' + k + ']';
          if (!isObj(l)) throw bad(f, 'must be an object');
          checkKeys(l, ['min_zoom', 'url', 'size_px'], f);
          const e = { min_zoom: inRange(f + '.min_zoom', l.min_zoom, 0, 1e12), url: checkUrl(f + '.url', l.url) };
          if (l.size_px !== undefined) e.size_px = inRange(f + '.size_px', l.size_px, 1, 4096);
          out.lod.push(e);
        });
        out.lod.sort((a, b) => a.min_zoom - b.min_zoom);
      }
      return out;
    }

    buildPath(raw) {
      const p = Array.isArray(raw) ? { points: raw } : raw;
      if (!isObj(p)) throw bad('path', 'must be an array of waypoints or {"interp":..., "points":[...]}');
      checkKeys(p, ['interp', 'points'], 'path');
      const interp = p.interp === undefined ? 'cubic' : p.interp;
      if (interp !== 'cubic' && interp !== 'linear') throw bad('path.interp', 'must be "cubic" or "linear"');
      if (!Array.isArray(p.points) || p.points.length === 0) throw bad('path.points', 'at least one waypoint is required');
      if (p.points.length > MAX_WAYPOINTS) throw bad('path.points', 'at most ' + MAX_WAYPOINTS + ' waypoints');
      const pts = p.points.map((w, k) => {
        const f = 'path.points[' + k + ']';
        if (!isObj(w)) throw bad(f, 'must be an object {"t":..., "pos":{...}}');
        checkKeys(w, ['t', 'pos', 'vel_kms'], f);
        const out = { t: this.parseTime(f + '.t', w.t), pos: checkVec(f + '.pos', w.pos) };
        if (w.vel_kms !== undefined) {
          const v = checkVec(f + '.vel_kms', w.vel_kms);
          out.vel_kms = v;
        }
        return out;
      });
      pts.sort((a, b) => a.t - b.t);
      for (let k = 1; k < pts.length; k++) if (pts[k].t === pts[k - 1].t) throw bad('path.points', 'waypoint times must be unique');
      return { interp, points: pts };
    }

    buildOrbit(selfId, o) {
      if (!isObj(o)) throw bad('orbit', 'must be an object');
      checkKeys(o, ['central', 'ref', 'phase_deg', 'a', 'e', 'i', 'raan', 'argp', 'm0', 'epoch', 'period', 'gm'], 'orbit');
      if (o.ref !== undefined) {
        for (const k of Object.keys(o)) if (k !== 'ref' && k !== 'phase_deg') throw bad('orbit', 'with "ref" only "phase_deg" may be given');
        if (o.ref === selfId) throw bad('orbit.ref', 'an object cannot reference its own orbit');
        const t = this.objects.get(o.ref);
        if (!t) throw bad('orbit.ref', "unknown object '" + o.ref + "'; create it first");
        if (t.motion.type !== 'orbit' || t.motion.orbit.ref) throw bad('orbit.ref', "object '" + o.ref + "' has no explicit orbit (elements) to copy");
        return { ref: o.ref, phase_deg: inRange('orbit.phase_deg', o.phase_deg === undefined ? 0 : o.phase_deg, -3600, 3600) };
      }
      if (o.phase_deg !== undefined) throw bad('orbit.phase_deg', 'phase_deg is only used together with "ref"');
      if (o.a === undefined) throw bad('orbit.a', 'semi-major axis "a" (AU) is required');
      const a = inRange('orbit.a', o.a, 1e-9, 1e5);
      const e = inRange('orbit.e', o.e === undefined ? 0 : o.e, 0, 0.99999);
      let central = null;
      if (o.central !== undefined && o.central !== null) {
        central = o.central;
        if (central === selfId) throw bad('orbit.central', 'an object cannot orbit itself');
        if (!this.objects.has(central)) throw bad('orbit.central', "unknown object '" + central + "'; create it first");
      }
      let period;
      if (o.period !== undefined && o.gm !== undefined) throw bad('orbit', 'give either "period" or "gm", not both');
      if (o.period !== undefined) period = this.parseDur('orbit.period', o.period);
      else if (o.gm !== undefined || !central) {
        const gm = o.gm === undefined ? GM_SUN_KM3_S2 : o.gm;
        if (!isNum(gm) || gm <= 0) throw bad('orbit.gm', 'gm (km^3/s^2) must be > 0');
        const ak = a * AU_KM;
        period = TAU * Math.sqrt(ak * ak * ak / gm);
      } else throw bad('orbit', 'an orbit around another object needs "period" or "gm"');
      if (!isNum(period) || period <= 0) throw bad('orbit.period', 'period must be > 0');
      return {
        central, a, e,
        i: inRange('orbit.i', o.i === undefined ? 0 : o.i, -360, 360),
        raan: inRange('orbit.raan', o.raan === undefined ? 0 : o.raan, -3600, 3600),
        argp: inRange('orbit.argp', o.argp === undefined ? 0 : o.argp, -3600, 3600),
        m0: inRange('orbit.m0', o.m0 === undefined ? 0 : o.m0, -3.6e6, 3.6e6),
        epoch_t: o.epoch === undefined ? 0 : this.parseTime('orbit.epoch', o.epoch),
        period_s: period,
      };
    }

    cmd_object_delete(d) {
      checkKeys(d, ['id'], 'object.delete');
      const id = checkId('object', d.id);
      if (!this.objects.has(id)) throw new CommandError('not_found', "object '" + id + "' does not exist", 'id');
      this.objects.delete(id);
      for (const [k, l] of this.links) if (l.from === id || l.to === id) this.links.delete(k);
      for (const [k, t] of this.transmissions) if (t.from === id || t.to === id) this.transmissions.delete(k);
      if (this.view.follow === id) this.view.follow = null;
    }

    // ---- links
    cmd_link_put(d) {
      checkKeys(d, ['id', 'from', 'to', 'state', 'label', 'color'], 'link.put');
      const id = checkId('link', d.id);
      const ex = this.links.get(id);
      if (!ex && (d.from === undefined || d.to === undefined)) throw bad('from', '"from" and "to" are required when creating a link');
      if (!ex && this.links.size >= MAX_LINKS) throw new CommandError('limit_reached', 'too many links');
      const from = d.from !== undefined ? d.from : ex.from, to = d.to !== undefined ? d.to : ex.to;
      if (!this.objects.has(from)) throw bad('from', "unknown object '" + from + "'; create it first");
      if (!this.objects.has(to)) throw bad('to', "unknown object '" + to + "'; create it first");
      if (from === to) throw bad('to', 'a link needs two different objects');
      if (d.state !== undefined && LINK_STATES.indexOf(d.state) < 0) throw bad('state', 'must be idle, up or down');
      if (d.color !== undefined) checkColor('color', d.color);
      if (d.label !== undefined) checkText('label', d.label, 256);
      const l = ex || { id, from, to, state: 'idle', label: null, color: null };
      l.from = from; l.to = to;
      if (d.state !== undefined) l.state = d.state;
      if (d.label !== undefined) l.label = d.label;
      if (d.color !== undefined) l.color = d.color;
      if (!ex) this.links.set(id, l);
    }

    cmd_link_delete(d) {
      checkKeys(d, ['id'], 'link.delete');
      if (!this.links.has(d.id)) throw new CommandError('not_found', "link '" + d.id + "' does not exist", 'id');
      this.links.delete(d.id);
    }

    cmd_link_flash(d) {
      checkKeys(d, ['id', 'color', 'duration_ms', 'style'], 'link.flash');
      if (!this.links.has(d.id)) throw new CommandError('not_found', "link '" + d.id + "' does not exist", 'id');
      const color = d.color === undefined ? '#ffffff' : checkColor('color', d.color);
      const dur = inRange('duration_ms', d.duration_ms === undefined ? 1000 : d.duration_ms, 50, 60000);
      const style = d.style === undefined ? 'flash' : d.style;
      if (style !== 'flash' && style !== 'pulse') throw bad('style', 'must be "flash" or "pulse"');
      return { type: 'flash', id: d.id, color, duration_ms: dur, style };
    }

    // ---- transmissions
    cmd_transmission_start(d, wallMs) {
      checkKeys(d, ['id', 'from', 'to', 'start_t', 'duration_s', 'bytes', 'label', 'color'], 'transmission.start');
      this.txCounter++;
      const id = d.id === undefined ? 'tx-' + this.txCounter : checkId('transmission', d.id);
      if (this.transmissions.has(id)) throw new CommandError('already_exists', "transmission '" + id + "' already exists (delete it first)", 'id');
      for (const f of ['from', 'to']) if (!this.objects.has(d[f])) throw bad(f, "unknown object '" + d[f] + "'; create it first");
      if (d.from === d.to) throw bad('to', 'from and to must differ');
      const start = d.start_t === undefined ? this.clockNow(wallMs) : this.parseTime('start_t', d.start_t);
      let dur;
      if (d.duration_s !== undefined) dur = inRange('duration_s', d.duration_s, 0, 1e12);
      else {
        const a = positionAt(this, d.from, start), b = positionAt(this, d.to, start);
        if (!a || !b) throw bad('from', 'cannot compute light time: an endpoint position is unresolved (give duration_s)');
        dur = dist3(a, b) * LIGHT_S_PER_AU;
      }
      if (d.bytes !== undefined && (!Number.isInteger(d.bytes) || d.bytes < 0)) throw bad('bytes', 'must be a non-negative integer');
      if (d.color !== undefined) checkColor('color', d.color);
      if (d.label !== undefined) checkText('label', d.label, 256);
      this.transmissions.set(id, {
        id, from: d.from, to: d.to, start_t: start, duration_s: dur, arrive_t: start + dur,
        bytes: d.bytes === undefined ? null : d.bytes, label: d.label === undefined ? null : d.label, color: d.color === undefined ? null : d.color,
      });
      while (this.transmissions.size > MAX_TX) { // drop the one that finished longest ago
        let oldest = null;
        for (const t of this.transmissions.values()) if (!oldest || t.arrive_t < oldest.arrive_t) oldest = t;
        this.transmissions.delete(oldest.id);
      }
    }

    cmd_transmission_delete(d) {
      checkKeys(d, ['id'], 'transmission.delete');
      if (!this.transmissions.has(d.id)) throw new CommandError('not_found', "transmission '" + d.id + "' does not exist", 'id');
      this.transmissions.delete(d.id);
    }

    // ---- clock
    cmd_clock_set(d, wallMs) {
      checkKeys(d, ['t', 'rate', 'paused', 'epoch'], 'clock.set');
      if (!Object.keys(d).length) throw new CommandError('invalid_command', 'give at least one of t, rate, paused, epoch');
      let epoch = this.clock.epoch;
      if (d.epoch !== undefined) { try { parseISO(d.epoch); } catch (e) { throw bad('epoch', e.message); } epoch = d.epoch; }
      let t = this.clockNow(wallMs);
      if (d.t !== undefined) t = this.parseTime('t', d.t, parseISO(epoch));
      let rate = this.clock.rate;
      if (d.rate !== undefined) {
        if (isNum(d.rate)) rate = d.rate;
        else if (typeof d.rate === 'string') { try { rate = parseRate(d.rate); } catch (e) { throw bad('rate', e.message); } }
        else throw bad('rate', 'must be a number or a string like "1h/s"');
        if (Math.abs(rate) > 1e12) throw bad('rate', 'magnitude must be <= 1e12');
      }
      let paused = this.clock.paused;
      if (d.paused !== undefined) { if (typeof d.paused !== 'boolean') throw bad('paused', 'must be true or false'); paused = d.paused; }
      this.clock = { t, rate, paused, epoch, anchor: wallMs };
    }

    cmd_clock_step(d, wallMs) {
      checkKeys(d, ['dt'], 'clock.step');
      if (d.dt === undefined) throw bad('dt', 'dt is required (seconds or a duration like "1h")');
      const dt = this.parseDur('dt', d.dt);
      const c = this.clock;
      this.clock = { t: this.clockNow(wallMs) + dt, rate: c.rate, paused: c.paused, epoch: c.epoch, anchor: wallMs };
    }

    // ---- view and ui
    cmd_view_set(d) {
      checkKeys(d, ['zoom', 'tilt', 'rotation', 'center', 'follow', 'orbits', 'paths', 'trails', 'labels', 'grid', 'fit'], 'view.set');
      const v = {};
      if (d.zoom !== undefined) v.zoom = inRange('zoom', d.zoom, 0.01, 1e10);
      if (d.tilt !== undefined) v.tilt = inRange('tilt', d.tilt, -90, 90);
      if (d.rotation !== undefined) v.rotation = inRange('rotation', d.rotation, -36000, 36000);
      if (d.center !== undefined) { v.center = checkVec('center', d.center); }
      if (d.follow !== undefined) {
        if (d.follow !== null && !this.objects.has(d.follow)) throw bad('follow', "unknown object '" + d.follow + "'");
        if (d.center !== undefined && d.follow !== null) throw bad('center', 'give either "center" or "follow", not both');
        v.follow = d.follow;
      }
      for (const k of ['orbits', 'paths', 'trails', 'labels', 'grid']) {
        if (d[k] !== undefined) { if (typeof d[k] !== 'boolean') throw bad(k, 'must be true or false'); v[k] = d[k]; }
      }
      let fit = null;
      if (d.fit !== undefined) {
        if (d.fit === true) fit = [];
        else if (Array.isArray(d.fit)) {
          for (const id of d.fit) if (!this.objects.has(id)) throw bad('fit', "unknown object '" + id + "'");
          fit = d.fit.slice();
        } else if (d.fit !== false) throw bad('fit', 'must be true or an array of object ids');
      }
      if (v.center !== undefined) { this.view.follow = null; }
      Object.assign(this.view, v);
      if (v.zoom !== undefined || v.center !== undefined || v.follow) this.viewExplicit = true;
      return fit ? { type: 'fit', ids: fit } : undefined;
    }

    cmd_ui_set(d) {
      checkKeys(d, ['all'].concat(UI_GROUPS), 'ui.set');
      for (const k of Object.keys(d)) if (typeof d[k] !== 'boolean') throw bad(k, 'must be true or false');
      if (d.all !== undefined) UI_GROUPS.forEach((g) => { this.ui[g] = d.all; });
      UI_GROUPS.forEach((g) => { if (d[g] !== undefined) this.ui[g] = d[g]; });
    }

    /**
     * Canonical snapshot of the scene: everything needed to rebuild it, with normalized values
     * (times in sim seconds, durations in seconds, labels/images resolved). Used by the relay's
     * GET /api/state and by "snapshot" events. The clock is stored as it was at its anchor:
     * {t, rate, paused, epoch, anchor_wall_ms}; the sim time "now" is t + (now - anchor) * rate.
     */
    snapshot() {
      const objs = [];
      for (const o of this.objects.values()) {
        const r = {
          id: o.id, kind: o.kind, name: o.name, label: o.label, label_visible: o.label_visible, color: o.color,
          radius_hint: o.radius_hint, radius_km: o.radius_km, image: o.image ? JSON.parse(JSON.stringify(o.image)) : null,
          trail: o.trail_s === -1 ? true : (o.trail_s === 0 ? false : o.trail_s), show_path: o.show_path,
        };
        const m = o.motion;
        if (m.type === 'pos') r.pos = { x: m.pos.x, y: m.pos.y, z: m.pos.z };
        else if (m.type === 'path') r.path = JSON.parse(JSON.stringify(m.path));
        else if (m.orbit.ref) r.orbit = { ref: m.orbit.ref, phase_deg: m.orbit.phase_deg };
        else {
          const e = m.orbit;
          r.orbit = { a: e.a, e: e.e, i: e.i, raan: e.raan, argp: e.argp, m0: e.m0, epoch: e.epoch_t, period: e.period_s };
          if (e.central) r.orbit.central = e.central;
        }
        objs.push(r);
      }
      const c = this.clock;
      return {
        clock: { t: c.t, rate: c.rate, paused: c.paused, epoch: c.epoch, anchor_wall_ms: c.anchor },
        objects: objs,
        links: Array.from(this.links.values()).map((l) => ({ id: l.id, from: l.from, to: l.to, state: l.state, label: l.label, color: l.color })),
        transmissions: Array.from(this.transmissions.values()).map((t) => ({
          id: t.id, from: t.from, to: t.to, start_t: t.start_t, duration_s: t.duration_s, bytes: t.bytes, label: t.label, color: t.color })),
        view: JSON.parse(JSON.stringify(this.view)),
        ui: Object.assign({}, this.ui),
      };
    }

    /**
     * Replace the whole scene with a snapshot (as produced by snapshot(), or written by hand).
     * Accepts {"state": {...}} wrappers and GET /api/state documents too. All-or-nothing: if anything
     * is invalid the current scene is untouched. Missing sections get defaults.
     */
    loadSnapshot(doc, wallMs) {
      try {
        if (!isObj(doc)) throw bad('state', 'a snapshot is an object');
        let st = doc;
        if (isObj(doc.state)) st = doc.state;
        checkKeys(st, ['clock', 'objects', 'links', 'transmissions', 'view', 'ui', 'seq', 'wall', 'wall_ms', 'api_version', 'type', 'data'], 'snapshot');
        const fresh = new Scene(wallMs);
        const list = (k) => { if (st[k] === undefined) return []; if (!Array.isArray(st[k])) throw bad(k, 'must be an array'); return st[k]; };
        // objects: those that others depend on (orbit central / ref) first
        const objs = list('objects').map((o, k) => { if (!isObj(o)) throw bad('objects[' + k + ']', 'must be an object'); return o; });
        // null means "not set" for these fields in a snapshot (label/image: null = none, which is the default)
        const strip = (o) => { const c = {}; for (const k of Object.keys(o)) if (o[k] !== null) c[k] = (k === 'orbit' && isObj(o[k])) ? strip(o[k]) : o[k]; return c; };
        const pending = objs.slice(), done = new Set();
        let guard = 0;
        while (pending.length) {
          if (guard++ > objs.length + 1) throw bad('objects', 'orbit "central"/"ref" references form a cycle or point to a missing object');
          for (let k = 0; k < pending.length;) {
            const o = pending[k], dep = isObj(o.orbit) ? (o.orbit.central || o.orbit.ref) : null;
            if (dep && !done.has(dep) && objs.some((x) => x.id === dep)) { k++; continue; }
            const r = fresh.apply({ type: 'object.put', data: strip(o) }, wallMs);
            if (!r.ok) throw new CommandError(r.error.code, 'objects[' + o.id + ']: ' + r.error.message, r.error.field);
            done.add(o.id); pending.splice(k, 1);
          }
        }
        const put = (type, k) => list(k).forEach((x, i) => {
          if (!isObj(x)) throw bad(k + '[' + i + ']', 'must be an object');
          const r = fresh.apply({ type, data: strip(x) }, wallMs);
          if (!r.ok) throw new CommandError(r.error.code, k + '[' + i + ']: ' + r.error.message, r.error.field);
        });
        put('link.put', 'links');
        put('transmission.start', 'transmissions');
        if (st.clock !== undefined) {
          if (!isObj(st.clock)) throw bad('clock', 'must be an object');
          checkKeys(st.clock, ['t', 'rate', 'paused', 'epoch', 'anchor_wall_ms'], 'clock');
          const c = {};
          for (const k of ['t', 'rate', 'paused', 'epoch']) if (st.clock[k] !== undefined && st.clock[k] !== null) c[k] = st.clock[k];
          if (Object.keys(c).length) { const r = fresh.apply({ type: 'clock.set', data: c }, wallMs); if (!r.ok) throw new CommandError(r.error.code, r.error.message, r.error.field); }
          if (st.clock.anchor_wall_ms !== undefined && !isNum(st.clock.anchor_wall_ms)) throw bad('clock.anchor_wall_ms', 'must be a number (Unix ms)');
          // A restore re-anchors the clock at the moment of the restore: sim time starts again at the saved t.
          fresh.clock.anchor = wallMs;
        }
        if (st.view !== undefined) {
          if (!isObj(st.view)) throw bad('view', 'must be an object');
          const v = strip(st.view); delete v.fit;
          if (v.zoom === null) delete v.zoom;
          const r = fresh.apply({ type: 'view.set', data: v }, wallMs);
          if (!r.ok) throw new CommandError(r.error.code, r.error.message, r.error.field);
          if (st.view.zoom !== null && st.view.zoom !== undefined) fresh.viewExplicit = true;
        }
        if (st.ui !== undefined) {
          if (!isObj(st.ui)) throw bad('ui', 'must be an object');
          const r = fresh.apply({ type: 'ui.set', data: st.ui }, wallMs);
          if (!r.ok) throw new CommandError(r.error.code, r.error.message, r.error.field);
        }
        this.clock = fresh.clock; this.objects = fresh.objects; this.links = fresh.links; this.transmissions = fresh.transmissions;
        this.view = fresh.view; this.ui = fresh.ui; this.viewExplicit = fresh.viewExplicit; this.txCounter = fresh.txCounter;
        return { ok: true };
      } catch (e) {
        if (e instanceof CommandError) return { ok: false, error: { code: e.code, message: e.message, field: e.field } };
        throw e;
      }
    }

    /** Plain-JSON snapshot of the whole scene (for cortex.state()). */
    toJSON(wallMs) {
      const c = this.clock;
      return {
        clock: { t: this.clockNow(wallMs), rate: c.rate, paused: c.paused, epoch: c.epoch },
        objects: Array.from(this.objects.values()),
        links: Array.from(this.links.values()),
        transmissions: Array.from(this.transmissions.values()),
        view: this.view,
        ui: this.ui,
      };
    }
  }

  // ---------------------------------------------------------------- default scene (page opened with no API input)
  /*
   * Approximate starting scene: Sun, Earth, Moon, Mars, Ceres, Jupiter and Ganymede at the current date.
   * Sources (numbers below are copied from them, nothing invented):
   *  - Earth (Earth/Moon barycenter), Mars, Jupiter: NASA/JPL "Approximate Positions of the Planets", Table 1
   *    (Keplerian elements and rates, mean ecliptic and equinox of J2000, 1800 AD - 2050 AD),
   *    https://ssd.jpl.nasa.gov/planets/approx_pos.html
   *  - Ceres: JPL Small-Body Database, https://ssd-api.jpl.nasa.gov/sbdb.api?sstr=Ceres (osculating elements, ecliptic J2000,
   *    epoch JD 2461200.5 TDB)
   *  - Moon, Ganymede: NASA/JPL "Planetary Satellite Mean Elements", https://ssd.jpl.nasa.gov/sats/elem/
   *    (epoch 2000-01-01.5 TDB; Moon referred to the ecliptic, Ganymede to Jupiter's local Laplace plane)
   *  - Radii: the values used by the demo scene (web/demo/demo.ndjson); Ceres 473 km is the mean radius
   *    (JPL physical parameters, https://ssd.jpl.nasa.gov/planets/phys_par.html, lists equatorial 482.1 / polar 469.7 km).
   * The elements are evaluated for the load date and handed to the scene as ordinary orbit commands with that date as
   * their orbit epoch, so the scene then propagates itself. The secular rates of the planets are applied; the Moon is
   * propagated with its fixed mean elements (its node and apsis precess, so its position is approximate, a few degrees);
   * Ganymede's node regression and apsidal precession (periods from the same table; node regresses, apsis advances,
   * checked against Horizons) are applied.
   */
  const DAY_S = 86400;
  const J2000_JD = 2451545.0;
  // [a, e, I, L, long.peri, long.node] at J2000 and rates per Julian century
  const PLANET_EL = {
    earth:   [[1.00000261, 0.01671123, -0.00001531, 100.46457166, 102.93768193, 0.0],
              [0.00000562, -0.00004392, -0.01294668, 35999.37244981, 0.32327364, 0.0]],
    mars:    [[1.52371034, 0.09339410, 1.84969142, -4.55343205, -23.94362959, 49.55953891],
              [0.00001847, 0.00007882, -0.00813131, 19140.30268499, 0.44441088, -0.29257343]],
    jupiter: [[5.20288700, 0.04838624, 1.30439695, 34.39644051, 14.72847983, 100.47390909],
              [-0.00011607, -0.00013253, -0.00183714, 3034.74612775, 0.21252668, 0.20469106]],
  };
  const norm360 = (d) => ((d % 360) + 360) % 360;

  function planetOrbit(name, jd) {
    const [e0, r] = PLANET_EL[name];
    const T = (jd - J2000_JD) / 36525;
    const el = e0.map((v, k) => v + r[k] * T);
    const [a, e, i, L, peri, node] = el;
    // period from the rate of the mean longitude (deg per century)
    const period_s = 360 / r[3] * 36525 * DAY_S;
    return { a, e, i, raan: node, argp: peri - node, m0: norm360(L - peri), period: period_s };
  }

  /**
   * Ganymede's mean elements are referred to Jupiter's local Laplace plane (pole RA 268.2 deg, Dec 64.6 deg, ICRF).
   * Converted to the J2000 ecliptic with the small-inclination approximation (its inclination to the Laplace plane is 0.2 deg):
   * the orbit plane is taken as the Laplace plane, node = node of the Laplace plane on the ecliptic + the tabulated node.
   * Checked against JPL Horizons: about 0.3 deg on 2026-12-14.
   */
  function laplaceToEcliptic(iDeg, nodeDeg, argpDeg, raDeg, decDeg) {
    const D = Math.PI / 180, eps = 23.43928 * D; // obliquity at J2000 (JPL approximate-positions page)
    const ra = raDeg * D, dec = decDeg * D;
    const pe = [Math.cos(dec) * Math.cos(ra),
                Math.cos(dec) * Math.sin(ra) * Math.cos(eps) + Math.sin(dec) * Math.sin(eps),
                -Math.cos(dec) * Math.sin(ra) * Math.sin(eps) + Math.sin(dec) * Math.cos(eps)];
    const IL = Math.acos(pe[2]);
    const OmL = Math.atan2(pe[0], -pe[1]);
    const Ne = [-Math.sin(ra), Math.cos(ra) * Math.cos(eps), -Math.cos(ra) * Math.sin(eps)];
    const A = [Math.cos(OmL), Math.sin(OmL), 0];
    const cx = [Ne[1] * A[2] - Ne[2] * A[1], Ne[2] * A[0] - Ne[0] * A[2], Ne[0] * A[1] - Ne[1] * A[0]];
    const delta = Math.atan2(cx[0] * pe[0] + cx[1] * pe[1] + cx[2] * pe[2], Ne[0] * A[0] + Ne[1] * A[1] + Ne[2] * A[2]);
    return { i: IL / D + iDeg * Math.cos(nodeDeg * D), raan: OmL / D + nodeDeg - delta / D, argp: argpDeg };
  }

  /** Commands that build the default scene for wall time wallMs (Unix ms), with the sim clock at that UTC instant. */
  function defaultSceneCommands(wallMs) {
    const jd = 2440587.5 + wallMs / 86400000;         // Julian date of the Unix time (UTC ~ TDB within about a minute)
    const iso = formatISO(wallMs);
    const dt = jd - J2000_JD, yr = dt / 365.25;
    const earth = planetOrbit('earth', jd), mars = planetOrbit('mars', jd), jup = planetOrbit('jupiter', jd);
    const orb = (o, extra) => Object.assign({ epoch: iso }, o, extra || {});
    // Ceres: SBDB osculating elements at JD 2461200.5
    const cerM = 274.4193463761342 + 360 * (jd - 2461200.5) / 1679.853119758983;
    // Moon: mean elements, ecliptic, epoch J2000
    const moon = { central: 'earth', a: 384400 / AU_KM, e: 0.0554, i: 5.16, raan: 125.08, argp: 318.15,
                   m0: norm360(135.27 + 360 * dt / 27.322), period: 27.322 * DAY_S };
    // Ganymede: mean elements in the Laplace plane (pole RA 268.2, Dec 64.6), node period 137.812 yr (retrograde), apsis 68.301 yr
    const g = laplaceToEcliptic(0.2, 58.5 - 360 * yr / 137.812, 198.3 + 360 * yr / 68.301, 268.2, 64.6);
    const gan = { central: 'jupiter', a: 1070400 / AU_KM, e: 0.001, i: g.i, raan: g.raan, argp: g.argp,
                  m0: norm360(324.8 + 360 * dt / 7.155588), period: 7.155588 * DAY_S };
    return [
      { type: 'clock.set', data: { epoch: DEFAULT_EPOCH, t: iso, rate: 1, paused: false } },
      { type: 'object.put', data: { id: 'sun', kind: 'star', name: 'Sun', radius_km: 695700, pos: { x: 0, y: 0, z: 0 } } },
      { type: 'object.put', data: { id: 'earth', kind: 'planet', name: 'Earth', radius_km: 6371, orbit: orb(earth) } },
      { type: 'object.put', data: { id: 'moon', kind: 'moon', name: 'Moon', radius_km: 1737, orbit: orb(moon) } },
      { type: 'object.put', data: { id: 'mars', kind: 'planet', name: 'Mars', radius_km: 3389.5, orbit: orb(mars) } },
      { type: 'object.put', data: { id: 'ceres', kind: 'dwarf', name: 'Ceres', radius_km: 473, orbit: orb({ a: 2.765552595034094, e: 0.07969229514816586,
          i: 10.58802780183462, raan: 80.24862682043221, argp: 73.29421453021587, m0: norm360(cerM), period: 1679.853119758983 * DAY_S }) } },
      { type: 'object.put', data: { id: 'jupiter', kind: 'planet', name: 'Jupiter', radius_km: 69911, orbit: orb(jup) } },
      { type: 'object.put', data: { id: 'ganymede', kind: 'moon', name: 'Ganymede', radius_km: 2634, orbit: orb(gan) } },
    ];
  }

  /** Fill an (empty) scene with the default solar system at wall time wallMs. Returns the list of results. */
  function loadDefaultScene(scene, wallMs) {
    scene.reset(true, wallMs);
    return defaultSceneCommands(wallMs).map((c) => scene.apply(c, wallMs));
  }

  const api = {
    Scene, CommandError, parseISO, formatISO, parseDuration, parseRate,
    positionAt, pathAt, keplerState, orbitPoints, resolveOrbit, solveKepler,
    AU_KM, C_KM_S, LIGHT_S_PER_AU, KINDS, LINK_STATES, UI_GROUPS, DEFAULT_EPOCH,
    defaultSceneCommands, loadDefaultScene,
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CortexCore = api;
})(typeof window !== 'undefined' ? window : globalThis);
