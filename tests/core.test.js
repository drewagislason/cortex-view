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

test('motion commands: static, waypoint append, path replace, one motion per command', () => {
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

test('validation: typos, kinds, colors, new object needs kind and motion', () => {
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

test('links, flash effect, delete cascade', () => {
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
