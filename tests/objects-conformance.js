// Copyright (c) 2026 Drew Gislason
// First milestone: add and delete objects, errors, live events and loopback binding.
// Run through tests/relay-conformance.sh --objects [URL] or --loopback.
'use strict';
const assert = require('assert');
const os = require('os');
const L = require('./lib');

const prefix = L.prefix('m1');
const created = new Set();
const planet = (name, x = 1) => ({ kind: 'planet', name: name || 'Test planet', pos: { x, y: 0 } });

function expectStatus(r, status) {
  assert.strictEqual(r.status, status,
    'expected HTTP ' + status + ', got ' + r.status + ': ' + (r.text || r.error));
  return L.strictParse(r.text);
}

function expectError(r, status, code) {
  const body = expectStatus(r, status);
  assert(body && body.error && typeof body.error === 'object', 'missing error object: ' + r.text);
  assert.strictEqual(typeof body.error.code, 'string');
  assert(body.error.code.length > 0, r.text);
  assert.strictEqual(typeof body.error.message, 'string');
  assert(body.error.message.length > 0, r.text);
  if (code) assert.strictEqual(body.error.code, code, r.text);
}

async function objects(base) {
  const req = (method, route, body) => L.request(base, method, route, body);
  const route = (id) => '/api/objects/' + id;
  const add = (id, body) => {
    created.add(id);
    return req('PUT', route(id), body === undefined ? planet() : body);
  };
  const del = (id) => req('DELETE', route(id));
  const list = () => expectStatus(req('GET', '/api/objects'), 200);
  const get = (id) => expectStatus(req('GET', route(id)), 200).object;
  const id = (suffix) => prefix + '-' + suffix;

  function accepted(r, type, objectId) {
    const b = expectStatus(r, 202);
    assert.strictEqual(b.ok, true);
    assert.strictEqual(b.type, type);
    assert.strictEqual(b.id, objectId);
    assert(Number.isInteger(b.seq) && b.seq > 0, r.text);
    assert.strictEqual(r.headers.etag, '"' + b.seq + '"');
    return b.seq;
  }

  const probe = req('GET', '/api/objects');
  if (probe.status !== 200) {
    L.report('FAIL', 'CV-API-3', 'relay is not usable at ' + base,
      'HTTP ' + probe.status + ' ' + (probe.text || probe.error));
    return;
  }

  try {
    await L.check('CV-API-2,CV-API-3,CV-API-6,CV-UI-3,CV-OBJ-1,CV-OBJ-7',
      'api-add: curl adds an object and both reads return it', () => {
        const a = id('a');
        const before = list().seq;
        const seq = accepted(add(a, planet('Starship 46 — 火星', 1.5)), 'object.put', a);
        assert.strictEqual(seq, before + 1);
        const o = get(a);
        assert.strictEqual(o.id, a);
        assert.strictEqual(o.kind, 'planet');
        assert.strictEqual(o.name, 'Starship 46 — 火星');
        assert.deepStrictEqual(o.pos, { x: 1.5, y: 0, z: 0 });
        assert(list().objects.some((x) => x.id === a));
        const r = req('GET', route(a));
        assert(/^application\/json\b/i.test(r.headers['content-type'] || ''),
          'response Content-Type: ' + r.headers['content-type']);
      });

    await L.check('CV-API-19,CV-OBJ-1', 'api-curl-default: plain JSON with curl default Content-Type', () => {
      const a = id('plain');
      created.add(a);
      const { spawnSync } = require('child_process');
      const r = spawnSync('curl', ['-q', '-sS', '--noproxy', '*', '--max-time', '10',
        '-X', 'PUT', base + route(a), '--data-binary', JSON.stringify({ kind: 'craft', pos: { x: 0, y: 0 } }),
        '-w', '\n%{http_code}'], { encoding: 'utf8' });
      const i = (r.stdout || '').lastIndexOf('\n');
      assert.strictEqual((r.stdout || '').slice(i + 1), '202', r.stdout + r.stderr);
      assert.strictEqual(get(a).name, a);
      assert.strictEqual(JSON.parse(r.stdout.slice(0, i)).ok, true);
    });

    await L.check('CV-OBJ-1,CV-API-6', 'api-id-boundaries: 64-character and case-distinct identifiers', () => {
      const max = (prefix + '-').padEnd(64, 'x');
      const lower = id('case_a.b');
      const upper = lower.toUpperCase();
      for (const x of [max, lower, upper]) accepted(add(x), 'object.put', x);
      for (const x of [max, lower, upper]) assert.strictEqual(get(x).id, x);
      accepted(del(upper), 'object.delete', upper);
      assert.strictEqual(get(lower).id, lower);
    });

    await L.check('CV-API-2,CV-API-3,CV-API-6,CV-UI-3,CV-UI-15',
      'api-delete: curl deletes only the requested object, which can be added again', () => {
        const a = id('del');
        const keep = id('keep');
        accepted(add(a), 'object.put', a);
        accepted(add(keep), 'object.put', keep);
        const before = list().seq;
        const seq = accepted(del(a), 'object.delete', a);
        assert.strictEqual(seq, before + 1);
        expectError(req('GET', route(a)), 404, 'not_found');
        assert(!list().objects.some((x) => x.id === a));
        assert.strictEqual(get(keep).id, keep);
        accepted(del(keep), 'object.delete', keep);
        accepted(add(a, planet('Added again')), 'object.put', a);
        assert.strictEqual(get(a).name, 'Added again');
      });

    const anchor = id('anchor');
    accepted(add(anchor, planet('Untouched')), 'object.put', anchor);

    async function rejected(ids, name, method, target, body, status, code) {
      await L.check(ids, name, () => {
        const before = list();
        const r = req(method, target, body);
        expectError(r, status, code);
        const after = list();
        assert.strictEqual(after.seq, before.seq, 'rejected request changed seq');
        assert.deepStrictEqual(after.objects, before.objects, 'rejected request changed objects');
      });
    }

    const bad = id('bad');
    created.add(bad);
    const errIds = 'CV-API-26,CV-TST-2';
    const cases = [
      ['empty body', '', 'invalid_body'],
      ['malformed JSON', '{"kind":', 'invalid_body'],
      ['array body', '[1,2]', 'invalid_body'],
      ['null body', 'null', 'invalid_body'],
      ['invalid UTF-8', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), 'invalid_body'],
      ['NaN', '{"kind":"planet","pos":{"x":NaN,"y":0}}', 'invalid_body'],
      ['missing kind', { pos: { x: 0, y: 0 } }, 'invalid_field'],
      ['missing motion', { kind: 'planet' }, 'invalid_field'],
      ['unknown kind', { kind: 'blob', pos: { x: 0, y: 0 } }, 'invalid_field'],
      ['multiple motions', { kind: 'planet', pos: { x: 0, y: 0 }, orbit: { a: 1 } }, 'invalid_field'],
      ['unknown field', { kind: 'planet', pos: { x: 0, y: 0 }, psos: 1 }, 'invalid_field'],
      ['missing y coordinate', { kind: 'planet', pos: { x: 0 } }, 'invalid_field'],
      ['position out of range', { kind: 'planet', pos: { x: 100001, y: 0 } }, 'invalid_field'],
      ['name over 128 characters', planet('n'.repeat(129)), 'invalid_field'],
      ['mismatched body id', { id: 'other', kind: 'planet', pos: { x: 0, y: 0 } }, 'invalid_field'],
    ];
    for (const [name, body, code] of cases) {
      await rejected(errIds, 'api-add-error: ' + name, 'PUT', route(bad), body, 400, code);
    }
    await rejected(errIds, 'api-add-error: identifier with a space',
      'PUT', route('bad%20id'), planet(), 400, 'invalid_id');
    const long = (prefix + '-').padEnd(65, 'y');
    created.add(long);
    await rejected(errIds, 'api-add-error: identifier over 64 characters',
      'PUT', route(long), planet(), 400, 'invalid_id');
    await rejected('CV-API-26', 'api-delete-error: unknown object',
      'DELETE', route(id('missing')), undefined, 404, 'not_found');
    await rejected('CV-API-26', 'api-delete-error: invalid identifier',
      'DELETE', route('bad%20id'), undefined, 400, 'invalid_id');

    await L.check('CV-API-26,CV-OBJ-1',
      'api-add-existing: adding an existing identifier does not create a duplicate', () => {
        const a = id('existing');
        accepted(add(a, planet('Original')), 'object.put', a);
        const before = list().seq;
        const r = add(a, planet('Original'));
        if (r.status === 409) {
          // The first milestone may reject an existing object because modification comes later.
          expectError(r, 409, 'already_exists');
          assert.strictEqual(list().seq, before);
        } else {
          accepted(r, 'object.put', a); // The full API defines PUT as create or update.
        }
        assert.strictEqual(list().objects.filter((o) => o.id === a).length, 1);
        assert.strictEqual(get(a).name, 'Original');
      });

    await L.check('CV-API-26', 'api-delete-error: deleting the same object twice', () => {
      const a = id('twice');
      accepted(add(a), 'object.put', a);
      accepted(del(a), 'object.delete', a);
      const before = list().seq;
      expectError(del(a), 404, 'not_found');
      assert.strictEqual(list().seq, before);
    });

    await L.check('CV-API-1,CV-API-12,CV-API-19,CV-UI-3,CV-UI-15',
      'api-live: SSE snapshot and ordered add/delete events; rejected writes send nothing', async () => {
        const s = await L.openStream(base);
        const s2 = await (async () => {
          try { return await L.openStream(base); }
          catch (e) { await s.close(); throw e; }
        })();
        try {
          assert(/content-type:\s*text\/event-stream/i.test(s.headers()), s.headers());
          const initial = s.events();
          assert.strictEqual(initial[0].event, 'hello');
          assert.strictEqual(initial[1].event, 'snapshot');
          const snapshot = initial[1].data;
          assert(snapshot.state.objects.some((o) => o.id === anchor));

          const a = id('live');
          const added = accepted(add(a), 'object.put', a);
          expectError(add(bad, { kind: 'planet' }), 400);
          expectError(del(id('missing')), 404);
          const deleted = accepted(del(a), 'object.delete', a);

          for (const stream of [s, s2]) {
            await L.until(() => stream.events().some((e) =>
              e.event === 'event' && e.data.seq === deleted), 'SSE delete event');
            const live = stream.events().filter((e) => e.event === 'event');
            assert.deepStrictEqual(live.map((e) => e.data.seq), [added, deleted]);
            assert.strictEqual(added, snapshot.seq + 1);
            assert.strictEqual(deleted, added + 1);
            assert.deepStrictEqual(live.map((e) => e.id), [String(added), String(deleted)]);
            assert.strictEqual(live[0].data.type, 'object.put');
            assert.strictEqual(live[0].data.data.id, a);
            assert.strictEqual(live[1].data.type, 'object.delete');
            assert.deepStrictEqual(live[1].data.data, { id: a });
            for (const e of live) {
              assert.strictEqual(typeof e.data.wall, 'string');
              assert.strictEqual(typeof e.data.wall_ms, 'number');
            }
          }

          const late = await L.openStream(base);
          try {
            const snap = late.events().find((e) => e.event === 'snapshot').data;
            assert.strictEqual(snap.seq, deleted);
            assert(!snap.state.objects.some((o) => o.id === a));
            assert(snap.state.objects.some((o) => o.id === anchor));
          } finally {
            await late.close();
          }
        } finally {
          await s.close();
          await s2.close();
        }
      });
  } finally {
    // Remove only objects belonging to this run; leave the rest of the scene alone.
    const r = req('GET', '/api/objects');
    if (r.status === 200) {
      for (const o of L.strictParse(r.text).objects || []) {
        if (created.has(o.id)) {
          const d = del(o.id);
          if (d.status !== 202) L.report('FAIL', 'CV-API-6', 'cleanup of ' + o.id, d.text || d.error);
        }
      }
    }
  }
}

function tcpConnect(host, port) {
  const net = require('net');
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    const done = (value) => { s.destroy(); resolve(value); };
    s.setTimeout(700);
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
    s.on('timeout', () => done(false));
  });
}

async function loopback() {
  const bin = L.findRelay();
  if (!bin) {
    L.report('SKIP', 'CV-RLY-4,CV-RLY-5', 'loopback tests: relay/ has not been added yet');
    return;
  }

  const v4 = await L.canListen('127.0.0.1', 9171);
  const v6 = await L.canListen('::1', 9171);
  const ipv6 = !(v6 && ['EADDRNOTAVAIL', 'EAFNOSUPPORT', 'EPROTONOSUPPORT'].includes(v6.code));
  if ((v4 && v4.code) || (ipv6 && v6)) {
    L.report('SKIP', 'CV-RLY-4,CV-RLY-5',
      'default loopback tests: port 9171 is busy or unavailable; existing process left running');
  } else {
    let relay;
    try {
      await L.check('CV-RLY-1,CV-RLY-4,CV-API-12',
        'loopback-default: no arguments starts the relay and creates an empty scene', async () => {
          relay = await L.startRelay(bin, true);
          const b = expectStatus(L.request(relay.url, 'GET', '/api/objects'), 200);
          assert.deepStrictEqual(b.objects, []);
          assert.strictEqual(b.seq, 0);
        });
      if (relay) {
        for (const [name, host] of [['IPv4', '127.0.0.1'], ['IPv6', '[::1]']]) {
          await L.check('CV-RLY-4,CV-RLY-5,CV-API-5,CV-API-12',
            'loopback-default-' + name + ': unauthenticated HTTP adds and deletes an object', () => {
              if (name === 'IPv6' && !ipv6) L.skip('this computer has no IPv6 loopback');
              const base = 'http://' + host + ':9171';
              const a = prefix + '-' + name;
              expectStatus(L.request(base, 'PUT', '/api/objects/' + a, planet()), 202);
              expectStatus(L.request(base, 'DELETE', '/api/objects/' + a), 202);
            });
        }
        await L.check('CV-RLY-4,CV-RLY-5',
          'loopback-isolation: default relay listens only on loopback addresses', async () => {
            const list = L.listeners(relay.child);
            const external = Object.values(os.networkInterfaces()).flat()
              .filter((a) => a && !a.internal);
            if (list) {
              assert(list.length > 0, 'no listening sockets found for relay');
              for (const l of list) {
                assert(['127.0.0.1', '::1'].includes(l.address) && l.port === 9171,
                  'unexpected listener ' + l.address + ':' + l.port);
              }
            }
            for (const a of external) {
              const host = a.address.split('%')[0];
              if (a.family === 'IPv6' && a.address.startsWith('fe80')) continue;
              assert.strictEqual(await tcpConnect(host, 9171), false,
                'relay is reachable on non-loopback address ' + host);
            }
            if (!list && external.length === 0) L.skip('cannot inspect sockets or external interfaces');
          });
      }
    } finally {
      if (relay) await relay.stop();
    }
  }

  await L.check('CV-RLY-5,CV-RLY-10',
    'loopback-custom: command-line option selects another local port', async () => {
      const relay = await L.startRelay(bin, false);
      try {
        const a = prefix + '-custom';
        expectStatus(L.request(relay.url, 'PUT', '/api/objects/' + a, planet()), 202);
        expectStatus(L.request(relay.url, 'DELETE', '/api/objects/' + a), 202);
        const list = L.listeners(relay.child);
        if (list) {
          assert(list.length > 0, 'no listening sockets found');
          for (const l of list) {
            assert(['127.0.0.1', '::1'].includes(l.address) && l.port === relay.port,
              'unexpected listener ' + l.address + ':' + l.port);
          }
        }
      } finally {
        await relay.stop();
      }
    });
}

async function main() {
  const mode = process.argv[2];
  if (mode === '--objects') {
    const given = process.argv.slice(3).find((a) => !a.startsWith('--'));
    await objects((given || L.DEFAULT_URL).replace(/\/+$/, ''));
  } else if (mode === '--loopback') {
    await loopback();
  } else {
    throw new Error('unknown mode: ' + mode);
  }
  L.finish();
}

main().catch((e) => {
  L.report('FAIL', 'CV-TST-3', 'test runner', e.stack || e.message);
  L.finish();
});
