// Copyright (c) 2026 Drew Gislason
// Shared helpers for the Cortex-View add/delete tests. HTTP requests use curl.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DEFAULT_URL = 'http://127.0.0.1:9171';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-view-tests-'));
const children = new Set();
const counts = { PASS: 0, FAIL: 0, SKIP: 0 };
let fileNo = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempFile = (name) => path.join(tmp, String(++fileNo) + '-' + name);

/** Record one result. Every result names the requirement or requirements it covers. */
function report(status, ids, name, detail) {
  counts[status]++;
  console.log(status + ' [' + ids + '] ' + name);
  if (detail) console.log('    ' + String(detail).replace(/\n/g, '\n    '));
}

class Skip extends Error {}
function skip(reason) { throw new Skip(reason); }

/** Run an independent check; a failure does not stop the remaining checks. */
async function check(ids, name, fn) {
  try {
    await fn();
    report('PASS', ids, name);
  } catch (e) {
    if (e instanceof Skip) report('SKIP', ids, name + ': ' + e.message);
    else report('FAIL', ids, name, e && e.stack ? e.message : e);
  }
}

function killChild(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch (_) {
    try { child.kill(signal); } catch (_) { /* already gone */ }
  }
}

/** Start a child in its own process group so cleanup also stops its descendants. */
function launch(cmd, args, options = {}) {
  const child = spawn(cmd, args, { detached: true, ...options });
  child.on('error', (e) => { child.launchError = e; });
  children.add(child);
  return child;
}

function alive(child) {
  return child && !child.launchError && child.exitCode === null && child.signalCode === null;
}

async function stop(child) {
  if (!child) return;
  if (alive(child)) {
    const exited = new Promise((r) => child.once('exit', r));
    killChild(child, 'SIGTERM');
    await Promise.race([exited, sleep(1500)]);
    if (alive(child)) {
      killChild(child, 'SIGKILL');
      await Promise.race([exited, sleep(1000)]);
    }
  }
  children.delete(child);
}

process.on('exit', () => {
  for (const c of children) killChild(c, 'SIGKILL');
  fs.rmSync(tmp, { recursive: true, force: true });
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
  process.on(sig, () => process.exit(1));
}

function strictParse(text) {
  return JSON.parse(text);
}

/** Send an HTTP request with curl and return status, headers and raw body. */
function request(base, method, route, body) {
  const out = tempFile('body');
  const hdr = tempFile('headers');
  const args = ['-q', '-sS', '--noproxy', '*', '--max-time', '10', '-X', method,
    '-o', out, '-D', hdr, '-w', '%{http_code}'];
  let input;
  if (body !== undefined) {
    input = Buffer.isBuffer(body) ? body :
      Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const inputFile = tempFile('input');
    fs.writeFileSync(inputFile, input);
    args.push('-H', 'Content-Type: application/json', '--data-binary', '@' + inputFile);
  }
  args.push(base.replace(/\/+$/, '') + route);
  const r = spawnSync('curl', args, { encoding: 'utf8' });
  const text = fs.existsSync(out) ? fs.readFileSync(out, 'utf8') : '';
  const headers = {};
  if (fs.existsSync(hdr)) {
    for (const line of fs.readFileSync(hdr, 'utf8').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) headers[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim();
    }
  }
  return { status: Number(r.stdout) || 0, text, headers, error: (r.stderr || '').trim() };
}

function parseEvents(text) {
  const blocks = text.replace(/\r\n/g, '\n').split('\n\n');
  blocks.pop(); // The last block may still be incomplete.
  const events = [];
  for (const block of blocks) {
    let event = 'message';
    let id = null;
    const data = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      let value = i < 0 ? '' : line.slice(i + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'id') id = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length) events.push({ event, id, raw: data.join('\n') });
  }
  for (const e of events) e.data = strictParse(e.raw);
  return events;
}

/** Wait until a synchronous condition returns a truthy value. */
async function until(fn, message, timeout = 5000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(50);
  }
  throw new Error('timed out: ' + message);
}

async function openStream(base) {
  const hdr = tempFile('sse-headers');
  const child = launch('curl', ['-q', '-sS', '-N', '--noproxy', '*', '--max-time', '60',
    '-D', hdr, base.replace(/\/+$/, '') + '/api/events'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let text = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => { text += d; });
  const stream = {
    events: () => parseEvents(text),
    headers: () => fs.existsSync(hdr) ? fs.readFileSync(hdr, 'utf8') : '',
    close: () => stop(child),
  };
  try {
    await until(() => stream.events().some((e) => e.event === 'snapshot'),
      'SSE snapshot from ' + base);
  } catch (e) {
    await stream.close();
    throw e;
  }
  return stream;
}

/** Return a built relay executable, or null when the relay has not arrived yet. */
function findRelay() {
  if (process.env.CORTEX_RELAY_BIN) {
    const p = path.resolve(process.env.CORTEX_RELAY_BIN);
    fs.accessSync(p, fs.constants.X_OK);
    return p;
  }
  const manifest = path.join(ROOT, 'relay', 'Cargo.toml');
  if (!fs.existsSync(manifest)) return null;
  console.error('Building relay/ with Cargo...');
  const r = spawnSync('cargo', ['build', '--manifest-path', manifest,
    '--message-format=json-render-diagnostics'], {
    cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (r.error || r.status !== 0) {
    throw new Error('relay build failed' + (r.error ? ': ' + r.error.message : ''));
  }
  const binaries = [];
  for (const line of r.stdout.split('\n')) {
    try {
      const m = JSON.parse(line);
      if (m.reason === 'compiler-artifact' && m.executable) {
        binaries.push({ name: m.target.name, file: m.executable });
      }
    } catch (_) { /* ignore non-JSON output */ }
  }
  const preferred = binaries.find((b) => ['cortex-view-relay', 'cortex-relay'].includes(b.name));
  if (preferred) return preferred.file;
  if (binaries.length === 1) return binaries[0].file;
  throw new Error('cannot choose relay binary; set CORTEX_RELAY_BIN');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function canListen(host, port) {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', (e) => resolve(e));
    s.listen({ host, port, ipv6Only: true }, () => s.close(() => resolve(null)));
  });
}

/** Start the relay. With no options it uses its own defaults. */
async function startRelay(bin, defaults = false) {
  const port = defaults ? 9171 : await freePort();
  const url = 'http://127.0.0.1:' + port;
  let args = [];
  if (!defaults) {
    const help = spawnSync(bin, ['--help'], { cwd: ROOT, encoding: 'utf8', timeout: 3000,
      stdio: ['ignore', 'pipe', 'pipe'] });
    const usage = (help.stdout || '') + (help.stderr || '');
    args = usage.includes('--port') && !usage.includes('--listen')
      ? ['--port', String(port), '--web', ROOT]
      : ['--listen', '127.0.0.1:' + port, '--web', ROOT];
  }
  const env = { ...process.env };
  delete env.CORTEX_LISTEN;
  const child = launch(bin, args, { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const collect = (d) => { log = (log + d.toString()).slice(-8000); };
  child.stdout.on('data', collect);
  child.stderr.on('data', collect);
  const relay = { child, url, port, log: () => log, stop: () => stop(child) };
  try {
    await until(() => {
      if (!alive(child)) throw new Error('relay exited during startup: ' +
        (child.launchError ? child.launchError.message : '') + '\n' + log);
      return canConnect(port);
    }, 'relay startup', 10000);
    await until(() => {
      if (!alive(child)) throw new Error('relay exited during startup:\n' + log);
      return request(url, 'GET', '/api/objects').status === 200;
    }, 'GET /api/objects during relay startup', 5000);
  } catch (e) {
    await relay.stop();
    throw new Error(e.message + (log && !e.message.includes(log) ? '\n' + log : ''));
  }
  return relay;
}

/** Check TCP readiness without launching curl repeatedly through proxies. */
function canConnect(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    s.setTimeout(300);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => { s.destroy(); resolve(false); });
    s.on('timeout', () => { s.destroy(); resolve(false); });
  });
}

function decodeLinuxAddress(hex) {
  const bytes = Buffer.from(hex, 'hex');
  // Linux prints each 32-bit word in host byte order.
  for (let i = 0; i < bytes.length; i += 4) {
    if (os.endianness() === 'LE') bytes.subarray(i, i + 4).reverse();
  }
  if (bytes.length === 4) return Array.from(bytes).join('.');
  const words = [];
  for (let i = 0; i < 16; i += 2) words.push(bytes.readUInt16BE(i).toString(16));
  return new URL('http://[' + words.join(':') + ']/').hostname.slice(1, -1);
}

/** List TCP listeners owned by a process and its process group; null if unavailable. */
function listeners(child) {
  const found = [];
  if (process.platform === 'linux' && fs.existsSync('/proc/self/fd')) {
    const inodes = new Set();
    for (const pid of fs.readdirSync('/proc').filter((x) => /^\d+$/.test(x))) {
      try {
        const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        if (Number(pid) !== child.pid && Number(fields[2]) !== child.pid) continue;
        for (const fd of fs.readdirSync('/proc/' + pid + '/fd')) {
          try {
            const link = fs.readlinkSync('/proc/' + pid + '/fd/' + fd);
            const m = /^socket:\[(\d+)\]$/.exec(link);
            if (m) inodes.add(m[1]);
          } catch (_) { /* descriptor closed */ }
        }
      } catch (_) { /* process exited or is inaccessible */ }
    }
    for (const table of ['/proc/net/tcp', '/proc/net/tcp6']) {
      if (!fs.existsSync(table)) continue;
      for (const line of fs.readFileSync(table, 'utf8').trim().split('\n').slice(1)) {
        const f = line.trim().split(/\s+/);
        if (f[3] !== '0A' || !inodes.has(f[9])) continue;
        const [addr, port] = f[1].split(':');
        found.push({ address: decodeLinuxAddress(addr), port: parseInt(port, 16) });
      }
    }
    return found;
  }
  const r = spawnSync('lsof', ['-nP', '-a', '-p', String(child.pid), '-iTCP',
    '-sTCP:LISTEN', '-Fn'], { encoding: 'utf8' });
  if (r.error) return null;
  for (const line of (r.stdout || '').split('\n')) {
    if (!line.startsWith('n')) continue;
    const m = /^n(.*):(\d+)$/.exec(line);
    if (m) found.push({ address: m[1].replace(/^\[|\]$/g, ''), port: Number(m[2]) });
  }
  return found;
}

function finish() {
  console.log('passed: ' + counts.PASS + '  failed: ' + counts.FAIL + '  skipped: ' + counts.SKIP);
  process.exitCode = counts.FAIL ? 1 : 0;
}

/** Allow a test file to create a unique, short prefix for its objects. */
function prefix(tag) {
  return tag + '-' + process.pid.toString(36) + '-' + Date.now().toString(36).slice(-5);
}

module.exports = {
  ROOT, DEFAULT_URL, counts, report, check, skip, sleep, until, request, strictParse,
  openStream, findRelay, startRelay, freePort, canListen, listeners, finish, prefix,
  launch, alive, stop, canConnect,
};
