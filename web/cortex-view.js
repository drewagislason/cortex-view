/*
 * cortex-view.js - the canvas renderer, the 3D camera and the mouse/touch
 * gestures. It only *reads* the scene (app.scene) and edits the camera,
 * which lives in app.scene.view (so "view.set" commands and on-screen
 * controls change exactly the same numbers).
 *
 * Projection: orthographic. Rotate the world about the ecliptic pole by
 * `rotation`, then tilt by `tilt` (0 = looking straight down at the
 * ecliptic from +z, 90 = edge-on). Zoom is pixels per AU.
 */
(function (root) {
  'use strict';
  const C = root.CortexCore;
  const RAD = Math.PI / 180;

  const KIND_COLOR = { star: '#ffd36b', planet: '#6ea8ff', moon: '#c9ced8', dwarf: '#d9b38c', asteroid: '#b8a48a', comet: '#9be7ff', craft: '#7dff9b', relay: '#ffb23e' };
  const KIND_R = { star: 11, planet: 6, moon: 3.6, dwarf: 4.6, asteroid: 3, comet: 3.6, craft: 6.5, relay: 6.5 };
  const KIND_PRIO = { star: 0, planet: 1, dwarf: 2, relay: 3, craft: 4, comet: 5, asteroid: 6, moon: 7 };
  const LINK_COLOR = { up: '#53e0ff', idle: 'rgba(150,170,205,0.40)', down: '#ff5d5d' };
  const FONT = '12px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif';

  function rgba(color, a) {
    // Accepts #rgb/#rrggbb/#rrggbbaa; anything else (CSS names) is returned as-is.
    const m = /^#([0-9a-f]{3}|[0-9a-f]{6})/i.exec(color || '');
    if (!m) return color;
    let h = m[1];
    if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
    return 'rgba(' + parseInt(h.slice(0, 2), 16) + ',' + parseInt(h.slice(2, 4), 16) + ',' + parseInt(h.slice(4, 6), 16) + ',' + a + ')';
  }

  /** Draw one object marker (also used for the legend). */
  function drawMarker(ctx, kind, x, y, color, r, ang) {
    ctx.save();
    ctx.translate(x, y);
    if (kind === 'star') {
      const g = ctx.createRadialGradient(0, 0, r * 0.3, 0, 0, r * 3.2);
      g.addColorStop(0, rgba(color, 0.9)); g.addColorStop(0.4, rgba(color, 0.25)); g.addColorStop(1, rgba(color, 0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, r * 3.2, 0, 7); ctx.fill();
      ctx.fillStyle = '#fff6d6'; ctx.beginPath(); ctx.arc(0, 0, r * 0.75, 0, 7); ctx.fill();
      ctx.fillStyle = color; ctx.globalAlpha = 0.85; ctx.beginPath(); ctx.arc(0, 0, r, 0, 7); ctx.fill();
    } else if (kind === 'craft') {
      ctx.rotate(-(ang || 0) + Math.PI / 2); // triangle points along heading
      ctx.fillStyle = color; ctx.strokeStyle = 'rgba(255,255,255,0.8)'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(0, -r * 1.25); ctx.lineTo(r * 0.8, r * 0.85); ctx.lineTo(0, r * 0.4); ctx.lineTo(-r * 0.8, r * 0.85); ctx.closePath();
      ctx.fill(); ctx.stroke();
    } else if (kind === 'relay') {
      const g = ctx.createRadialGradient(0, 0, 0, 0, 0, r * 2.4);
      g.addColorStop(0, rgba(color, 0.35)); g.addColorStop(1, rgba(color, 0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, r * 2.4, 0, 7); ctx.fill();
      ctx.fillStyle = color; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(0, -r * 1.2); ctx.lineTo(r * 1.2, 0); ctx.lineTo(0, r * 1.2); ctx.lineTo(-r * 1.2, 0); ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.strokeStyle = rgba(color, 0.7); ctx.lineWidth = 1; ctx.beginPath(); ctx.arc(0, 0, r * 1.9, 0, 7); ctx.stroke();
    } else if (kind === 'asteroid') {
      ctx.rotate(0.6); ctx.fillStyle = color; ctx.fillRect(-r * 0.8, -r * 0.7, r * 1.6, r * 1.4);
    } else if (kind === 'comet') {
      ctx.rotate(-(ang || 0)); // tail points along `ang`
      const g = ctx.createLinearGradient(0, 0, r * 7, 0);
      g.addColorStop(0, rgba(color, 0.7)); g.addColorStop(1, rgba(color, 0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(0, -r * 0.7); ctx.lineTo(r * 7, 0); ctx.lineTo(0, r * 0.7); ctx.closePath(); ctx.fill();
      ctx.fillStyle = color; ctx.beginPath(); ctx.arc(0, 0, r, 0, 7); ctx.fill();
    } else { // planet, moon, dwarf, fallback
      const g = ctx.createRadialGradient(-r * 0.35, -r * 0.35, r * 0.1, 0, 0, r);
      g.addColorStop(0, 'rgba(255,255,255,0.85)'); g.addColorStop(0.35, color); g.addColorStop(1, rgba(color, 0.75));
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(0, 0, r, 0, 7); ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1; ctx.stroke();
      if (kind === 'dwarf') { ctx.strokeStyle = rgba(color, 0.8); ctx.beginPath(); ctx.arc(0, 0, r + 2.5, 0, 7); ctx.stroke(); }
    }
    ctx.restore();
  }

  class CortexView {
    constructor(canvas, app) {
      this.canvas = canvas; this.ctx = canvas.getContext('2d'); this.app = app;
      this.W = 0; this.H = 0; this.dpr = 1;
      this.dirty = true; this.wantAnim = false;
      this.hits = []; this.headings = new Map(); this.images = new Map();
      this.selected = null; this.hover = null;
      this.stars = [];
      let seed = 12345; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      for (let k = 0; k < 220; k++) this.stars.push({ x: rnd(), y: rnd(), r: rnd() * 1.1 + 0.2, a: rnd() * 0.5 + 0.15 });
      this.gizmo = document.getElementById('gizmo');
      this.resize();
      this.bindInput();
    }

    get view() { return this.app.scene.view; }
    invalidate() { this.dirty = true; }
    needsFrame() { return this.dirty || this.wantAnim; }

    resize() {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const W = window.innerWidth, H = window.innerHeight;
      this.canvas.width = Math.round(W * dpr); this.canvas.height = Math.round(H * dpr);
      this.W = W; this.H = H; this.dpr = dpr; this.dirty = true;
    }

    // ----------------------------------------------------------- camera
    /** Per-frame camera constants. */
    setupCamera(T) {
      const v = this.view;
      if (v.follow) {
        const p = this.app.scene.position(v.follow, T);
        if (p) v.center = { x: p.x, y: p.y, z: p.z };
      }
      this.cam = {
        Z: v.zoom || 100, cx: v.center.x, cy: v.center.y, cz: v.center.z,
        cr: Math.cos(v.rotation * RAD), sr: Math.sin(v.rotation * RAD),
        ct: Math.cos(v.tilt * RAD), st: Math.sin(v.tilt * RAD),
      };
    }

    /** World (AU) -> screen. d = depth (bigger = closer to the viewer). */
    P(x, y, z) {
      const c = this.cam, dx = x - c.cx, dy = y - c.cy, dz = z - c.cz;
      const x1 = dx * c.cr - dy * c.sr, y1 = dx * c.sr + dy * c.cr;
      return { x: this.W / 2 + c.Z * x1, y: this.H / 2 - c.Z * (y1 * c.ct + dz * c.st), d: dz * c.ct - y1 * c.st };
    }

    /** Screen point -> world point on the plane through the camera center. */
    unproject(sx, sy) {
      const c = this.cam, ct = Math.max(Math.abs(c.ct), 0.2) * (c.ct < 0 ? -1 : 1);
      const x1 = (sx - this.W / 2) / c.Z, y1 = (this.H / 2 - sy) / (c.Z * ct);
      return { x: c.cx + x1 * c.cr + y1 * c.sr, y: c.cy - x1 * c.sr + y1 * c.cr, z: c.cz };
    }

    refreshCamera() { this.setupCamera(this.app.simT()); }

    userChanged() {
      this.app.viewTouched = true;
      this.app.scene.viewExplicit = true;
      this.dirty = true;
      this.app.syncControls();
    }

    zoomAt(factor, sx, sy) {
      this.refreshCamera();
      const v = this.view;
      const before = sx === undefined ? null : this.unproject(sx, sy);
      v.zoom = Math.min(1e10, Math.max(0.01, (v.zoom || 100) * factor));
      if (before && !v.follow) {
        this.refreshCamera();
        const after = this.unproject(sx, sy);
        v.center = { x: v.center.x + before.x - after.x, y: v.center.y + before.y - after.y, z: v.center.z };
      }
      this.userChanged();
    }

    panBy(dxPx, dyPx) {
      this.refreshCamera();
      const v = this.view, c = this.cam;
      if (v.follow) v.follow = null; // dragging the map stops following
      const x1 = -dxPx / c.Z;
      let y1 = 0, dz = 0;
      const up = dyPx / c.Z; // screen-up distance in AU
      if (Math.abs(v.tilt) < 70) y1 = up / c.ct; else dz = up / (c.st || 1);
      v.center = {
        x: v.center.x + x1 * c.cr + y1 * c.sr,
        y: v.center.y - x1 * c.sr + y1 * c.cr,
        z: v.center.z + dz,
      };
      this.userChanged();
    }

    rotateBy(dRot, dTilt) {
      const v = this.view;
      v.rotation = ((v.rotation + dRot + 540) % 360) - 180;
      v.tilt = Math.max(-90, Math.min(90, v.tilt + dTilt));
      this.userChanged();
    }

    /** Fit the given object ids (or everything) into view. */
    fit(ids, auto) {
      const app = this.app, T = app.simT(), v = this.view;
      const pts = [];
      const list = ids && ids.length ? ids : Array.from(app.scene.objects.keys());
      for (const id of list) { const p = app.scene.position(id, T); if (p) pts.push(p); }
      if (!pts.length) return;
      const lo = { x: 1e99, y: 1e99, z: 1e99 }, hi = { x: -1e99, y: -1e99, z: -1e99 };
      for (const p of pts) for (const k of ['x', 'y', 'z']) { lo[k] = Math.min(lo[k], p[k]); hi[k] = Math.max(hi[k], p[k]); }
      v.follow = null;
      v.center = { x: (lo.x + hi.x) / 2, y: (lo.y + hi.y) / 2, z: (lo.z + hi.z) / 2 };
      this.setupCamera(T);
      this.cam.Z = 1; // measure extents in AU
      let ex = 1e-9, ey = 1e-9;
      for (const p of pts) { const s = this.P(p.x, p.y, p.z); ex = Math.max(ex, Math.abs(s.x - this.W / 2)); ey = Math.max(ey, Math.abs(s.y - this.H / 2)); }
      const availW = this.W * 0.8, availH = this.H * 0.72;
      let z = Math.min(availW / 2 / ex, availH / 2 / ey);
      if (pts.length === 1 || !isFinite(z) || z > 1e7) z = pts.length === 1 && v.zoom ? v.zoom : 150;
      v.zoom = Math.min(1e9, Math.max(0.05, z));
      if (!auto) app.scene.viewExplicit = true;
      this.dirty = true;
      app.syncControls();
    }

    // ------------------------------------------------------------ images
    getImage(url) {
      const full = this.app.resolveUrl(url);
      let e = this.images.get(full);
      if (!e) {
        e = { img: new Image(), ok: false };
        e.img.onload = () => { e.ok = true; this.dirty = true; };
        e.img.onerror = () => { e.failed = true; };
        e.img.src = full;
        this.images.set(full, e);
      }
      return e.ok ? e.img : null;
    }

    // -------------------------------------------------------------- frame
    frame(nowMs) {
      const app = this.app, sc = app.scene, ctx = this.ctx, v = this.view;
      const T = sc.clockNow(nowMs);
      this.dirty = false; this.wantAnim = false;
      this.setupCamera(T);
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.drawBackground();
      if (v.grid) this.drawGrid();

      // Resolve screen positions once per frame.
      const pos = new Map();
      for (const o of sc.objects.values()) {
        const p = sc.position(o.id, T);
        if (p) pos.set(o.id, { w: p, s: this.P(p.x, p.y, p.z) });
      }

      const sim = sc.clock, running = !sim.paused && sim.rate !== 0;
      // Orbit / path lines, trails.
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      for (const o of sc.objects.values()) {
        if (!pos.has(o.id)) continue;
        const col = o.color || KIND_COLOR[o.kind] || '#ffffff';
        const lineOn = o.show_path === 'on' || (o.show_path === 'auto' && (o.motion.type === 'orbit' ? v.orbits : v.paths));
        if (lineOn && o.motion.type === 'orbit') this.drawOrbitLine(o, col, T);
        if (lineOn && o.motion.type === 'path') this.drawPathLine(o, col, T);
        if (v.trails && o.trail_s !== 0) this.drawTrail(o, col, T);
        if (running && (o.motion.type === 'orbit' || (o.motion.type === 'path' && o.motion.path.points.length > 1 &&
            T >= o.motion.path.points[0].t && T <= o.motion.path.points[o.motion.path.points.length - 1].t))) this.wantAnim = true;
      }

      // Links.
      const activeTx = [], pairKey = (a, b) => (a < b ? a + '|' + b : b + '|' + a);
      const busy = new Set();
      for (const t of sc.transmissions.values()) {
        if (t.arrive_t + 5 * Math.max(1, Math.abs(sim.rate)) >= T && running) this.wantAnim = true;
        if (T >= t.start_t && T <= t.arrive_t) { activeTx.push(t); busy.add(pairKey(t.from, t.to)); }
      }
      const drawnPairs = new Set();
      this.linkLabels = [];
      for (const l of sc.links.values()) {
        const a = pos.get(l.from), b = pos.get(l.to);
        if (!a || !b) continue;
        drawnPairs.add(pairKey(l.from, l.to));
        const isBusy = busy.has(pairKey(l.from, l.to));
        this.drawLink(a.s, b.s, l, isBusy);
      }
      // Transmissions without a link get a temporary dotted line.
      for (const t of activeTx) {
        const k = pairKey(t.from, t.to), a = pos.get(t.from), b = pos.get(t.to);
        if (!a || !b || drawnPairs.has(k)) continue;
        ctx.save(); ctx.setLineDash([2, 5]); ctx.strokeStyle = 'rgba(255,255,255,0.45)'; ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.moveTo(a.s.x, a.s.y); ctx.lineTo(b.s.x, b.s.y); ctx.stroke(); ctx.restore();
      }
      // One-shot flashes from link.flash.
      this.drawFlashes(pos);

      // Objects, far to near.
      const items = [];
      for (const o of sc.objects.values()) if (pos.has(o.id)) items.push({ o, w: pos.get(o.id).w, s: pos.get(o.id).s });
      items.sort((a, b) => a.s.d - b.s.d);
      this.hits = [];
      const tilted = Math.abs(v.tilt) > 3;
      for (const it of items) {
        if (tilted && Math.abs(it.w.z * this.cam.Z) > 3) this.drawDropLine(it);
      }
      for (const it of items) this.drawObject(it, T, nowMs);

      // Transmission pulses on top.
      for (const t of sc.transmissions.values()) this.drawTransmission(t, pos, T);

      // Labels last, highest priority first, skipping overlaps.
      if (v.labels || this.selected) this.drawLabels(items);
      else { this.labelBoxes = []; this.bodyBoxes = items.map((it) => ({ x: it.s.x - 6, y: it.s.y - 6, w: 12, h: 12 })); }
      if (v.labels) this.drawLinkLabels();
      this.drawSelection(pos, nowMs);
      this.drawScaleBar();
      this.drawGizmo();
      app.noteFrame(T, activeTx);
    }

    drawBackground() {
      const ctx = this.ctx, W = this.W, H = this.H;
      const g = ctx.createRadialGradient(W / 2, H / 2, 0, W / 2, H / 2, Math.hypot(W, H) / 1.6);
      g.addColorStop(0, '#0b1224'); g.addColorStop(1, '#03050b');
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H);
      for (const s of this.stars) { ctx.fillStyle = 'rgba(210,225,255,' + s.a + ')'; ctx.fillRect(s.x * W, s.y * H, s.r, s.r); }
    }

    /** Ecliptic-plane distance rings (AU), centered on the Sun/origin. */
    drawGrid() {
      const ctx = this.ctx, c = this.cam, o = this.P(0, 0, 0);
      const flat = Math.max(Math.abs(c.ct), 0.15);
      const far = Math.max(Math.hypot(o.x, o.y), 1) + Math.hypot(this.W, this.H);
      const rMax = far / (c.Z * flat);
      if (!isFinite(rMax)) return;
      // Pick a 1-2-5 step so rings are >= ~90px apart.
      const raw = 90 / c.Z, mag = Math.pow(10, Math.floor(Math.log10(raw)));
      const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw);
      const n = Math.floor(rMax / step);
      if (n > 60 || step * c.Z > 3e4) return;
      ctx.save();
      ctx.lineWidth = 1;
      for (let k = 1; k <= n; k++) {
        const r = k * step;
        ctx.strokeStyle = 'rgba(120,150,210,' + (k % 5 === 0 ? 0.2 : 0.11) + ')';
        ctx.beginPath();
        const N = 120;
        for (let i = 0; i <= N; i++) {
          const a = i / N * Math.PI * 2, p = this.P(Math.cos(a) * r, Math.sin(a) * r, 0);
          if (i) ctx.lineTo(p.x, p.y); else ctx.moveTo(p.x, p.y);
        }
        ctx.stroke();
        if (k <= 8 || k % 5 === 0) { // label on the +x axis
          const p = this.P(r, 0, 0);
          ctx.fillStyle = 'rgba(140,165,215,0.55)'; ctx.font = '10px ' + FONT;
          ctx.fillText(fmtAU(r), p.x + 3, p.y - 3);
        }
      }
      ctx.restore();
    }

    polyline(pts, close) {
      const ctx = this.ctx; ctx.beginPath();
      pts.forEach((p, i) => { const s = this.P(p.x, p.y, p.z); if (i) ctx.lineTo(s.x, s.y); else ctx.moveTo(s.x, s.y); });
      if (close) ctx.closePath(); ctx.stroke();
    }

    drawOrbitLine(o, col, T) {
      const sc = this.app.scene, r = C.resolveOrbit(sc, o.motion.orbit);
      if (!r) return;
      let center = { x: 0, y: 0, z: 0 };
      if (r.central) { center = sc.position(r.central, T); if (!center) return; }
      const el = r.el, aPx = el.a * this.cam.Z, ctx = this.ctx;
      ctx.save(); ctx.strokeStyle = rgba(col, 0.38); ctx.lineWidth = 1;
      const diag = Math.hypot(this.W, this.H);
      if (aPx < 2500) {
        this.polyline(C.orbitPoints(el, center, 200, 0, Math.PI * 2), true);
      } else { // zoomed in far: draw just the arc near the object
        const E = C.keplerState(el, T, r.phase).E, span = Math.min(Math.PI, 1.6 * diag / aPx);
        this.polyline(C.orbitPoints(el, center, 140, E - span, E + span), span >= Math.PI);
      }
      ctx.restore();
    }

    drawPathLine(o, col, T) {
      const path = o.motion.path, pts = path.points, ctx = this.ctx;
      if (pts.length < 2) return;
      const samples = []; // {t, p}
      const per = path.interp === 'linear' ? 1 : Math.max(1, Math.min(20, Math.ceil(300 / pts.length)));
      const stride = Math.max(1, Math.floor(pts.length / 1500));
      for (let k = 0; k < pts.length; k += stride) {
        samples.push({ t: pts[k].t, p: pts[k].pos });
        if (per > 1 && k + stride < pts.length) {
          for (let j = 1; j < per; j++) { const t = pts[k].t + (pts[k + stride].t - pts[k].t) * j / per; samples.push({ t, p: C.pathAt(path, t) }); }
        }
      }
      const past = samples.filter((s) => s.t <= T), future = samples.filter((s) => s.t > T);
      const cur = C.pathAt(path, T);
      ctx.save(); ctx.lineWidth = 1.2;
      if (T > pts[0].t) { ctx.strokeStyle = rgba(col, 0.5); this.polyline(past.concat([{ t: T, p: cur }]).map((s) => s.p)); }
      if (T < pts[pts.length - 1].t) { ctx.setLineDash([4, 5]); ctx.strokeStyle = rgba(col, 0.35); this.polyline([cur].concat(future.map((s) => s.p))); }
      // waypoint ticks
      if (pts.length <= 60) { ctx.fillStyle = rgba(col, 0.55); for (const w of pts) { const s = this.P(w.pos.x, w.pos.y, w.pos.z); ctx.fillRect(s.x - 1.5, s.y - 1.5, 3, 3); } }
      ctx.restore();
    }

    drawTrail(o, col, T) {
      const sc = this.app.scene, m = o.motion;
      let L = o.trail_s;
      if (L < 0) { // automatic
        if (m.type === 'orbit') { const r = C.resolveOrbit(sc, m.orbit); L = r ? r.el.period_s * 0.2 : 0; }
        else if (m.type === 'path' && m.path.points.length > 1) L = Math.max(0, T - m.path.points[0].t);
        else L = 0;
      }
      if (!(L > 0)) return;
      const ctx = this.ctx, N = 48; let prev = null;
      ctx.save(); ctx.lineWidth = 1.6;
      for (let k = 0; k <= N; k++) {
        const t = T - L * (1 - k / N), p = sc.position(o.id, t);
        if (!p) { prev = null; continue; }
        const s = this.P(p.x, p.y, p.z);
        if (prev) { ctx.strokeStyle = rgba(col, 0.75 * (k / N)); ctx.beginPath(); ctx.moveTo(prev.x, prev.y); ctx.lineTo(s.x, s.y); ctx.stroke(); }
        prev = s;
      }
      ctx.restore();
    }

    drawLink(a, b, l, busy) {
      const ctx = this.ctx;
      ctx.save();
      const base = l.color || LINK_COLOR[l.state];
      if (busy) { // a transmission is in flight over this link
        ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.lineWidth = 2.6; ctx.shadowColor = l.color || '#7fe3ff'; ctx.shadowBlur = 14;
      } else if (l.state === 'up') {
        ctx.strokeStyle = base; ctx.lineWidth = 1.8; ctx.shadowColor = base; ctx.shadowBlur = 8;
      } else if (l.state === 'down') {
        ctx.strokeStyle = LINK_COLOR.down; ctx.lineWidth = 1.3; ctx.setLineDash([6, 6]);
      } else { ctx.strokeStyle = base; ctx.lineWidth = 1; }
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      if (l.label && this.view.labels) this.linkLabels.push({ a, b, text: l.label }); // drawn later, with the labels
      ctx.restore();
    }

    drawFlashes(pos) {
      const app = this.app, ctx = this.ctx, nowPerf = performance.now();
      app.flashes = app.flashes.filter((f) => nowPerf - f.start < f.duration_ms);
      for (const f of app.flashes) {
        const l = app.scene.links.get(f.id);
        if (!l) continue;
        const a = pos.get(l.from), b = pos.get(l.to);
        if (!a || !b) continue;
        this.wantAnim = true;
        const k = (nowPerf - f.start) / f.duration_ms; // 0..1
        ctx.save(); ctx.shadowColor = f.color; ctx.shadowBlur = 18; ctx.lineCap = 'round';
        if (f.style === 'pulse') {
          const x = a.s.x + (b.s.x - a.s.x) * k, y = a.s.y + (b.s.y - a.s.y) * k;
          ctx.strokeStyle = rgba(f.color, 0.5); ctx.lineWidth = 2; ctx.beginPath(); ctx.moveTo(a.s.x, a.s.y); ctx.lineTo(x, y); ctx.stroke();
          ctx.fillStyle = f.color; ctx.beginPath(); ctx.arc(x, y, 5, 0, 7); ctx.fill();
        } else {
          const al = 1 - k;
          ctx.strokeStyle = rgba(f.color, Math.max(0, al)); ctx.lineWidth = 2 + 5 * al;
          ctx.beginPath(); ctx.moveTo(a.s.x, a.s.y); ctx.lineTo(b.s.x, b.s.y); ctx.stroke();
        }
        ctx.restore();
      }
    }

    drawDropLine(it) {
      const ctx = this.ctx, foot = this.P(it.w.x, it.w.y, 0);
      ctx.save(); ctx.strokeStyle = 'rgba(140,170,230,0.28)'; ctx.setLineDash([2, 3]); ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(foot.x, foot.y); ctx.lineTo(it.s.x, it.s.y); ctx.stroke();
      ctx.setLineDash([]); ctx.fillStyle = 'rgba(140,170,230,0.45)'; ctx.beginPath(); ctx.ellipse(foot.x, foot.y, 2.6, 2.6 * Math.max(0.35, Math.abs(this.cam.ct)), 0, 0, 7); ctx.fill();
      ctx.restore();
    }

    /** Pick the LOD image + sprite size for an object at the current zoom. */
    spriteFor(o) {
      if (!o.image) return null;
      let url = o.image.url, size = o.image.size_px || 32;
      for (const l of o.image.lod) if (this.cam.Z >= l.min_zoom) { url = l.url; if (l.size_px) size = l.size_px; }
      const img = this.getImage(url);
      return img ? { img, size } : null;
    }

    drawObject(it, T, nowMs) {
      const o = it.o, s = it.s, ctx = this.ctx;
      if (s.x < -60 || s.y < -60 || s.x > this.W + 60 || s.y > this.H + 60) return;
      const col = o.color || KIND_COLOR[o.kind] || '#ffffff';
      let r = (o.radius_hint || KIND_R[o.kind] || 5);
      const phys = o.radius_km ? o.radius_km / C.AU_KM * this.cam.Z : 0;
      // Heading for crafts / comet tails (screen angle).
      let ang = this.headings.get(o.id) || 0;
      if (o.kind === 'craft' || o.kind === 'comet') {
        const dt = Math.max(1, Math.abs(this.app.scene.clock.rate) * 0.5) * (this.app.scene.clock.rate < 0 ? -1 : 1);
        const p2 = this.app.scene.position(o.id, T + dt);
        if (p2) {
          const s2 = this.P(p2.x, p2.y, p2.z), dx = s2.x - s.x, dy = s2.y - s.y;
          if (Math.hypot(dx, dy) > 1e-6) { ang = Math.atan2(-dy, dx); this.headings.set(o.id, ang); }
        }
        if (o.kind === 'comet') { // tail points away from the Sun
          const sun = this.P(0, 0, 0); ang = Math.atan2(-(s.y - sun.y), s.x - sun.x);
        }
      }
      const sprite = this.spriteFor(o);
      let hitR = Math.max(r, 9);
      if (sprite) {
        const size = Math.max(sprite.size, phys * 2);
        ctx.drawImage(sprite.img, s.x - size / 2, s.y - size / 2, size, size);
        hitR = Math.max(hitR, size / 2);
      } else if (phys > r) { // big enough on screen to show its true size
        const g = ctx.createRadialGradient(s.x - phys * 0.3, s.y - phys * 0.3, phys * 0.1, s.x, s.y, phys);
        g.addColorStop(0, 'rgba(255,255,255,0.6)'); g.addColorStop(0.3, col); g.addColorStop(1, rgba(col, 0.7));
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(s.x, s.y, Math.min(phys, 1e5), 0, 7); ctx.fill();
        hitR = Math.max(hitR, Math.min(phys, 200));
      } else drawMarker(ctx, o.kind, s.x, s.y, col, r, ang);
      this.hits.push({ id: o.id, x: s.x, y: s.y, r: hitR + 4, d: s.d, rr: Math.max(r, sprite ? sprite.size / 2 : 0) });
    }

    drawLabels(items) {
      const ctx = this.ctx, boxes = [], v = this.view;
      this.labelBoxes = boxes;
      // objects themselves count as occupied, so link labels don't sit on top of a body
      this.bodyBoxes = items.map((it) => { const h = this.hits.find((q) => q.id === it.o.id); const rr = h ? h.rr : 6; return { x: it.s.x - rr, y: it.s.y - rr, w: 2 * rr, h: 2 * rr }; });
      ctx.font = FONT; ctx.textBaseline = 'alphabetic';
      const order = items.slice().sort((a, b) => (KIND_PRIO[a.o.kind] - KIND_PRIO[b.o.kind]));
      // selected first so it always wins a collision
      order.sort((a, b) => (a.o.id === this.selected ? -1 : 0) - (b.o.id === this.selected ? -1 : 0));
      for (const it of order) {
        const o = it.o, s = it.s, force = o.id === this.selected || o.id === this.hover;
        if (!force && (!v.labels || !o.label_visible)) continue;
        if (s.x < -20 || s.y < -20 || s.x > this.W + 20 || s.y > this.H + 20) continue;
        const text = o.label !== null && o.label !== undefined ? o.label : o.name;
        if (!text) continue;
        const hit = this.hits.find((h) => h.id === o.id);
        const off = (hit ? hit.rr : 6) + 5;
        const w = ctx.measureText(text).width, box = { x: s.x + off, y: s.y - 15, w, h: 15 };
        if (!force && boxes.some((b) => box.x < b.x + b.w + 3 && box.x + box.w + 3 > b.x && box.y < b.y + b.h && box.y + box.h > b.y)) continue;
        boxes.push(box);
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(3,6,14,0.85)'; ctx.strokeText(text, box.x, s.y - 4);
        ctx.fillStyle = force ? '#ffffff' : 'rgba(222,232,252,0.95)'; ctx.fillText(text, box.x, s.y - 4);
      }
    }

    /**
     * Link labels. Normally at the middle of the link; if that spot is taken by an object label
     * (e.g. "blocked by the Sun" on top of the Sun's label in top-down view) or another link label,
     * try nearby spots along the link and to either side of it.
     */
    drawLinkLabels() {
      const ctx = this.ctx, boxes = (this.labelBoxes || []).concat(this.bodyBoxes || []);
      ctx.save(); ctx.font = '11px ' + FONT; ctx.textBaseline = 'alphabetic';
      const hit = (r) => boxes.some((b) => r.x < b.x + b.w + 3 && r.x + r.w + 3 > b.x && r.y < b.y + b.h + 2 && r.y + r.h + 2 > b.y);
      for (const L of this.linkLabels || []) {
        const w = ctx.measureText(L.text).width, h = 13;
        const dx = L.b.x - L.a.x, dy = L.b.y - L.a.y, len = Math.hypot(dx, dy) || 1;
        const nx = -dy / len, ny = dx / len; // unit normal
        let best = null;
        const tries = [[0.5, 0], [0.38, 0], [0.62, 0], [0.5, 16], [0.5, -16], [0.3, 0], [0.7, 0], [0.38, 16], [0.62, -16], [0.5, 30], [0.5, -30]];
        for (const [f, off] of tries) {
          const cx = L.a.x + dx * f + nx * off, cy = L.a.y + dy * f + ny * off;
          const r = { x: cx - w / 2, y: cy - h / 2 - 2, w, h };
          if (!hit(r)) { best = r; break; }
        }
        if (!best) { const cx = (L.a.x + L.b.x) / 2, cy = (L.a.y + L.b.y) / 2; best = { x: cx - w / 2, y: cy - h / 2 - 2, w, h }; }
        boxes.push(best);
        ctx.lineWidth = 3; ctx.strokeStyle = 'rgba(3,6,14,0.85)'; ctx.strokeText(L.text, best.x, best.y + 11);
        ctx.fillStyle = 'rgba(190,205,235,0.9)'; ctx.fillText(L.text, best.x, best.y + 11);
      }
      ctx.restore();
    }

    drawTransmission(t, pos, T) {
      const a = pos.get(t.from), b = pos.get(t.to), ctx = this.ctx, sc = this.app.scene;
      if (!a || !b) return;
      const col = t.color || '#ffe27a';
      if (T >= t.start_t && T <= t.arrive_t) {
        this.wantAnim = true;
        const f = t.duration_s > 0 ? (T - t.start_t) / t.duration_s : 1;
        const x = a.s.x + (b.s.x - a.s.x) * f, y = a.s.y + (b.s.y - a.s.y) * f;
        ctx.save(); ctx.lineCap = 'round';
        const g = ctx.createLinearGradient(a.s.x, a.s.y, x, y);
        g.addColorStop(0, rgba(col, 0.1)); g.addColorStop(1, rgba(col, 0.95));
        ctx.strokeStyle = g; ctx.lineWidth = 3; ctx.shadowColor = col; ctx.shadowBlur = 12;
        ctx.beginPath(); ctx.moveTo(a.s.x, a.s.y); ctx.lineTo(x, y); ctx.stroke();
        ctx.shadowBlur = 22; ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.arc(x, y, 5, 0, 7); ctx.fill();
        ctx.shadowBlur = 0; ctx.strokeStyle = col; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x, y, 8.5, 0, 7); ctx.stroke();
        ctx.restore();
      }
      // arrival ring: ~1.2 wall-seconds after arrival while the clock runs
      const rate = Math.abs(sc.clock.rate);
      if (T > t.arrive_t && rate > 0 && !sc.clock.paused) {
        const age = (T - t.arrive_t) / rate;
        if (age < 1.2) {
          this.wantAnim = true;
          ctx.save(); ctx.strokeStyle = rgba(col, 1 - age / 1.2); ctx.lineWidth = 2.5; ctx.shadowColor = col; ctx.shadowBlur = 10;
          ctx.beginPath(); ctx.arc(b.s.x, b.s.y, 8 + 34 * age / 1.2, 0, 7); ctx.stroke(); ctx.restore();
        }
      }
    }

    drawSelection(pos, nowMs) {
      if (!this.selected) return;
      const p = pos.get(this.selected);
      if (!p) return;
      const ctx = this.ctx, hit = this.hits.find((h) => h.id === this.selected), r = (hit ? hit.rr : 6) + 7 + 1.5 * Math.sin(nowMs / 250);
      ctx.save(); ctx.strokeStyle = 'rgba(108,211,255,0.9)'; ctx.lineWidth = 1.4; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(p.s.x, p.s.y, r, 0, 7); ctx.stroke(); ctx.restore();
      this.wantAnim = true;
    }

    drawScaleBar() {
      const ctx = this.ctx, Z = this.cam.Z;
      const raw = 110 / Z, mag = Math.pow(10, Math.floor(Math.log10(raw)));
      const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw), px = step * Z;
      const x0 = this.W / 2 - px / 2, y = this.H - (this.app.hasReplayBar() ? 74 : 22) - (window.innerWidth <= 720 ? 40 : 0);
      if (window.innerWidth <= 720) return;
      ctx.save(); ctx.strokeStyle = 'rgba(180,200,240,0.7)'; ctx.fillStyle = 'rgba(190,208,240,0.85)'; ctx.lineWidth = 1.2; ctx.font = '11px ' + FONT;
      ctx.beginPath(); ctx.moveTo(x0, y - 4); ctx.lineTo(x0, y); ctx.lineTo(x0 + px, y); ctx.lineTo(x0 + px, y - 4); ctx.stroke();
      ctx.textAlign = 'center'; ctx.fillText(fmtAU(step) + '  \u00b7  ' + fmtDur(step * C.LIGHT_S_PER_AU) + ' light', x0 + px / 2, y - 8);
      ctx.restore();
    }

    drawGizmo() {
      const g = this.gizmo; if (!g || g.offsetParent === null) return;
      const ctx = g.getContext('2d'), c = this.cam, S = 56, R = 20;
      ctx.setTransform(1, 0, 0, 1, 0, 0); ctx.clearRect(0, 0, S, S);
      const axes = [['x', 1, 0, 0, '#ff6b6b'], ['y', 0, 1, 0, '#6bff9a'], ['z', 0, 0, 1, '#6bb0ff']];
      const proj = axes.map((a) => {
        const x1 = a[1] * c.cr - a[2] * c.sr, y1 = a[1] * c.sr + a[2] * c.cr;
        return { n: a[0], x: S / 2 + R * x1, y: S / 2 - R * (y1 * c.ct + a[3] * c.st), d: a[3] * c.ct - y1 * c.st, col: a[4] };
      }).sort((a, b) => a.d - b.d);
      ctx.font = '10px ' + FONT; ctx.lineWidth = 1.6; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      for (const p of proj) {
        ctx.strokeStyle = p.col; ctx.fillStyle = p.col;
        ctx.beginPath(); ctx.moveTo(S / 2, S / 2); ctx.lineTo(p.x, p.y); ctx.stroke();
        ctx.fillText(p.n, S / 2 + (p.x - S / 2) * 1.28, S / 2 + (p.y - S / 2) * 1.28);
      }
    }

    // ------------------------------------------------------------- input
    hitAt(x, y) {
      let best = null;
      for (const h of this.hits) {
        const d = Math.hypot(h.x - x, h.y - y);
        if (d <= h.r && (!best || d < best.dist - 3 || (Math.abs(d - best.dist) <= 3 && h.d > best.h.d))) best = { h, dist: d };
      }
      return best ? best.h.id : null;
    }

    bindInput() {
      const cv = this.canvas, ptrs = new Map();
      let moved = 0, downAt = 0, mode = null, last = null, pinch = null;
      const gestures = () => this.app.scene.ui.gestures;
      const rel = (e) => { const r = cv.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };

      cv.addEventListener('contextmenu', (e) => e.preventDefault());
      cv.addEventListener('pointerdown', (e) => {
        cv.setPointerCapture(e.pointerId);
        ptrs.set(e.pointerId, rel(e));
        if (ptrs.size === 1) { moved = 0; downAt = performance.now(); last = rel(e); mode = (e.button === 2 || e.ctrlKey || e.altKey || e.shiftKey) ? 'orbit' : 'pan'; cv.classList.add('dragging'); }
        if (ptrs.size === 2) {
          const [a, b] = Array.from(ptrs.values());
          pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), ang: Math.atan2(a.y - b.y, a.x - b.x), cx: (a.x + b.x) / 2, cy: (a.y + b.y) / 2 };
          mode = 'pinch'; moved = 99;
        }
      });
      cv.addEventListener('pointermove', (e) => {
        const p = rel(e);
        if (!ptrs.has(e.pointerId)) { // hover
          const id = this.hitAt(p.x, p.y);
          if (id !== this.hover) { this.hover = id; cv.classList.toggle('hot', !!id); this.dirty = true; }
          return;
        }
        ptrs.set(e.pointerId, p);
        if (!gestures()) return;
        if (mode === 'pinch' && ptrs.size >= 2) {
          const [a, b] = Array.from(ptrs.values());
          const d = Math.hypot(a.x - b.x, a.y - b.y), ang = Math.atan2(a.y - b.y, a.x - b.x), cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
          if (pinch.d > 0 && d > 0) this.zoomAt(d / pinch.d, cx, cy);
          this.panBy(cx - pinch.cx, cy - pinch.cy);
          let da = (ang - pinch.ang) / RAD; if (da > 180) da -= 360; if (da < -180) da += 360;
          if (Math.abs(da) < 60) this.rotateBy(-da, 0);
          pinch = { d, ang, cx, cy };
          return;
        }
        if (ptrs.size === 1 && last) {
          const dx = p.x - last.x, dy = p.y - last.y;
          moved += Math.abs(dx) + Math.abs(dy); last = p;
          if (moved < 4) return;
          if (mode === 'orbit') this.rotateBy(-dx * 0.4, dy * 0.4); else this.panBy(dx, dy);
        }
      });
      const up = (e) => {
        const wasOne = ptrs.size === 1;
        ptrs.delete(e.pointerId);
        if (ptrs.size < 2 && mode === 'pinch') { mode = 'pan'; last = ptrs.size ? Array.from(ptrs.values())[0] : null; pinch = null; }
        if (!ptrs.size) {
          cv.classList.remove('dragging');
          if (wasOne && moved < 5 && performance.now() - downAt < 600 && e.type === 'pointerup') {
            const p = rel(e); this.app.select(this.hitAt(p.x, p.y));
          }
          mode = null;
        }
      };
      cv.addEventListener('pointerup', up);
      cv.addEventListener('pointercancel', up);
      cv.addEventListener('pointerleave', () => { if (this.hover) { this.hover = null; this.dirty = true; } });
      cv.addEventListener('wheel', (e) => {
        e.preventDefault();
        if (!gestures()) return;
        const p = rel(e), k = e.ctrlKey ? 0.012 : 0.0016;
        if (e.shiftKey && !e.ctrlKey) this.rotateBy(-e.deltaY * 0.2, 0);
        else this.zoomAt(Math.exp(-e.deltaY * k), p.x, p.y);
      }, { passive: false });
      // Safari pinch-zoom gesture events on trackpads.
      let gs = 1;
      cv.addEventListener('gesturestart', (e) => { e.preventDefault(); gs = 1; });
      cv.addEventListener('gesturechange', (e) => { e.preventDefault(); if (gestures()) { this.zoomAt(e.scale / gs, this.W / 2, this.H / 2); gs = e.scale; } });
      window.addEventListener('resize', () => this.resize());
      window.addEventListener('keydown', (e) => {
        if (/^(INPUT|SELECT|TEXTAREA)$/.test((e.target || {}).tagName) || e.metaKey || e.ctrlKey || !gestures()) return;
        if (e.key === '+' || e.key === '=') this.zoomAt(1.3, this.W / 2, this.H / 2);
        else if (e.key === '-' || e.key === '_') this.zoomAt(1 / 1.3, this.W / 2, this.H / 2);
        else if (e.key === 'f' || e.key === 'F') this.fit();
        else if (e.key === 'ArrowLeft') this.panBy(60, 0);
        else if (e.key === 'ArrowRight') this.panBy(-60, 0);
        else if (e.key === 'ArrowUp') this.panBy(0, 60);
        else if (e.key === 'ArrowDown') this.panBy(0, -60);
      });
    }
  }

  // ------------------------------------------------------------ formatting
  function fmtAU(v) {
    if (v >= 1) return +v.toPrecision(4) + ' AU';
    if (v >= 0.001) return +v.toPrecision(3) + ' AU';
    const km = v * C.AU_KM;
    if (km >= 1) return +km.toPrecision(3) + ' km';
    return +(km * 1000).toPrecision(3) + ' m';
  }
  function fmtDur(s) {
    s = Math.abs(s);
    if (s < 1) return (s * 1000).toFixed(0) + ' ms';
    if (s < 90) return s.toFixed(s < 10 ? 1 : 0) + ' s';
    if (s < 5400) return Math.floor(s / 60) + 'm ' + String(Math.round(s % 60)).padStart(2, '0') + 's';
    if (s < 172800) return Math.floor(s / 3600) + 'h ' + String(Math.round((s % 3600) / 60)).padStart(2, '0') + 'm';
    return (s / 86400).toFixed(1) + ' d';
  }

  root.CortexView = CortexView;
  root.CortexView.drawMarker = drawMarker;
  root.CortexView.fmtAU = fmtAU;
  root.CortexView.fmtDur = fmtDur;
  root.CortexView.KIND_COLOR = KIND_COLOR;
})(window);
