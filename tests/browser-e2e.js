// Copyright (c) 2026 Drew Gislason
// Browser tests for live object additions and deletions in Chromium, Firefox and WebKit.
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { pathToFileURL } = require('url');
const L = require('./lib');

const browsers = (process.env.CORTEX_BROWSERS || 'chromium,firefox,webkit')
  .split(',').map((s) => s.trim()).filter(Boolean);

function loadPlaywright() {
  const candidates = [
    process.env.CORTEX_PLAYWRIGHT,
    'playwright',
    path.join(L.ROOT, 'tests', 'node_modules', 'playwright'),
    path.join(os.homedir(), '.local', 'cortex-view-playwright', 'node_modules', 'playwright'),
  ].filter(Boolean);
  for (const c of candidates) {
    try { return require(c); } catch (e) {
      if (e.code !== 'MODULE_NOT_FOUND') throw e;
    }
  }
  return null;
}

/** Serve only the static viewer files over loopback, separate from the relay. */
async function staticServer() {
  const types = {
    '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png',
  };
  const server = http.createServer((req, res) => {
    try {
      const pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname);
      const file = path.resolve(L.ROOT, '.' + (pathname === '/' ? '/index.html' : pathname));
      const allowed = file === path.join(L.ROOT, 'index.html') ||
        file.startsWith(path.join(L.ROOT, 'web') + path.sep);
      if (!allowed || !fs.statSync(file).isFile()) throw new Error('not found');
      res.writeHead(200, { 'Content-Type': types[path.extname(file)] || 'application/octet-stream' });
      fs.createReadStream(file).pipe(res);
    } catch (_) {
      res.writeHead(404);
      res.end('not found');
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: 'http://127.0.0.1:' + server.address().port + '/index.html',
    close: () => new Promise((resolve) => {
      server.close(resolve);
      if (server.closeAllConnections) server.closeAllConnections();
    }),
  };
}

/** Open a page and observe the labels actually drawn on the main canvas. */
async function openPage(browser, url, live) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', async (d) => {
    errors.push('unexpected dialog: ' + d.message());
    await d.dismiss();
  });
  let loaded = 0;
  page.on('load', () => { loaded++; });

  await page.addInitScript(() => {
    window.__drawnLabels = [];
    const proto = CanvasRenderingContext2D.prototype;
    const nativeFrame = window.requestAnimationFrame;
    let captured = null;
    let painted = false;

    window.requestAnimationFrame = function (callback) {
      return nativeFrame.call(window, (time) => {
        captured = [];
        painted = false;
        try {
          callback(time);
        } finally {
          if (painted) window.__drawnLabels = captured;
          captured = null;
        }
      });
    };
    for (const method of ['clearRect', 'fillRect', 'fillText']) {
      const original = proto[method];
      proto[method] = function (...args) {
        if (this.canvas && this.canvas.id === 'stage' && captured) {
          painted = true;
          if (method === 'fillText') captured.push(String(args[0]));
        }
        return original.apply(this, args);
      };
    }
  });

  async function navigate() {
    await page.goto(url, { waitUntil: 'load', timeout: 15000 });
    await page.waitForFunction((expectLive) => window.cortex &&
      (!expectLive || (window.cortex.mode === 'live' && window.cortex.seq() !== null)),
    live, { timeout: 10000 });
  }

  const view = {
    page, errors, navigate,
    loads: () => loaded,
    close: () => context.close(),
    async expect(id, label, present) {
      try {
        await page.waitForFunction(({ id, label, present }) => {
          const state = window.cortex.state();
          const inState = state.objects.some((o) => o.id === id);
          const dom = Array.from(document.querySelectorAll('[data-object-label]'))
            .some((el) => el.textContent === label && el.getClientRects().length > 0);
          const drawn = window.__drawnLabels.includes(label) || dom;
          return inState === present && drawn === present;
        }, { id, label, present }, { timeout: 10000 });
      } catch (e) {
        const detail = await page.evaluate(() => JSON.stringify({
          objects: window.cortex.state().objects.map((o) => o.id),
          labels: window.__drawnLabels,
          errors: window.cortex.errors,
          mode: window.cortex.mode,
        }));
        throw new Error('expected ' + id + ' (' + label + ') to be ' +
          (present ? 'visible' : 'removed') + '; browser: ' + detail + '; ' + e.message);
      }
    },
    assertClean() {
      assert.deepStrictEqual(errors, [], 'browser console errors');
      return page.evaluate(() => window.cortex.errors).then((e) => {
        assert.deepStrictEqual(e, [], 'viewer rejected commands');
      });
    },
  };
  try {
    await navigate();
    return view;
  } catch (e) {
    await context.close();
    throw new Error('could not open ' + url + ': ' + e.message +
      (errors.length ? '; browser errors: ' + errors.join(' | ') : ''));
  }
}

function call(relay, method, id, body) {
  const r = L.request(relay, method, '/api/objects/' + id, body);
  assert.strictEqual(r.status, 202, method + ' ' + id + ': HTTP ' + r.status + ' ' + (r.text || r.error));
  return JSON.parse(r.text);
}

async function main() {
  let relay = process.argv[2];
  let own = null;
  let server = null;
  try {
    if (!fs.existsSync(path.join(L.ROOT, 'index.html'))) {
      for (const b of browsers) L.report('SKIP', 'CV-UI-3', b + ': index.html has not been added yet');
      return;
    }
    const pw = loadPlaywright();
    if (!pw) {
      for (const b of browsers) {
        L.report('SKIP', 'CV-UI-30', b + ': Playwright is not installed; see tests/README.md');
      }
      return;
    }
    if (!relay) {
      const bin = L.findRelay();
      if (bin) {
        own = await L.startRelay(bin, false);
        relay = own.url;
      }
    }
    if (relay) relay = relay.replace(/\/+$/, '');
    server = await staticServer();

    for (const name of browsers) {
      let browser;
      const views = [];
      const ids = [];
      const p = L.prefix('ui');
      const a = p + '-a';
      const b = p + '-b';
      ids.push(a, b);
      const labelA = 'Live Alpha ' + name;
      const labelB = 'Live Beta ' + name;
      const liveUrl = (pageUrl) => pageUrl + '?server=' + encodeURIComponent(relay);

      async function open(url, live = true) {
        const v = await openPage(browser, url, live);
        views.push(v);
        return v;
      }

      try {
        browser = await pw[name].launch({ headless: true });
      } catch (e) {
        // A missing browser is a failure: a successful run must cover every requested engine.
        L.report('FAIL', 'CV-UI-30', name + ': could not launch browser', e.message);
        continue;
      }

      try {
        await L.check('CV-UI-3,CV-UI-30,CV-API-6',
          name + ' browser-relay: page served by the relay shows live add and delete', async () => {
            if (!relay) L.skip('relay/ has not been added and no URL was given');
            const v = await open(relay + '/index.html');
            const loads = v.loads();
            ids.push(a);
            const added = call(relay, 'PUT', a, {
              kind: 'planet', name: labelA, pos: { x: 0, y: 0 }, radius_hint: 8,
            });
            await v.expect(a, labelA, true);
            call(relay, 'PUT', b, {
              kind: 'relay', name: labelB, pos: { x: 2, y: 0 }, radius_hint: 8,
            });
            await v.expect(b, labelB, true);

            const bad = L.request(relay, 'PUT', '/api/objects/' + a + '-invalid',
              { kind: 'planet' });
            assert.strictEqual(bad.status, 400);
            const missing = L.request(relay, 'DELETE', '/api/objects/' + a + '-missing');
            assert.strictEqual(missing.status, 404);

            const deleted = call(relay, 'DELETE', a);
            assert.strictEqual(deleted.seq, added.seq + 2);
            await v.expect(a, labelA, false);
            await v.expect(b, labelB, true);
            await v.page.waitForFunction((seq) => window.cortex.seq() === seq, deleted.seq,
              { timeout: 10000 });
            assert.strictEqual(v.loads(), loads, 'the page reloaded to show changes');
            await v.assertClean();

            const late = await open(relay + '/index.html');
            await late.expect(b, labelB, true);
            await late.expect(a, labelA, false);
            await late.assertClean();
            await late.close();

            call(relay, 'DELETE', b);
            await v.expect(b, labelB, false);
            await v.assertClean();
          });

        for (const [mode, pageUrl] of [
          ['static', server.url],
          ['file', pathToFileURL(path.join(L.ROOT, 'index.html')).href],
        ]) {
          await L.check('CV-UI-3,CV-UI-15,CV-UI-30,CV-API-12',
            name + ' browser-' + mode + ': index.html shows live add and delete', async () => {
              if (!relay) L.skip('relay/ has not been added and no URL was given');
              const v = await open(liveUrl(pageUrl));
              const loads = v.loads();
              // Treat untrusted-looking names as plain text.
              const textName = '<b>Object</b> ' + mode;
              try {
                call(relay, 'PUT', a, { kind: 'craft', name: textName, pos: { x: 0, y: 0 } });
                await v.expect(a, textName, true);
                assert.strictEqual(await v.page.locator('b').filter({ hasText: 'Object' }).count(), 0);
                call(relay, 'DELETE', a);
                await v.expect(a, textName, false);

                call(relay, 'PUT', a, { kind: 'craft', name: textName, pos: { x: 0, y: 0 } });
                await v.expect(a, textName, true);
                call(relay, 'DELETE', a);
                await v.expect(a, textName, false);
                assert.strictEqual(v.loads(), loads, 'the page reloaded to show changes');
                await v.assertClean();
              } finally {
                await v.close();
              }
            });
        }

      } finally {
        for (const v of views) {
          try { await v.close(); } catch (_) { /* already closed */ }
        }
        await browser.close();
        if (relay) {
          const r = L.request(relay, 'GET', '/api/objects');
          if (r.status === 200) {
            for (const o of JSON.parse(r.text).objects) {
              if (ids.includes(o.id)) {
                const d = L.request(relay, 'DELETE', '/api/objects/' + o.id);
                if (d.status !== 202) L.report('FAIL', 'CV-API-6', 'browser cleanup of ' + o.id, d.text);
              }
            }
          }
        }
      }
    }
  } finally {
    if (server) await server.close();
    if (own) await own.stop();
  }
}

main().then(() => L.finish()).catch((e) => {
  L.report('FAIL', 'CV-TST-3', 'browser test runner', e.stack || e.message);
  L.finish();
});
