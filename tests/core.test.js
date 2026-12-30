/* Copyright (c) 2026 Drew Gislason */
// Unit tests for web/cortex-core.js.   Run:  node --test tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const C = require('../web/cortex-core.js');

const near = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, a + ' != ' + b);
const put = (s, data, wall = 0) => s.apply({ type: 'object.put', data }, wall);
const ok = (r) => assert.ok(r.ok, JSON.stringify(r));

test('ISO 8601 parsing and formatting', () => {
  assert.strictEqual(C.parseISO('1970-01-01T00:00:00Z'), 0);
  assert.strictEqual(C.parseISO('2000-01-01T12:00:00Z'), 946728000);
  assert.strictEqual(C.parseISO('2000-01-01T12:00:00+02:00'), 946728000 - 7200);
  assert.strictEqual(C.parseISO('2000-01-01 12:00:00.5'), 946728000.5);
  assert.strictEqual(C.parseISO('2000-03-01'), 951868800);
  assert.throws(() => C.parseISO('tomorrow'));
  assert.throws(() => C.parseISO('2000-02-30'));
  assert.strictEqual(C.formatISO(946728000000), '2000-01-01T12:00:00.000Z');
});

test('durations and friendly rates', () => {
  assert.strictEqual(C.parseDuration('90'), 90);
  assert.strictEqual(C.parseDuration('1.5h'), 5400);
  assert.strictEqual(C.parseDuration('30 min'), 1800);
  assert.strictEqual(C.parseDuration('h'), 3600);
  assert.throws(() => C.parseDuration('3 parsecs'));
  assert.strictEqual(C.parseRate('1h/s'), 3600);
  assert.strictEqual(C.parseRate('1d/10s'), 8640);
  near(C.parseRate('1s/10min'), 1 / 600);
  assert.strictEqual(C.parseRate('x0.5'), 0.5);
  assert.strictEqual(C.parseRate('100x'), 100);
  assert.strictEqual(C.parseRate('realtime'), 1);
  assert.throws(() => C.parseRate('fast'));
});

test('kepler: circular quarter orbit, inclination, eccentric peri/apo', () => {
  const el = (e, i) => ({ central: null, a: 1, e, i, raan: 0, argp: 0, m0: 0, epoch_t: 0, period_s: 1000 });
  let p = C.keplerState(el(0, 0), 250, 0).pos;
  near(p.x, 0); near(p.y, 1); near(p.z, 0);
  p = C.keplerState(el(0, 90), 250, 0).pos;
  near(p.z, 1);
  near(C.keplerState(el(0.5, 0), 0, 0).pos.x, 0.5);
  near(C.keplerState(el(0.5, 0), 500, 0).pos.x, -1.5);
});

test('waypoint path: hermite hits points, holds ends, honours velocity', () => {
  const w = (t, x, v) => ({ t, pos: { x, y: 0, z: 0 }, vel_kms: v });
  const path = { interp: 'cubic', points: [w(0, 0), w(10, 1), w(20, 2)] };
  near(C.pathAt(path, 10).x, 1); near(C.pathAt(path, 5).x, 0.5);
  assert.strictEqual(C.pathAt(path, -5).x, 0); assert.strictEqual(C.pathAt(path, 99).x, 2);
  // zero end velocities make an ease-in/ease-out curve: midpoint still 0.5 but slope at 1/4 is lower than linear
  const eased = { interp: 'cubic', points: [w(0, 0, { x: 0, y: 0, z: 0 }), w(10, 1, { x: 0, y: 0, z: 0 })] };
  near(C.pathAt(eased, 5).x, 0.5); assert.ok(C.pathAt(eased, 2.5).x < 0.25);
  const lin = { interp: 'linear', points: [w(0, 0), w(10, 1)] };
  near(C.pathAt(lin, 2.5).x, 0.25);
});

test('orbit: default Sun period, gm, ref phase, central moon', () => {
  const s = new C.Scene(0);
  ok(put(s, { id: 'earth', kind: 'planet', orbit: { a: 1 } }));
  near(s.objects.get('earth').motion.orbit.period_s / 86400, 365.25, 0.1);
  ok(put(s, { id: 'ra', kind: 'relay', orbit: { ref: 'earth', phase_deg: 120 } }));
  const p = s.position('ra', 0);
  near(p.x, -0.5, 1e-9); near(p.y, Math.sqrt(3) / 2, 1e-9);
  ok(put(s, { id: 'moon', kind: 'moon', orbit: { central: 'earth', a: 0.00257, period: '27.32d' } }));
  const m = s.position('moon', 0), e = s.position('earth', 0);
  near(m.x - e.x, 0.00257, 1e-12);
  ok(put(s, { id: 'g', kind: 'planet', orbit: { central: 'earth', a: 0.0001, gm: 3.986004418e5 } })); // GM given
  assert.ok(s.objects.get('g').motion.orbit.period_s > 0);
  assert.ok(!put(s, { id: 'bad', kind: 'moon', orbit: { central: 'earth', a: 0.001 } }).ok); // needs period or gm
  assert.ok(!put(s, { id: 'bad2', kind: 'moon', orbit: { ref: 'ra' } }).ok);                  // ref must point at real elements
});

test('[CV-OBJ-5,CV-OBJ-7] motion commands: static, waypoint append, path replace, one motion per command', () => {
  const s = new C.Scene(0);
  ok(put(s, { id: 'c', kind: 'craft', pos: { x: 1, y: 2 } }));
  assert.deepStrictEqual(s.position('c', 0), { x: 1, y: 2, z: 0 });
  ok(put(s, { id: 'c', pos: { x: 3, y: 0, z: 1 }, t: 100 })); // becomes a path
  ok(put(s, { id: 'c', pos: { x: 4, y: 0, z: 1 }, t: 200 }));
  assert.strictEqual(s.objects.get('c').motion.type, 'path');
  assert.strictEqual(s.objects.get('c').motion.path.points.length, 2);
  near(s.position('c', 150).x, 3.5);
  assert.ok(!put(s, { id: 'c', pos: { x: 0, y: 0 }, orbit: { a: 1 } }).ok);
  assert.ok(!put(s, { id: 'c', t: 5 }).ok);
});

test('[CV-API-26,CV-TST-2] validation: typos, kinds, colors, new object needs kind and motion', () => {
  const s = new C.Scene(0);
  const r = put(s, { id: 'x', knd: 'planet' });
  assert.ok(!r.ok); assert.strictEqual(r.error.field, 'knd');
  assert.ok(!put(s, { id: 'x', kind: 'planet' }).ok);                       // no motion
  assert.ok(!put(s, { id: 'x', kind: 'blob', pos: { x: 0, y: 0 } }).ok);
  assert.ok(!put(s, { id: 'x', kind: 'planet', pos: { x: 0, y: 0 }, color: 'not a color!' }).ok);
  assert.ok(!put(s, { id: 'bad id', kind: 'planet', pos: { x: 0, y: 0 } }).ok);
  assert.ok(!put(s, { id: 'x', kind: 'planet', pos: { x: NaN, y: 0 } }).ok);
  assert.strictEqual(s.objects.size, 0);
});

test('label, visibility and image (with LOD) are updatable', () => {
  const s = new C.Scene(0);
  ok(put(s, { id: 'mars', kind: 'planet', pos: { x: 1, y: 0 }, label: 'Mars', image: { url: 'a.png', lod: [{ min_zoom: 500, url: 'c.png' }, { min_zoom: 50, url: 'b.png' }] } }));
  assert.deepStrictEqual(s.objects.get('mars').image.lod.map((l) => l.url), ['b.png', 'c.png']); // sorted
  ok(put(s, { id: 'mars', label: null, label_visible: false }));
  assert.strictEqual(s.objects.get('mars').label, null);
  assert.strictEqual(s.objects.get('mars').label_visible, false);
  ok(put(s, { id: 'mars', image: 'https://example.com/m.png' }));
  assert.strictEqual(s.objects.get('mars').image.url, 'https://example.com/m.png');
  ok(put(s, { id: 'mars', image: null }));
  assert.strictEqual(s.objects.get('mars').image, null);
  assert.ok(!put(s, { id: 'mars', image: 'javascript:alert(1)' }).ok);
});

test('clock: set, partial update, friendly rate, ISO t, step, epoch', () => {
  const s = new C.Scene(0);
  ok(s.apply({ type: 'clock.set', data: { epoch: '2035-03-01T00:00:00Z', t: 0, rate: '1h/s' } }, 1000));
  assert.strictEqual(s.clock.rate, 3600);
  near(s.clockNow(3000), 7200);
  ok(s.apply({ type: 'clock.set', data: { paused: true } }, 3000));  // t keeps the value at that instant
  near(s.clockNow(9000), 7200);
  ok(s.apply({ type: 'clock.step', data: { dt: '1h' } }, 9000));
  near(s.clockNow(9000), 7200 + 3600);
  ok(s.apply({ type: 'clock.set', data: { t: '2035-03-01T02:00:00Z', paused: false } }, 10000));
  near(s.clockNow(10000), 7200);
  assert.ok(!s.apply({ type: 'clock.set', data: { rate: 'warp' } }, 0).ok);
  assert.ok(!s.apply({ type: 'clock.set', data: {} }, 0).ok);
});

test('transmission: light time computed from positions; explicit duration wins', () => {
  const s = new C.Scene(0);
  ok(put(s, { id: 'a', kind: 'planet', pos: { x: 0, y: 0 } }));
  ok(put(s, { id: 'b', kind: 'planet', pos: { x: 1, y: 0 } }));
  ok(s.apply({ type: 'transmission.start', data: { id: 't1', from: 'a', to: 'b', start_t: 10 } }, 0));
  near(s.transmissions.get('t1').duration_s, 499.004784, 1e-3);
  near(s.transmissions.get('t1').arrive_t, 10 + 499.004784, 1e-3);
  ok(s.apply({ type: 'transmission.start', data: { from: 'a', to: 'b', duration_s: 5 } }, 0)); // auto id
  assert.ok(s.transmissions.has('tx-2'));
  assert.ok(!s.apply({ type: 'transmission.start', data: { id: 't1', from: 'a', to: 'b' } }, 0).ok); // duplicate
  assert.ok(!s.apply({ type: 'transmission.start', data: { from: 'a', to: 'nope' } }, 0).ok);
});

test('[CV-API-6,CV-UI-15] links, flash effect, delete cascade', () => {
  const s = new C.Scene(0);
  ok(put(s, { id: 'a', kind: 'planet', pos: { x: 0, y: 0 } })); ok(put(s, { id: 'b', kind: 'relay', pos: { x: 1, y: 0 } }));
  ok(s.apply({ type: 'link.put', data: { id: 'l', from: 'a', to: 'b', state: 'up' } }, 0));
  const f = s.apply({ type: 'link.flash', data: { id: 'l', color: '#ff0000', duration_ms: 500, style: 'pulse' } }, 0);
  assert.deepStrictEqual(f.effect, { type: 'flash', id: 'l', color: '#ff0000', duration_ms: 500, style: 'pulse' });
  assert.ok(!s.apply({ type: 'link.flash', data: { id: 'nope' } }, 0).ok);
  ok(s.apply({ type: 'transmission.start', data: { id: 't', from: 'a', to: 'b', duration_s: 1 } }, 0));
  ok(s.apply({ type: 'object.delete', data: { id: 'b' } }, 0));
  assert.strictEqual(s.links.size, 0); assert.strictEqual(s.transmissions.size, 0);
});

test('view and ui commands', () => {
  const s = new C.Scene(0);
  ok(put(s, { id: 'earth', kind: 'planet', pos: { x: 1, y: 0 } }));
  const r = s.apply({ type: 'view.set', data: { follow: 'earth', zoom: 5000, tilt: 40, rotation: 15, orbits: false, fit: ['earth'] } }, 0);
  assert.deepStrictEqual(r.effect, { type: 'fit', ids: ['earth'] });
  assert.strictEqual(s.view.follow, 'earth'); assert.strictEqual(s.view.orbits, false); assert.strictEqual(s.view.tilt, 40);
  ok(s.apply({ type: 'view.set', data: { center: { x: 2, y: 3, z: 0 } } }, 0));
  assert.strictEqual(s.view.follow, null);
  assert.ok(!s.apply({ type: 'view.set', data: { tilt: 200 } }, 0).ok);
  assert.ok(!s.apply({ type: 'view.set', data: { follow: 'nobody' } }, 0).ok);
  ok(s.apply({ type: 'ui.set', data: { all: false, clock: true } }, 0));
  assert.strictEqual(s.ui.time, false); assert.strictEqual(s.ui.clock, true);
  ok(s.apply({ type: 'ui.set', data: { time: true } }, 0));
  assert.strictEqual(s.ui.time, true);
});

test('command envelope: flat form, stamps ignored, unknown type, reset', () => {
  const s = new C.Scene(0);
  ok(s.apply({ seq: 5, wall_ms: 123, type: 'object.put', id: 'p', kind: 'planet', pos: { x: 1, y: 1 } }, 0)); // flat form
  assert.ok(s.objects.has('p'));
  assert.strictEqual(s.apply({ type: 'warp.engage', data: {} }, 0).error.code, 'unknown_type');
  assert.ok(!s.apply({ nope: 1 }, 0).ok);
  ok(s.apply({ type: 'ui.set', data: { legend: false } }, 0));
  ok(s.apply({ type: 'reset', data: { all: false } }, 0));
  assert.strictEqual(s.objects.size, 0); assert.strictEqual(s.ui.legend, false);   // ui survives a soft reset
  ok(s.apply({ type: 'reset', data: { all: true } }, 0));
  assert.strictEqual(s.ui.legend, true);
});

test('the recorded demo replays without a single rejected command', () => {
  const fs = require('fs'), path = require('path');
  const file = path.join(__dirname, '..', 'web', 'demo', 'demo.ndjson');
  if (!fs.existsSync(file)) return;
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const s = new C.Scene(lines[0].wall_ms);
  for (const ev of lines) assert.ok(s.apply(ev, ev.wall_ms).ok, 'seq ' + ev.seq);
  assert.strictEqual(s.transmissions.size, 2);
});

// ---------------------------------------------------------------- v0.2: snapshots
const fs = require('fs');
const path = require('path');
function demoScene() {
  const lines = fs.readFileSync(path.join(__dirname, '..', 'web', 'demo', 'demo.ndjson'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const s = new C.Scene(lines[0].wall_ms);
  for (const ev of lines) s.apply(ev, ev.wall_ms);
  return { s, last: lines[lines.length - 1].wall_ms };
}

test('snapshot: round trip of the demo scene is exact, except the re-anchored clock', () => {
  const { s } = demoScene();
  const snap = s.snapshot();
  const s2 = new C.Scene(1);
  assert.deepStrictEqual(s2.loadSnapshot(JSON.parse(JSON.stringify(snap)), 999999), { ok: true });
  const a = s2.snapshot(), b = JSON.parse(JSON.stringify(snap));
  a.clock.anchor_wall_ms = b.clock.anchor_wall_ms = 0; // a restore re-anchors the clock (checked separately)
  assert.deepStrictEqual(a, b);
  for (const id of ['earth', 'moon', 'mars', 'relay-a', 'craft-1']) assert.deepStrictEqual(s2.position(id, 1234), s.position(id, 1234), id);
  near(s2.clockNow(999999 + 4000), s.clockNow(s.clock.anchor + 4000), 1e-6);
});

test('snapshot: GET /api/state document and hand-written snapshots load; moons before their planet is fine', () => {
  const { s } = demoScene();
  const doc = { api_version: '0.2', seq: 7, wall_ms: 1, state: s.snapshot() };
  const a = new C.Scene(0);
  assert.ok(a.loadSnapshot(doc, 50).ok);
  const b = new C.Scene(0);
  const r = b.loadSnapshot({ objects: [
    { id: 'moon', kind: 'moon', orbit: { central: 'earth', a: 0.0026, period: '27.3d' } },
    { id: 'relay', kind: 'relay', orbit: { ref: 'earth', phase_deg: 120 } },
    { id: 'earth', kind: 'planet', orbit: { a: 1 } },
  ], clock: { t: '2035-03-01T00:00:00Z', epoch: '2035-03-01T00:00:00Z' } }, 0);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(b.objects.size, 3);
  near(b.clockNow(0), 0);
});

test('snapshot: invalid snapshots are rejected and leave the scene untouched', () => {
  const { s } = demoScene();
  const before = JSON.stringify(s.snapshot());
  for (const badDoc of [
    { objects: [{ id: 'x', kind: 'planet', psos: { x: 1, y: 2 } }] },
    { objects: [{ id: 'x', kind: 'moon', orbit: { central: 'missing', a: 1, period: 1 } }] },
    { objects: [{ id: 'a', kind: 'moon', orbit: { central: 'b', a: 1, period: 1 } }, { id: 'b', kind: 'moon', orbit: { central: 'a', a: 1, period: 1 } }] },
    { objects: 'nope' },
    { links: [{ id: 'l', from: 'nobody', to: 'earth' }] },
    { bogus: 1 },
  ]) {
    const r = s.loadSnapshot(badDoc, 0);
    assert.strictEqual(r.ok, false, JSON.stringify(badDoc));
    assert.strictEqual(JSON.stringify(s.snapshot()), before);
  }
});

test('snapshot: restoring re-anchors the clock at the restore moment', () => {
  const s = new C.Scene(1000);
  s.apply({ type: 'clock.set', data: { t: 100, rate: 10 } }, 1000);
  const snap = s.snapshot();          // t = 100 at anchor 1000
  snap.clock.t = 150;                 // as the relay would report it 5 s later
  const r = new C.Scene(0);
  assert.ok(r.loadSnapshot(snap, 90000).ok);
  near(r.clockNow(90000), 150);
  near(r.clockNow(91000), 160);
});

test('reset: "all" must be a boolean', () => {
  const s = new C.Scene(0);
  assert.strictEqual(s.apply({ type: 'reset', data: { all: 'yes' } }, 0).ok, false);
  assert.strictEqual(s.apply({ type: 'reset', data: { all: true } }, 0).ok, true);
});

// ---------------------------------------------------------------- default scene (no API input)
test('default scene: clock at the current UTC, Sun, Earth, Moon, Mars, Ceres, Jupiter, Ganymede', () => {
  const wall = Date.UTC(2026, 11, 14, 0, 0, 0);
  const s = new C.Scene(wall);
  for (const r of C.loadDefaultScene(s, wall)) assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(new Date(s.simUnixMs(wall)).toISOString(), '2026-12-14T00:00:00.000Z');
  assert.strictEqual(new Date(s.simUnixMs(wall + 3600000)).toISOString(), '2026-12-14T01:00:00.000Z');
  assert.deepStrictEqual([...s.objects.keys()], ['sun', 'earth', 'moon', 'mars', 'ceres', 'jupiter', 'ganymede']);
  assert.strictEqual(s.objects.get('moon').motion.orbit.central, 'earth');
  assert.strictEqual(s.objects.get('ganymede').motion.orbit.central, 'jupiter');
});

test('default scene: positions match JPL Horizons on 2026-12-14 00:00 TDB within the approximation', () => {
  // Heliocentric J2000-ecliptic vectors from https://ssd.jpl.nasa.gov/api/horizons.api (AU), fetched 2026-12-14
  const H = {
    earth: [0.143486677766521, 0.9739417032009995, -6.137818941477859e-05],
    mars: [-0.8263492615509457, 1.409148963970630, 4.979231917567893e-02],
    jupiter: [-3.898309214015059, 3.634586880076332, 7.212153397378436e-02],
    ceres: [-0.4973673448027878, 2.566698692631178, 1.728719374006633e-01],
  };
  const moonRel = [0.001917256847279153, -0.001894448480889882, -2.710375122650121e-05];   // Moon wrt Earth
  const ganRel = [-0.006795904499336544, 0.002297053511094476, -1.173290744561593e-05];    // Ganymede wrt Jupiter
  const wall = Date.UTC(2026, 11, 14);
  const s = new C.Scene(wall);
  C.loadDefaultScene(s, wall);
  const t = s.clockNow(wall);
  const vec = (id) => { const p = s.position(id, t); return [p.x, p.y, p.z]; };
  const ang = (u, v) => {
    const d = Math.hypot(...u) * Math.hypot(...v);
    return Math.acos(Math.max(-1, Math.min(1, (u[0] * v[0] + u[1] * v[1] + u[2] * v[2]) / d))) * 180 / Math.PI;
  };
  const sub = (a, b) => a.map((x, k) => x - b[k]);
  for (const id of Object.keys(H)) assert.ok(ang(vec(id), H[id]) < 0.05, id + ' ' + ang(vec(id), H[id]));
  assert.ok(ang(sub(vec('moon'), vec('earth')), moonRel) < 5, 'moon');
  assert.ok(ang(sub(vec('ganymede'), vec('jupiter')), ganRel) < 2, 'ganymede');
  // the moons are close to their planets
  assert.ok(Math.hypot(...sub(vec('moon'), vec('earth'))) < 0.003);
  assert.ok(Math.hypot(...sub(vec('ganymede'), vec('jupiter'))) < 0.008);
});

test('default scene: reset and scene.replace replace it (empty scene possible)', () => {
  const wall = Date.UTC(2026, 11, 14);
  const s = new C.Scene(wall);
  C.loadDefaultScene(s, wall);
  assert.strictEqual(s.apply({ type: 'reset', data: { all: true } }, wall).ok, true);
  assert.strictEqual(s.objects.size, 0);
  assert.strictEqual(s.clock.epoch, C.DEFAULT_EPOCH);
  C.loadDefaultScene(s, wall);
  assert.strictEqual(s.loadSnapshot({ objects: [] }, wall).ok, true);
  assert.strictEqual(s.objects.size, 0);
  C.loadDefaultScene(s, wall);
  assert.strictEqual(s.loadSnapshot({ objects: [{ id: 'probe', kind: 'craft', pos: { x: 1, y: 0 } }] }, wall).ok, true);
  assert.deepStrictEqual([...s.objects.keys()], ['probe']);
});

// ---------------------------------------------------------------- simulator control: reverse, jump, pushed positions
test('clock: negative rates run backwards, including string rates', () => {
  const s = new C.Scene(0);
  assert.strictEqual(C.parseRate('-1d/s'), -86400);
  assert.strictEqual(C.parseRate('-2x'), -2);
  assert.ok(s.apply({ type: 'clock.set', data: { t: 1000, rate: -3600 } }, 0).ok);
  near(s.clockNow(10000), 1000 - 36000);
  assert.ok(s.apply({ type: 'clock.set', data: { rate: '-1h/s' } }, 10000).ok);
  near(s.clockNow(11000), 1000 - 36000 - 3600);
  assert.ok(s.apply({ type: 'clock.step', data: { dt: '-1d' } }, 11000).ok);
  near(s.clockNow(11000), 1000 - 39600 - 86400);
});

test('clock: jump to an absolute sim time (ISO, forwards or backwards), rate unchanged', () => {
  const s = new C.Scene(0);
  s.apply({ type: 'clock.set', data: { epoch: '2026-01-01T00:00:00Z', t: '2026-12-14T00:00:00Z', rate: -10 } }, 0);
  assert.ok(s.apply({ type: 'clock.set', data: { t: '2020-01-01T00:00:00Z' } }, 1000).ok);
  assert.strictEqual(new Date(s.simUnixMs(1000)).toISOString(), '2020-01-01T00:00:00.000Z');
  assert.strictEqual(s.clock.rate, -10);
  assert.ok(s.apply({ type: 'clock.set', data: { t: '2031-06-01' } }, 1000).ok);
  assert.strictEqual(new Date(s.simUnixMs(1000)).toISOString(), '2031-06-01T00:00:00.000Z');
});

test('positions pushed from outside: static pos replaces an orbit; timestamped waypoints make a simulator-driven path', () => {
  const s = new C.Scene(0);
  ok(put(s, { id: 'mars', kind: 'planet', orbit: { a: 1.524, period: '687d' } }));
  ok(put(s, { id: 'mars', pos: { x: 0.3, y: 0.4 } }));            // simulator takes over: fixed position
  assert.deepStrictEqual(s.position('mars', 123456), { x: 0.3, y: 0.4, z: 0 });
  ok(put(s, { id: 'mars', pos: { x: 0.5, y: 0.4 }, t: 0 }));       // first timestamped waypoint: becomes a path
  ok(put(s, { id: 'mars', pos: { x: 0.7, y: 0.4 }, t: 100 }));
  ok(put(s, { id: 'mars', pos: { x: 0.6, y: 0.4 }, t: 50 }));      // out of order is fine, sorted by t
  near(s.position('mars', 25).x, 0.55, 1e-9);
  near(s.position('mars', 75).x, 0.65, 1e-9);
  near(s.position('mars', -10).x, 0.5, 1e-9);                     // held outside the range
  ok(put(s, { id: 'mars', orbit: { a: 1.524, period: '687d' } })); // back to a self-propagated orbit
  assert.strictEqual(s.objects.get('mars').motion.type, 'orbit');
});

test('clock: pause freezes sim time, resume continues from the paused time at the current rate', () => {
  const s = new C.Scene(0);
  ok(s.apply({ type: 'clock.set', data: { t: 1000, rate: '10d/s', paused: false } }, 0));
  near(s.clockNow(2000), 1000 + 2 * 864000);            // 2 s at 10 d/s
  ok(s.apply({ type: 'clock.set', data: { paused: true } }, 2000));
  const frozen = s.clockNow(2000);
  near(frozen, 1000 + 2 * 864000);
  near(s.clockNow(5000), frozen);                        // stays frozen while paused
  near(s.clockNow(60000), frozen);
  assert.strictEqual(s.clock.rate, 864000);              // pause keeps the rate
  ok(s.apply({ type: 'clock.set', data: { paused: false } }, 60000));
  near(s.clockNow(60000), frozen);                       // resumes from the paused time, no jump
  near(s.clockNow(61000), frozen + 864000);              // and runs at 10 d/s again
});

test('clock: choosing a new time scale while paused starts the clock at that scale', () => {
  const s = new C.Scene(0);
  ok(s.apply({ type: 'clock.set', data: { t: 0, rate: '1d/s', paused: true } }, 0));
  near(s.clockNow(3000), 0);
  ok(s.apply({ type: 'clock.set', data: { rate: '10d/s', paused: false } }, 3000));
  near(s.clockNow(4000), 864000);
  ok(s.apply({ type: 'clock.step', data: { dt: '1d' } }, 4000));   // stepping works while running
  near(s.clockNow(4000), 864000 + 86400);
  ok(s.apply({ type: 'clock.set', data: { paused: true } }, 4000));
  ok(s.apply({ type: 'clock.step', data: { dt: '-1d' } }, 9000));  // and while paused
  near(s.clockNow(20000), 864000);
  assert.strictEqual(s.clock.paused, true);
});

test('clock: one tick is one second of playback at the current time scale (- and + buttons)', () => {
  const tick = (s) => Math.abs(s.clock.rate) || 1;   // same rule as the viewer's - / + buttons
  const s = new C.Scene(0);
  ok(s.apply({ type: 'clock.set', data: { t: 0, rate: 1, paused: true } }, 0));
  ok(s.apply({ type: 'clock.step', data: { dt: tick(s) } }, 0));
  near(s.clockNow(0), 1);                              // 1x real time: 1 tick = 1 s
  ok(s.apply({ type: 'clock.set', data: { rate: '1d/s' } }, 0));
  ok(s.apply({ type: 'clock.step', data: { dt: tick(s) } }, 0));
  near(s.clockNow(0), 1 + 86400);                      // 1 d/s: 1 tick = 1 day
  ok(s.apply({ type: 'clock.set', data: { rate: '10d/s' } }, 0));
  ok(s.apply({ type: 'clock.step', data: { dt: tick(s) } }, 0));
  near(s.clockNow(0), 1 + 86400 + 864000);             // 10 d/s: 1 tick = 10 days
  ok(s.apply({ type: 'clock.step', data: { dt: -tick(s) } }, 0));
  near(s.clockNow(0), 1 + 86400);                      // back one tick
  assert.strictEqual(s.clock.paused, true);            // stepping does not change paused
  ok(s.apply({ type: 'clock.set', data: { rate: '-10d/s' } }, 0));
  near(tick(s), 864000);                               // negative rates: tick size is the magnitude
});

test('snapshot: canonical object with null optional fields inside orbit loads cleanly', () => {
  const s = new C.Scene(0);
  const r = s.loadSnapshot({
    objects: [
      { id: 'sun', kind: 'star', name: 'Sun', label: null, image: null, pos: { x: 0, y: 0, z: 0 } },
      { id: 'earth', kind: 'planet', name: 'Earth', label: null, image: null,
        orbit: { a: 1, e: 0, i: 0, raan: 0, argp: 0, m0: 0, epoch: 0, period: 31558118.4, gm: null, central: null, ref: null, phase_deg: null } }
    ]
  }, 0);
  assert.equal(r.ok, true);
  assert.equal(s.objects.size, 2);
  assert.ok(s.position('earth', 0));
});

test('command envelope: optional client stamp is ignored on apply', () => {
  const s = new C.Scene(0);
  const r = s.apply({ seq: 1, wall: '2026-12-30T17:50:13Z', wall_ms: 1798653013000, client: 'curl', type: 'object.put', data: { id: 'mars', kind: 'planet', pos: { x: 1.5, y: 0, z: 0 } } }, 0);
  assert.equal(r.ok, true);
  assert.equal(s.objects.has('mars'), true);
});

test('[CV-UI-3,CV-UI-15,CV-OBJ-1] object add and delete: remove the last object and add it again', () => {
  const s = new C.Scene(Date.now());
  s.apply({ type: 'reset', data: { all: true } }, Date.now());
  ok(put(s, { id: 'm1', kind: 'planet', name: 'Starship 46', pos: { x: 1, y: 2 } }));
  assert.strictEqual(s.objects.get('m1').name, 'Starship 46');
  ok(s.apply({ type: 'object.delete', data: { id: 'm1' } }, Date.now()));
  assert.strictEqual(s.objects.size, 0);
  assert.strictEqual(s.apply({ type: 'object.delete', data: { id: 'm1' } }, Date.now()).ok, false);
  ok(put(s, { id: 'm1', kind: 'craft', pos: { x: 0, y: 0 } }));
  assert.strictEqual(s.objects.get('m1').kind, 'craft');
});
