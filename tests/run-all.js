// Copyright (c) 2026 Drew Gislason
// Combined runner behind tests/run-all.sh.
'use strict';
const path = require('path');
const { spawn } = require('child_process');
const L = require('./lib');

const total = { PASS: 0, FAIL: 0, SKIP: 0 };
let active = null;

function own(status, ids, message) {
  L.report(status, ids, message);
  total[status]++;
}

function run(args, core = false) {
  return new Promise((resolve) => {
    const c = spawn(process.execPath, args, {
      cwd: L.ROOT, env: process.env, stdio: ['ignore', 'pipe', 'inherit'],
    });
    active = c;
    let buffer = '';
    let failures = 0;
    let failureDetails = false;
    const details = [];

    function finishDetails() {
      if (failureDetails) {
        const useful = details.filter((s) =>
          /error:|message:|expected:|actual:|^\s{4,}\S/.test(s) &&
          !/location:|duration_ms:|type:|failureType:|stack:|^\s*---|\.\.\.$/.test(s));
        for (const s of useful.slice(0, 15)) console.log(s);
      }
      details.length = 0;
      failureDetails = false;
    }

    function line(s) {
      if (core) {
        const m = /^(ok|not ok) \d+ - (.*)$/.exec(s);
        if (m) {
          finishDetails();
          const status = / # (SKIP|TODO)\b/i.test(m[2]) ? 'SKIP' :
            m[1] === 'ok' ? 'PASS' : 'FAIL';
          s = status + ' ' + m[2];
          failureDetails = status === 'FAIL';
        } else {
          if (failureDetails && /^\s/.test(s)) details.push(s);
          else finishDetails();
          return;
        }
      }
      const m = /^(PASS|FAIL|SKIP) /.exec(s);
      if (m) {
        total[m[1]]++;
        if (m[1] === 'FAIL') failures++;
      }
      if (!/^passed: \d+/.test(s)) console.log(s);
    }

    c.stdout.setEncoding('utf8');
    c.stdout.on('data', (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        line(buffer.slice(0, i));
        buffer = buffer.slice(i + 1);
      }
    });
    c.on('error', (e) => console.error(e.message));
    c.on('close', (code) => {
      if (buffer) line(buffer);
      if (core) finishDetails();
      active = null;
      if (code !== 0 && failures === 0) {
        own('FAIL', 'CV-TST-3', 'test process exited with status ' + code + ': ' + args.join(' '));
      }
      resolve();
    });
  });
}

async function main() {
  const external = process.argv[2];
  let relay = null;
  let stopping = false;
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.removeAllListeners(sig);
    process.on(sig, async () => {
      if (stopping) return;
      stopping = true;
      if (active) active.kill('SIGTERM');
      await L.sleep(400);
      if (relay) await relay.stop();
      process.exit(1);
    });
  }

  try {
    console.log('== Viewer core ==');
    await run(['--test', '--test-reporter=tap', '--test-name-pattern=\\[CV-',
      path.join(__dirname, 'core.test.js')], true);

    let url = external;
    if (!url) {
      try {
        const bin = L.findRelay();
        if (bin) {
          process.env.CORTEX_RELAY_BIN = bin;
          relay = await L.startRelay(bin, false);
          url = relay.url;
        }
      } catch (e) {
        L.report('FAIL', 'CV-RLY-1,CV-RLY-10', 'build or start relay', e.message);
        total.FAIL++;
      }
    }

    console.log('== API: add and delete objects ==');
    if (url) {
      await run([path.join(__dirname, 'objects-conformance.js'), '--objects', url]);
    } else {
      own('SKIP', 'CV-API-3', 'API add/delete tests: no relay available');
    }

    console.log('== Relay loopback ==');
    if (external) {
      own('SKIP', 'CV-RLY-4,CV-RLY-5',
        'loopback tests: external relay URL given; run without a URL to test startup');
    } else {
      await run([path.join(__dirname, 'objects-conformance.js'), '--loopback']);
    }

    console.log('== Browser ==');
    await run([path.join(__dirname, 'browser-e2e.js'), ...(url ? [url] : [])]);
  } finally {
    if (relay) await relay.stop();
  }

  console.log('\nTOTAL: ' + total.PASS + ' passed, ' + total.FAIL + ' failed, ' +
    total.SKIP + ' skipped');
  process.exitCode = total.FAIL ||
    (process.env.CORTEX_REQUIRE_ALL === '1' && total.SKIP) ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
