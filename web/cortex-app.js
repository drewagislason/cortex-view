/*
 * Copyright (c) 2026 Drew Gislason
 *
 * cortex-app.js - wires everything together:
 *   - data sources: live relay (?server= / ?relay_port= / same origin, SSE), ?poll=URL,
 *     replay files (?replay=URL, file picker, drag & drop)
 *   - the on-screen controls (time, view, layers, legend, replay bar)
 *   - window.cortex, the JavaScript API (same command format as the HTTP API)
 *
 * All the real logic is in cortex-core.js (scene) and cortex-view.js (drawing).
 */
(function (root) {
  'use strict';
  const C = root.CortexCore, V = root.CortexView;
  const $ = (id) => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const narrow = () => window.innerWidth <= 720;

  const RATE_PRESETS = [
    [0.01, '0.01\u00d7 (slow)'], [0.1, '0.1\u00d7 (slow)'], [1, '1\u00d7 real time'], [10, '10\u00d7'], [60, '1 min/s'], [600, '10 min/s'],
    [3600, '1 h/s'], [21600, '6 h/s'], [86400, '1 d/s'], [864000, '10 d/s'], [2592000, '30 d/s'], [31557600, '1 yr/s'],
  ];
  const REPLAY_TAIL_MS = 20000; // replay keeps running this long after the last event
  const DEFAULT_RELAY = 'http://localhost:9171';
  const RETRY_DELAY_MS = 2500;

  const App = {
    scene: null,
    defaultScene: true,      // true while the page shows its built-in starting scene (no API input yet)
    mode: 'idle',            // idle | live | poll | replay
    modeInfo: '',            // text for the status line
    connState: '',           // live: connecting | open | retry
    offset: 0,               // live: server wall clock minus ours (ms)
    serverBase: '',          // live: '' (same origin) or http://host:port
    replay: null,
    flashes: [],
    errors: [],
    lastSeq: null, staleCount: 0, gapCount: 0,
    localView: false, localUi: false, viewTouched: false,
    listeners: {},
    localClock: false,
    userRate: false,   // replay: the user chose a time scale; rewinding keeps it (re-opening the replay or local sync uses the file's)
    view: null,
    selected: null,
    autoFitDue: 0, lastObjCount: -1,
    _es: null, _retryTimer: null, _liveAuto: false, _liveOpened: false, _poll: null, _pollState: null, eventCount: 0,

    // ----- time
    now() { return this.mode === 'replay' && this.replay ? this.replay.V : Date.now() + (this.mode === 'live' ? this.offset : 0); },
    simT() { return this.scene.clockNow(this.now()); },
    resolveUrl(u) { return (this.serverBase && u[0] === '/' && u[1] !== '/') ? this.serverBase + u : u; },
    hasReplayBar() { return this.mode === 'replay' && this.scene.ui.replay; },

    // ----- events
    on(name, fn) { (this.listeners[name] = this.listeners[name] || []).push(fn); },
    off(name, fn) { this.listeners[name] = (this.listeners[name] || []).filter((f) => f !== fn); },
    emit(name, arg) { (this.listeners[name] || []).forEach((f) => { try { f(arg); } catch (e) { console.error(e); } }); },

    /** Apply one command. source: 'api' | 'local' | 'stream' | 'replay'. */
    apply(cmd, wallMs, source) {
      if (wallMs === undefined || wallMs === null) wallMs = this.now();
      // ?view=local / ?ui=local: shared view/ui commands are ignored in this browser
      if (cmd && source !== 'local' && ((cmd.type === 'view.set' && this.localView) || (cmd.type === 'ui.set' && this.localUi))) return { ok: true, ignored: true };
      // replay: once the user has chosen a time scale, later clock commands in the file move/pause the clock but keep that rate
      const keepRate = this.mode === 'replay' && this.userRate && source === 'replay' && cmd && cmd.type === 'clock.set'
        && cmd.data && typeof cmd.data === 'object' && cmd.data.rate !== undefined ? this.scene.clock.rate : null;
      const r = (cmd && (cmd.type === 'scene.replace' || cmd.type === 'snapshot'))
        ? this.applySnapshotCmd(cmd, wallMs, source) : this.scene.apply(cmd, wallMs);
      if (r.ok && keepRate !== null) this.scene.clock.rate = keepRate;
      if (!r.ok) {
        const e = { error: r.error, command: cmd, at: new Date().toISOString() };
        this.errors.push(e); if (this.errors.length > 200) this.errors.shift();
        if (source !== 'replay') { console.warn('[cortex] rejected command:', r.error.message, cmd); this.toast(describeError(cmd, r.error)); }
        this.emit('error', e);
        return r;
      }
      const type = cmd.type || '';
      if (source === 'local') {
        if (type.indexOf('clock.') === 0) this.localClock = true;
        if (type === 'clock.set' && cmd.data && typeof cmd.data === 'object' && cmd.data.rate !== undefined) this.userRate = true;
      }
      else if (type.indexOf('clock.') === 0 || type === 'reset') this.localClock = false;
      if (r.effect) {
        const fresh = Math.abs(this.now() - wallMs) < 1500;
        if (r.effect.type === 'flash' && fresh) this.flashes.push(Object.assign({ start: performance.now() }, r.effect));
        if (r.effect.type === 'fit' && this.view) { this.view.fit(r.effect.ids); }
        this.emit('effect', r.effect);
      }
      if (type.indexOf('ui.') === 0 || type === 'reset') this.applyUi();
      if (type.indexOf('view.') === 0 || type === 'object.put' || type === 'object.delete') this.syncControls();
      if (this.view) this.view.invalidate();
      return r;
    },

    /** A scene.replace delta on the live stream: check seq order, then load the snapshot it carries. */
    liveEventSnapshotCmd(ev) {
      const q = typeof ev.seq === 'number' ? ev.seq : null;
      if (q !== null && this.lastSeq !== null) {
        if (q <= this.lastSeq) { this.staleCount++; return; }
        if (q > this.lastSeq + 1) { this.gapCount++; this.connectLive(this.serverBase, false); return; }
      }
      this.eventCount++;
      const r = this.applySnapshotCmd(ev, isFinite(ev.wall_ms) ? ev.wall_ms : this.now(), 'stream');
      if (!r.ok) { this.errors.push({ error: r.error, command: ev, at: new Date().toISOString() }); this.toast('Rejected scene.replace: ' + r.error.message); return; }
      if (q !== null) this.lastSeq = q;
    },

    /** scene.replace (PUT /api/state): swap the whole scene for the snapshot in data.state. */
    applySnapshotCmd(cmd, wallMs, source) {
      const d = cmd.data && typeof cmd.data === 'object' ? cmd.data : cmd;
      const st = d.state && typeof d.state === 'object' ? d.state : d;
      const old = this.scene, s = new C.Scene(wallMs);
      const r = s.loadSnapshot(st, wallMs);
      if (!r.ok) return r;
      if (this.localView) { s.view = old.view; s.viewExplicit = old.viewExplicit; } // ?view=local
      if (this.localUi) s.ui = old.ui;                                             // ?ui=local
      this.scene = s; this.defaultScene = false; this.flashes = []; this.selected = null;
      if (this.view) { this.view.selected = null; this.view.invalidate(); }
      this.applyUi(); this.syncControls();
      if (s.view.zoom === null || s.view.zoom === undefined) this.autoFitDue = performance.now() + 100;
      this.lastObjCount = -1;
      return { ok: true, replaced: true, old };
    },

    /**
     * Live stream event with seq ordering. Returns true if applied.
     * seq <= last applied: duplicate or stale, ignored. seq > last + 1: something was missed,
     * so reconnect and get a fresh snapshot.
     */
    liveEvent(ev) {
      const q = ev && typeof ev.seq === 'number' ? ev.seq : null;
      if (q !== null && this.lastSeq !== null) {
        if (q <= this.lastSeq) { this.staleCount++; return false; }
        if (q > this.lastSeq + 1) { this.gapCount++; this.connectLive(this.serverBase, false); return false; }
      }
      if (q !== null) this.lastSeq = q;
      this.applyEnvelope(ev, 'stream');
      return true;
    },

    /** Live stream snapshot: the whole scene as of seq. Older snapshots than what we have are ignored. */
    liveSnapshot(snap) {
      const q = snap && typeof snap.seq === 'number' ? snap.seq : null;
      if (q !== null && this.lastSeq !== null && q < this.lastSeq) { this.staleCount++; return false; }
      const st = snap && snap.state ? snap.state : (snap && snap.data && snap.data.state ? snap.data.state : snap);
      let wall = snap && (snap.wall_ms !== undefined ? snap.wall_ms : (snap.wall ? Date.parse(snap.wall) : undefined));
      if (!isFinite(wall)) wall = this.now();
      const keepView = this.localView;
      const savedView = keepView ? Object.assign({}, this.scene.view) : null;
      const savedExplicit = this.scene.viewExplicit;
      const s = new C.Scene(wall);
      const r = s.loadSnapshot(st, wall);
      if (!r.ok) { this.errors.push({ error: r.error, command: snap, at: new Date().toISOString() }); this.toast('Bad snapshot from relay: ' + r.error.message); return false; }
      if (savedView) { s.view = savedView; s.viewExplicit = savedExplicit; }
      if (this.localUi) s.ui = this.scene.ui;
      this.scene = s; this.defaultScene = false; this.flashes = []; this.selected = null; this.lastObjCount = -1;
      if (this.view) { this.view.selected = null; this.view.invalidate(); }
      if (q !== null) this.lastSeq = q;
      this.eventCount++;
      this.applyUi(); this.syncControls();
      this.emit('snapshot', q);
      return true;
    },

    /** Apply a stamped envelope {seq, wall_ms, type, data} from a stream/file. */
    applyEnvelope(ev, source) {
      let wall = ev && (ev.wall_ms !== undefined ? ev.wall_ms : (ev.wall ? Date.parse(ev.wall) : undefined));
      if (!isFinite(wall)) wall = undefined;
      this.eventCount++;
      return this.apply(ev, wall, source);
    },

    // ----- scene lifecycle
    freshScene(keepView) {
      const old = this.scene, s = new C.Scene(this.now());
      if (keepView) { s.view = old.view; s.ui = old.ui; s.viewExplicit = old.viewExplicit; }
      this.scene = s; this.defaultScene = false; this.flashes = []; this.localClock = false; this.eventCount = 0;
      this.lastObjCount = -1; this.selected = null;
      if (this.view) { this.view.selected = null; this.view.invalidate(); }
      this.applyUi(); this.syncControls();
      return s;
    },

    stopSources() {
      if (this._es) { this._es.close(); this._es = null; }
      if (this._retryTimer) { clearTimeout(this._retryTimer); this._retryTimer = null; }
      if (this._poll) { clearTimeout(this._poll); this._poll = null; }
      this._pollState = null;
      this.replay = null;
      this.connState = '';
      this._liveAuto = false;
      this._liveOpened = false;
    },

    // ----- live relay (SSE)
    connectLive(base, auto, opts) {
      const keepScene = !!(opts && opts.keepScene);
      const wasOpened = !!(opts && opts.wasOpened);
      this.stopSources();
      this.mode = 'live'; this.serverBase = (base || '').replace(/\/+$/, ''); this.offset = 0;
      this._liveAuto = !!auto; this._liveOpened = wasOpened;
      this.connState = (auto && !wasOpened) ? 'waiting' : (wasOpened ? 'retry' : 'connecting');
      this.modeInfo = this.serverBase || location.host;
      // keep the built-in default scene until the relay actually answers (static host or unstarted local relay)
      if (!this.defaultScene && !keepScene) this.freshScene(false);
      const scheduleRetry = () => {
        if (this._retryTimer) return;
        this._retryTimer = setTimeout(() => {
          this._retryTimer = null;
          this.connectLive(this.serverBase, this._liveAuto, { keepScene: true, wasOpened: this._liveOpened });
        }, RETRY_DELAY_MS);
      };
      let es;
      try { es = new EventSource(this.serverBase ? this.serverBase + '/api/events' : 'api/events'); }
      catch (e) {
        if (this._liveAuto && !this._liveOpened) {
          this.connState = 'waiting';
          if (this.serverBase) scheduleRetry();
          else { this.mode = 'idle'; this.modeInfo = ''; }
        } else {
          this.toast('Cannot connect: ' + e.message); this.mode = 'idle';
        }
        return;
      }
      this._es = es;
      this.lastSeq = null; this.legacyBacklog = false;
      es.addEventListener('hello', (e) => {
        if (this._es !== es) return;
        this._liveOpened = true; this.connState = 'open';
        let h = {}; try { h = JSON.parse(e.data); } catch (x) { /* ignore */ }
        if (isFinite(h.server_wall_ms)) this.offset = h.server_wall_ms - Date.now();
        this.lastSeq = null;
        // v0.1 relays follow hello with the whole backlog; v0.2 relays follow it with one snapshot.
        this.legacyBacklog = h.backlog !== undefined && !(typeof h.api_version === 'string' && parseFloat(h.api_version) >= 0.2);
        if (this.legacyBacklog || this.defaultScene) this.freshScene(true); // relay data replaces the default scene
        this.emit('mode', this.mode);
        updateText();
      });
      es.addEventListener('snapshot', (e) => {
        if (this._es !== es) return;
        let snap; try { snap = JSON.parse(e.data); } catch (x) { return; }
        this._liveOpened = true; this.connState = 'open';
        this.legacyBacklog = false;
        this.liveSnapshot(snap);
        updateText();
      });
      es.addEventListener('event', (e) => {
        if (this._es !== es) return;
        let ev; try { ev = JSON.parse(e.data); } catch (x) { return; }
        if (ev && (ev.type === 'scene.replace' || ev.type === 'snapshot')) { this.liveEventSnapshotCmd(ev); return; }
        this.liveEvent(ev);
      });
      es.onerror = () => {
        if (this._es !== es) return;
        if (es.readyState === 2 /* CLOSED */) {
          es.close(); this._es = null;
          // Static http(s) host with no relay: stop quietly on the built-in scene.
          if (this._liveAuto && !this._liveOpened && !this.serverBase) {
            this.connState = ''; this.mode = 'idle'; this.modeInfo = '';
            this.emit('mode', this.mode);
          } else {
            // Local relay not started yet, or relay restarted (WebKit closes EventSource on disconnect): retry quietly.
            this.connState = (this._liveAuto && !this._liveOpened) ? 'waiting' : 'retry';
            scheduleRetry();
          }
        } else {
          this.connState = (this._liveAuto && !this._liveOpened) ? 'waiting' : 'retry';
        }
        updateText();
      };
    },

    // ----- polling a commands file
    startPoll(url, seconds) {
      this.stopSources();
      this.mode = 'poll'; this.serverBase = ''; this.offset = 0;
      const every = Math.max(0.5, +seconds || 5);
      this._pollState = { url, every, applied: 0, sig: null, last: '', ok: null, docText: undefined };
      this.modeInfo = url;
      this.freshScene(false);
      const st = this._pollState;
      const tick = async () => {
        if (this._pollState !== st) return;
        try {
          const r = await fetch(url, { cache: 'no-store' });
          if (!r.ok) throw new Error('HTTP ' + r.status);
          const text = await r.text();
          const cmds = parseCommandsText(text);
          if (this._pollState !== st) return;
          // a saved GET /api/state document: reload it whenever the text changes
          if (cmds.length === 1 && cmds[0].type === 'scene.replace' && text !== st.docText) {
            if (st.docText !== undefined) this.freshScene(true);
            st.docText = text; st.applied = 0;
          }
          const sig = cmds.length ? JSON.stringify(cmds[0]) : null;
          if (cmds.length < st.applied || (st.sig !== null && sig !== st.sig)) { this.freshScene(true); st.applied = 0; } // file replaced: new run
          st.sig = sig;
          for (let k = st.applied; k < cmds.length; k++) this.applyEnvelope(cmds[k], 'stream');
          st.applied = cmds.length; st.ok = true; st.last = new Date().toLocaleTimeString();
        } catch (e) { st.ok = false; st.err = e.message; }
        if (this._pollState === st) this._poll = setTimeout(tick, every * 1000);
      };
      tick();
      this.emit('mode', this.mode);
    },

    // ----- replay
    loadReplayText(text, name) {
      let cmds;
      try { cmds = parseCommandsText(text); } catch (e) { this.toast('Cannot read replay: ' + e.message); return false; }
      if (!cmds.length) { this.toast('The replay file has no commands.'); return false; }
      this.stopSources();
      let prev = null;
      const events = cmds.map((ev) => {
        let w = ev.wall_ms !== undefined ? ev.wall_ms : (ev.wall ? Date.parse(ev.wall) : NaN);
        if (!isFinite(w)) w = prev === null ? 0 : prev;
        if (prev !== null && w < prev) w = prev;
        prev = w; return { ev, wall: w };
      });
      const first = events[0].wall, last = events[events.length - 1].wall;
      this.mode = 'replay'; this.serverBase = ''; this.modeInfo = name || 'replay';
      this.replay = { events, idx: 0, first, last, end: last + REPLAY_TAIL_MS, V: first, playing: true, speed: +$('r-speed').value || 1 };
      this.userRate = false; // a freshly opened replay uses the time scale recorded in the file
      this.freshScene(false);
      this.advanceReplay(first);
      // a replay whose clock starts paused (paused: true in the file) also starts with the replay timeline stopped
      this.replay.playing = !this.scene.clock.paused;
      document.body.classList.toggle('has-replay', this.scene.ui.replay);
      this.emit('mode', this.mode);
      return true;
    },

    advanceReplay(V) {
      const R = this.replay;
      R.V = V;
      while (R.idx < R.events.length && R.events[R.idx].wall <= V) {
        const e = R.events[R.idx++];
        this.eventCount++;
        this.apply(e.ev, e.wall, 'replay');
      }
    },

    /** Set the paused state of both the sim clock and the replay timeline (they always pause and resume together). */
    setReplayPaused(paused) {
      const R = this.replay; if (!R) return;
      R.playing = !paused;
      if (this.scene.clock.paused !== paused) this.apply({ type: 'clock.set', data: { paused } }, this.now(), 'local');
    },

    // opts.keepPaused (slider): keep the user's paused / playing state across the seek, even when the seek rebuilds the
    // scene from the start and applies the file's clock commands again. Otherwise (restart, local sync) the seek ends in
    // the paused state recorded in the file.
    seekReplay(V, opts) {
      const R = this.replay; if (!R) return;
      const keepPaused = !!(opts && opts.keepPaused);
      const wasPaused = this.scene.clock.paused || !R.playing;
      V = Math.max(R.first, Math.min(R.end, V));
      let saved = null;
      if (V < R.V) { // rewind: rebuild from the start
        // Keep the user's current view and UI settings: the replay's own view/ui commands are applied again while
        // rebuilding, but re-opening the replay is how the user gets the replay's settings back.
        saved = { view: Object.assign({}, this.scene.view, { center: Object.assign({}, this.scene.view.center) }),
                  ui: Object.assign({}, this.scene.ui), explicit: this.scene.viewExplicit,
                  rate: this.userRate && !this.resyncing ? this.scene.clock.rate : null };
        R.idx = 0; R.V = R.first; this.freshScene(true);
      }
      this.advanceReplay(V);
      if (saved) {
        this.scene.view = saved.view; this.scene.ui = saved.ui; this.scene.viewExplicit = saved.explicit;
        if (saved.rate !== null) { // keep the user's chosen time scale; the replay's clock commands set the recorded one again while rebuilding
          this.scene.clock.rate = saved.rate; this.userRate = true; this.localClock = true;
        }
        this.applyUi(); this.syncControls();
      }
      if (keepPaused) this.setReplayPaused(wasPaused);
      else R.playing = !this.scene.clock.paused; // follow the clock recorded in the file
      this.view.invalidate();
    },

    resync() {
      if (this.mode === 'live') this.connectLive(this.serverBase, false);
      else if (this.mode === 'poll') this.startPoll(this._pollState.url, this._pollState.every);
      else if (this.mode === 'replay') { // local sync: go back to the replay's own clock, including its time scale
        this.userRate = false; this.resyncing = true;
        try { this.seekReplay(this.replay.V - 0.0001); } finally { this.resyncing = false; }
        this.replay.playing = !this.scene.clock.paused;
        this.localClock = false;
      }
      else this.localClock = false;
    },

    // ----- selection
    select(id) {
      this.selected = id && this.scene.objects.has(id) ? id : null;
      if (this.view) { this.view.selected = this.selected; this.view.invalidate(); }
      this.updateInfo();
    },

    // ----- feedback
    toast(msg) {
      const t = $('toast'); t.textContent = msg; t.hidden = false;
      clearTimeout(this._toastT); this._toastT = setTimeout(() => { t.hidden = true; }, 7000);
    },
    noteFrame() {},
  };

  function describeError(cmd, err) {
    return 'Rejected ' + (cmd && cmd.type ? cmd.type : 'command') + (err.field ? ' [' + err.field + ']' : '') + ': ' + err.message;
  }

  /** Parse a commands file: JSON array, {"commands":[...]}, one command, or NDJSON. */
  function parseCommandsText(text) {
    const t = text.replace(/^\uFEFF/, '').trim();
    if (!t) return [];
    try {
      const j = JSON.parse(t);
      if (Array.isArray(j)) return j;
      if (j && Array.isArray(j.commands)) return j.commands;
      if (j && typeof j.type === 'string') return [j];
      if (j && (j.state || j.objects || j.clock)) return [{ type: 'scene.replace', data: { state: j.state || j } }]; // a saved GET /api/state document
    } catch (e) { /* not one JSON document: try NDJSON */ }
    const out = [], lines = t.split(/\r?\n/);
    lines.forEach((line, k) => {
      line = line.trim();
      if (!line || line[0] === '#' || line.slice(0, 2) === '//') return;
      try { out.push(JSON.parse(line)); }
      catch (e) { if (k !== lines.length - 1) throw new Error('line ' + (k + 1) + ' is not valid JSON'); /* a half-written last line is ignored */ }
    });
    return out;
  }

  // ------------------------------------------------------------------- UI
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const GREGORIAN_START_JD = 2299160.5; // 1582-10-15 Gregorian; earlier dates are shown in the Julian calendar

  /** Julian calendar date of a Julian day number (proleptic Julian calendar). Year is astronomical (0 = 1 BC, -6 = 7 BC). */
  function julianCalendar(jd) {
    const Z = Math.floor(jd + 0.5), F = jd + 0.5 - Z;
    const B = Z + 1524;
    const C = Math.floor((B - 122.1) / 365.25);
    const D = Math.floor(365.25 * C);
    const E = Math.floor((B - D) / 30.6001);
    const day = B - D - Math.floor(30.6001 * E) + F;
    const month = E < 14 ? E - 1 : E - 13;
    const year = month > 2 ? C - 4716 : C - 4715;
    return { year, month, day };
  }

  function fmtClockDate(sc, wallMs) {
    const ms = sc.simUnixMs(wallMs);
    if (!isFinite(ms) || Math.abs(ms) > 8.6e15) return 't = ' + sc.clockNow(wallMs).toExponential(3) + ' s';
    const jd = ms / 86400000 + 2440587.5;
    if (jd < GREGORIAN_START_JD) {
      // Julian calendar, the calendar used for historical dates before October 1582
      const c = julianCalendar(jd);
      let d = Math.floor(c.day + 1e-9);
      let secs = Math.round((c.day - d) * 86400);
      if (secs >= 86400) { secs -= 86400; d += 1; }
      const hh = String(Math.floor(secs / 3600)).padStart(2, '0'), mm = String(Math.floor(secs / 60) % 60).padStart(2, '0'), ss = String(secs % 60).padStart(2, '0');
      const yr = c.year <= 0 ? (1 - c.year) + ' BC' : 'AD ' + c.year;
      return d + ' ' + MONTHS[c.month - 1] + ' ' + yr + ' ' + hh + ':' + mm + ':' + ss + ' UTC (Julian)';
    }
    return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, ' UTC');
  }
  function fmtRate(rate) {
    if (rate === 0) return '0\u00d7';
    const a = Math.abs(rate), sign = rate < 0 ? '-' : '';
    if (a < 1) return sign + '\u00d7' + +a.toPrecision(3);
    const units = [[31557600, 'yr'], [86400, 'd'], [3600, 'h'], [60, 'min']];
    for (const [u, n] of units) if (a >= u) return sign + '\u00d7' + +a.toPrecision(4) + '  (' + +(a / u).toPrecision(3) + ' ' + n + '/s)';
    return sign + '\u00d7' + +a.toPrecision(4);
  }
  const nf = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

  function applyUi() {
    const ui = App.scene.ui;
    C.UI_GROUPS.forEach((g) => document.body.classList.toggle('hide-' + g, !ui[g]));
    const rb = App.mode === 'replay';
    $('replaybar').hidden = false; // the play / pause button is always available; the replay-only parts are hidden by CSS outside replay
    document.body.classList.toggle('replay-mode', rb);
    const has = rb && ui.replay;
    document.body.classList.toggle('has-replay', has);
    $('legend').classList.toggle('has-replay', has);
    $('txlist').classList.toggle('has-replay', has);
  }
  App.applyUi = applyUi;

  /*
   * Pause / resume.
   * Outside replay, the clock button pauses and resumes the sim clock.
   * In replay mode the replay position (the wall time of the recording) advances while the replay plays, and the sim
   * clock runs from it. So nothing moves when the sim clock is paused or the replay is stopped (or has reached its end).
   * Pause stops both; resume continues both from where they stopped, at the current sim rate and replay speed.
   * Both play buttons and the Space key use these functions.
   */
  /** One tick = 1 second of playback at the current time scale: |rate| sim seconds (1 s when the rate is 0). */
  function tickSeconds() {
    const r = Math.abs(App.scene.clock.rate);
    return r > 0 ? r : 1;
  }

  const isPaused = () => App.scene.clock.paused || (App.mode === 'replay' && !!App.replay && !App.replay.playing);
  const localClockCmd = (type, data) => App.apply({ type, data }, App.now(), 'local');

  function pauseAll() {
    const R = App.replay;
    if (App.mode === 'replay' && R) R.playing = false;
    if (!App.scene.clock.paused) localClockCmd('clock.set', { paused: true });
    if (App.view) App.view.invalidate();
  }
  function resumeAll() {
    const R = App.replay;
    if (App.mode === 'replay' && R) {
      if (R.V >= R.end) App.seekReplay(R.first); // replay finished: start again from the beginning
      R.playing = true;
    }
    if (App.scene.clock.paused) localClockCmd('clock.set', { paused: false });
    if (App.view) App.view.invalidate();
  }
  const togglePause = () => { if (isPaused()) resumeAll(); else pauseAll(); };

  function syncControls() {
    const v = App.scene.view;
    const zs = $('v-zoom');
    if (document.activeElement !== zs) zs.value = Math.round((Math.log10(v.zoom || 100) + 2) / 12 * 1000);
    if (document.activeElement !== $('v-tilt')) $('v-tilt').value = v.tilt;
    if (document.activeElement !== $('v-rot')) $('v-rot').value = Math.round(v.rotation);
    $('o-tilt').textContent = Math.round(v.tilt) + '\u00b0';
    $('o-rot').textContent = Math.round(v.rotation) + '\u00b0';
    document.querySelectorAll('.chip[data-layer]').forEach((b) => b.classList.toggle('on', !!v[b.dataset.layer]));
    // follow list
    const sel = $('v-follow'), ids = Array.from(App.scene.objects.keys()), sig = ids.join('|');
    if (sel.dataset.sig !== sig) {
      sel.dataset.sig = sig;
      sel.innerHTML = '';
      const none = document.createElement('option'); none.value = ''; none.textContent = '(none)'; sel.appendChild(none);
      ids.forEach((id) => { const o = document.createElement('option'); o.value = id; o.textContent = App.scene.objects.get(id).name || id; sel.appendChild(o); });
    }
    sel.value = v.follow || '';
  }
  App.syncControls = syncControls;

  function updateText() {
    if (document.hidden) return;
    const sc = App.scene, wall = App.now(), T = sc.clockNow(wall);
    // status
    const pill = $('pill');
    let txt = 'no source', cls = 'pill warn';
    if (App.mode === 'live') {
      if (App.connState === 'open') { txt = '\u25cf LIVE'; cls = 'pill live'; }
      else if (App.connState === 'waiting') { txt = 'demo'; cls = 'pill'; }
      else if (App.connState === 'retry') { txt = 'reconnecting\u2026'; cls = 'pill warn'; }
      else { txt = 'connecting\u2026'; cls = 'pill warn'; }
    }
    else if (App.mode === 'poll') { const p = App._pollState; txt = 'POLL ' + (p ? p.every : '') + 's' + (p && p.ok === false ? ' \u26a0' : ''); cls = p && p.ok === false ? 'pill warn' : 'pill live'; }
    else if (App.mode === 'replay') { txt = 'REPLAY'; cls = 'pill replay'; }
    pill.textContent = txt; pill.className = cls;
    let info = App.modeInfo || (App.mode === 'idle' ? 'Open a replay file, or add ?replay=, ?poll= or ?server= to the URL' : '');
    if (App.mode === 'live' && App.connState === 'waiting') info = 'waiting for relay (' + (App.serverBase || location.host) + ')';
    if (App.mode === 'poll' && App._pollState) { const p = App._pollState; info += p.ok === false ? '  \u2014 ' + p.err : (p.last ? '  \u2014 updated ' + p.last : ''); }
    if (App.mode !== 'idle' && !(App.mode === 'live' && App.connState === 'waiting')) info += '  \u00b7  ' + App.eventCount + ' cmds';
    $('srcinfo').textContent = info; $('srcinfo').title = info;
    // clock
    $('clock-date').textContent = fmtClockDate(sc, wall);
    const c = sc.clock;
    $('clock-sub').innerHTML = (isPaused() ? '<span class="paused">PAUSED</span> \u00b7 ' : '') + 't = ' + nf.format(T) + ' s \u00b7 ' + fmtRate(c.rate);
    $('t-local').hidden = !App.localClock;
    // rate select
    const rs = $('t-rate');
    let match = RATE_PRESETS.findIndex((p) => Math.abs(p[0] - c.rate) < 1e-9 * Math.max(1, Math.abs(c.rate)));
    if (document.activeElement !== rs) {
      if (match >= 0) { rs.value = String(match); const cu = rs.querySelector('option[value=custom]'); if (cu) cu.remove(); }
      else {
        let cu = rs.querySelector('option[value=custom]');
        if (!cu) { cu = document.createElement('option'); cu.value = 'custom'; cu.disabled = true; rs.appendChild(cu); }
        cu.textContent = 'rate ' + fmtRate(c.rate).split('  ')[0]; rs.value = 'custom';
      }
    }
    // active transmissions
    const list = [];
    for (const t of sc.transmissions.values()) if (T < t.arrive_t + 0.0001 && (T >= t.start_t || t.start_t - T < 3600 * 24)) list.push(t);
    list.sort((a, b) => a.start_t - b.start_t);
    const box = $('txlist'), shown = list.slice(0, 5);
    if (!shown.length) box.hidden = true;
    else {
      box.hidden = false;
      box.innerHTML = '';
      const title = document.createElement('div'); title.className = 'panel-title'; title.textContent = 'Transmissions'; box.appendChild(title);
      for (const t of shown) {
        const nm = (id) => (sc.objects.get(id) ? (sc.objects.get(id).name || id) : id);
        const inflight = T >= t.start_t, f = inflight && t.duration_s > 0 ? Math.min(1, (T - t.start_t) / t.duration_s) : 0;
        const d = document.createElement('div'); d.className = 'tx';
        const l = document.createElement('div'); l.className = 'line';
        const a = document.createElement('span'); a.textContent = nm(t.from) + ' \u2192 ' + nm(t.to) + (t.label ? '  \u00b7 ' + t.label : '') + (t.bytes ? '  \u00b7 ' + nf.format(t.bytes) + ' B' : '');
        const b = document.createElement('span'); b.className = 'muted';
        b.textContent = inflight ? Math.round(f * 100) + '% \u00b7 ' + V.fmtDur(t.arrive_t - T) + ' left' : 'starts in ' + V.fmtDur(t.start_t - T) + ' \u00b7 light ' + V.fmtDur(t.duration_s);
        l.appendChild(a); l.appendChild(b); d.appendChild(l);
        const bar = document.createElement('div'); bar.className = 'bar'; const i = document.createElement('i'); i.style.width = (f * 100) + '%'; bar.appendChild(i); d.appendChild(bar);
        box.appendChild(d);
      }
      if (list.length > shown.length) { const m = document.createElement('div'); m.className = 'muted tiny'; m.textContent = '+' + (list.length - shown.length) + ' more'; box.appendChild(m); }
    }
    // replay bar
    if (App.mode === 'replay' && App.replay) {
      const R = App.replay, tot = R.end - R.first, cur = Math.min(R.V, R.end) - R.first;
      if (document.activeElement !== $('r-slider')) $('r-slider').value = Math.round(cur / tot * 1000);
      $('r-time').textContent = mmss(cur) + ' / ' + mmss(tot);
    }
    // Only rewrite the icon when the paused state changes. Replacing the button's contents between mousedown and
    // mouseup makes Safari (WebKit) drop the click, so a periodic rewrite would swallow ordinary clicks.
    const rp = $('r-play'), rpPaused = isPaused() ? '1' : '0';
    if (rp.dataset.paused !== rpPaused) {
      rp.dataset.paused = rpPaused;
      rp.textContent = rpPaused === '1' ? '▶' : '❙❙';
    }
    App.updateInfo();
  }
  const mmss = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };

  App.updateInfo = function () {
    const box = $('info'), sc = App.scene, o = App.selected && sc.objects.get(App.selected);
    if (!o) { box.hidden = true; return; }
    const T = App.simT(), p = sc.position(o.id, T);
    box.hidden = false;
    const rows = [['id', o.id], ['kind', o.kind]];
    if (o.label) rows.push(['label', o.label]);
    rows.push(['motion', o.motion.type === 'orbit' ? 'orbit' + (o.motion.orbit.ref ? ' (like ' + o.motion.orbit.ref + (o.motion.orbit.phase_deg ? ' ' + (o.motion.orbit.phase_deg > 0 ? '+' : '') + o.motion.orbit.phase_deg + '\u00b0' : '') + ')' : ' of ' + (o.motion.orbit.central || 'origin')) : o.motion.type === 'path' ? 'path, ' + o.motion.path.points.length + ' waypoints (' + o.motion.path.interp + ')' : 'fixed position']);
    if (p) {
      rows.push(['x, y, z', [p.x, p.y, p.z].map((x) => x.toFixed(Math.abs(x) < 0.01 ? 5 : 3)).join(', ') + ' AU']);
      const r = Math.hypot(p.x, p.y, p.z);
      rows.push(['from origin', V.fmtAU(r) + ' \u00b7 ' + V.fmtDur(r * C.LIGHT_S_PER_AU) + ' light']);
      const e = o.id !== 'earth' && sc.position('earth', T);
      if (e) { const d = Math.hypot(p.x - e.x, p.y - e.y, p.z - e.z); rows.push(['from Earth', V.fmtAU(d) + ' \u00b7 ' + V.fmtDur(d * C.LIGHT_S_PER_AU) + ' light']); }
    } else rows.push(['position', 'unresolved']);
    box.innerHTML = '';
    const h = document.createElement('h3'); h.textContent = o.name || o.id; box.appendChild(h);
    const dl = document.createElement('dl');
    rows.forEach(([k, v]) => { const dt = document.createElement('dt'), dd = document.createElement('dd'); dt.textContent = k; dd.textContent = v; dl.appendChild(dt); dl.appendChild(dd); });
    box.appendChild(dl);
  };

  function buildLegend() {
    const body = $('legend-body');
    const items = [['star', 'Star (Sun)'], ['planet', 'Planet'], ['moon', 'Moon'], ['dwarf', 'Dwarf planet'], ['asteroid', 'Asteroid'], ['comet', 'Comet'], ['relay', 'Cortex relay'], ['craft', 'Spacecraft']];
    const mk = (draw) => {
      const c = document.createElement('canvas'); c.width = 44; c.height = 36; const x = c.getContext('2d'); x.scale(2, 2); draw(x); return c;
    };
    const add = (canvas, text) => { const d = document.createElement('div'); d.className = 'item'; d.appendChild(canvas); const s = document.createElement('span'); s.textContent = text; d.appendChild(s); body.appendChild(d); };
    items.forEach(([k, t]) => add(mk((x) => V.drawMarker(x, k, 11, 9, V.KIND_COLOR[k], k === 'star' ? 4.5 : Math.min(5, { planet: 5, moon: 3, dwarf: 3.6, asteroid: 3, comet: 3, relay: 4.3, craft: 4.8 }[k]), Math.PI / 2)), t));
    body.appendChild(document.createElement('hr'));
    const line = (style) => mk((x) => { x.lineWidth = style.w; x.strokeStyle = style.c; if (style.dash) x.setLineDash(style.dash); if (style.glow) { x.shadowColor = style.c; x.shadowBlur = 6; } x.beginPath(); x.moveTo(1, 9); x.lineTo(21, 9); x.stroke(); });
    add(line({ c: '#53e0ff', w: 1.8, glow: true }), 'Link up');
    add(line({ c: 'rgba(150,170,205,0.7)', w: 1 }), 'Link idle');
    add(line({ c: '#ff5d5d', w: 1.3, dash: [4, 3] }), 'Link down');
    add(mk((x) => { x.strokeStyle = 'rgba(255,226,122,0.6)'; x.lineWidth = 3; x.beginPath(); x.moveTo(1, 9); x.lineTo(14, 9); x.stroke(); x.shadowColor = '#ffe27a'; x.shadowBlur = 8; x.fillStyle = '#fff'; x.beginPath(); x.arc(15, 9, 3.2, 0, 7); x.fill(); x.shadowBlur = 0; x.strokeStyle = '#ffe27a'; x.lineWidth = 1.3; x.beginPath(); x.arc(15, 9, 5.5, 0, 7); x.stroke(); }), 'Transmission (light speed)');
    add(line({ c: 'rgba(125,255,155,0.5)', w: 1, dash: [3, 3] }), 'Orbit / path');
  }

  // ------------------------------------------------------------ wiring
  function init() {
    // no API input yet: start with the built-in solar system at the current UTC time
    const t0 = Date.now();
    App.scene = new C.Scene(t0);
    C.loadDefaultScene(App.scene, t0);
    const canvas = $('stage');
    const view = new V(canvas, App); App.view = view;
    buildLegend();
    // rate presets
    const rs = $('t-rate');
    RATE_PRESETS.forEach((p, k) => { const o = document.createElement('option'); o.value = String(k); o.textContent = p[1]; rs.appendChild(o); });

    const local = (type, data) => App.apply({ type, data }, App.now(), 'local');

    $('t-back').onclick = () => local('clock.step', { dt: -tickSeconds() });
    $('t-fwd').onclick = () => local('clock.step', { dt: tickSeconds() });
    rs.onchange = () => {
      const p = RATE_PRESETS[+rs.value];
      if (p) {
        local('clock.set', { rate: p[0], paused: false }); // choosing a time scale starts the sim clock
        const R = App.replay;
        if (App.mode === 'replay' && R && !R.playing && R.V < R.end) R.playing = true; // and the replay, if it was stopped
      }
      rs.blur();
    };
    $('t-sync').onclick = (e) => { e.preventDefault(); App.resync(); };

    $('btn-open').onclick = () => $('file').click();
    $('file').onchange = async (e) => { const f = e.target.files[0]; if (f) App.loadReplayText(await f.text(), f.name); e.target.value = ''; };
    window.addEventListener('dragover', (e) => { e.preventDefault(); $('drop').hidden = false; });
    window.addEventListener('dragleave', (e) => { if (e.target === document.documentElement || e.clientX === 0) $('drop').hidden = true; });
    window.addEventListener('drop', async (e) => { e.preventDefault(); $('drop').hidden = true; const f = e.dataTransfer.files[0]; if (f) App.loadReplayText(await f.text(), f.name); });

    // view controls
    const sv = () => App.scene.view;
    const zoomFromSlider = () => Math.pow(10, +$('v-zoom').value / 1000 * 12 - 2);
    $('v-zoom').oninput = () => { App.viewTouched = true; sv().zoom = zoomFromSlider(); App.scene.viewExplicit = true; view.invalidate(); };
    $('v-zin').onclick = () => view.zoomAt(1.5, view.W / 2, view.H / 2);
    $('v-zout').onclick = () => view.zoomAt(1 / 1.5, view.W / 2, view.H / 2);
    $('v-tilt').oninput = () => { sv().tilt = +$('v-tilt').value; view.userChanged(); };
    $('v-rot').oninput = () => { sv().rotation = +$('v-rot').value; view.userChanged(); };
    $('v-fit').onclick = () => view.fit();
    $('v-top').onclick = () => { sv().tilt = 0; sv().rotation = 0; view.userChanged(); };
    $('v-obl').onclick = () => { sv().tilt = 58; sv().rotation = -25; view.userChanged(); };
    $('v-follow').onchange = () => { const id = $('v-follow').value; sv().follow = id || null; view.userChanged(); };
    document.querySelectorAll('.chip[data-layer]').forEach((b) => { b.onclick = () => { App.viewTouched = true; sv()[b.dataset.layer] = !sv()[b.dataset.layer]; view.invalidate(); syncControls(); }; });
    $('legend-toggle').onclick = () => $('legend').classList.toggle('collapsed');
    if (narrow()) { $('legend').classList.add('collapsed'); $('side').classList.add('closed'); }
    $('side-toggle').onclick = () => $('side').classList.toggle('closed');

    // replay bar
    $('r-play').onclick = () => togglePause();
    $('r-restart').onclick = () => { if (App.replay) App.seekReplay(App.replay.first); }; // back to the start, paused or playing as recorded in the file
    $('r-slider').oninput = () => { const R = App.replay; if (R) App.seekReplay(R.first + (R.end - R.first) * (+$('r-slider').value / 1000), { keepPaused: true }); };
    $('r-speed').onchange = () => { if (App.replay) App.replay.speed = +$('r-speed').value; $('r-speed').blur(); };

    // ?hide=time,legend  (local hide; commands can still change it later)
    // ?view=local / ?ui=local : this browser ignores shared view.set / ui.set commands (and the view/ui in snapshots)
    App.localView = params.get('view') === 'local';
    App.localUi = params.get('ui') === 'local';
    const hide = (params.get('hide') || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (hide.length) App.apply({ type: 'ui.set', data: hide.indexOf('all') >= 0 ? { all: false } : hide.reduce((o, g) => { if (C.UI_GROUPS.indexOf(g) >= 0) o[g] = false; return o; }, {}) }, Date.now(), 'api');

    applyUi(); syncControls();
    document.addEventListener('visibilitychange', () => view.invalidate());
    // Space: pause / resume (not while typing in a control)
    document.addEventListener('keydown', (e) => {
      if (e.key !== ' ' && e.code !== 'Space') return;
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A') return;
      e.preventDefault();
      togglePause();
    });

    // main loop
    let lastPerf = performance.now();
    const loop = (perf) => {
      requestAnimationFrame(loop);
      const dt = perf - lastPerf; lastPerf = perf;
      if (document.hidden) return;
      const R = App.replay;
      // the replay timeline moves only while the replay plays and the sim clock runs (one paused state for both)
      if (App.mode === 'replay' && R && R.playing && !App.scene.clock.paused) {
        App.advanceReplay(Math.min(R.end, R.V + dt * R.speed));
        if (R.V >= R.end) R.playing = false;
        view.invalidate();
      }
      // auto-fit while nobody has chosen a view
      const n = App.scene.objects.size;
      if (!App.scene.viewExplicit && n !== App.lastObjCount) { App.lastObjCount = n; App.autoFitDue = perf + 250; }
      if (App.autoFitDue && perf >= App.autoFitDue) { App.autoFitDue = 0; if (!App.scene.viewExplicit && n) view.fit(null, true); }
      if (view.needsFrame() || (App.scene.clock.paused === false && App.scene.clock.rate !== 0 && view.wantAnim)) view.frame(App.now());
    };
    requestAnimationFrame(loop);
    setInterval(updateText, 250);
    window.addEventListener('resize', () => { if (!App.scene.viewExplicit) App.autoFitDue = performance.now() + 200; });

    // ---- pick a data source
    const replayUrl = params.get('replay'), pollUrl = params.get('poll'), server = params.get('server');
    if (replayUrl) {
      App.modeInfo = replayUrl;
      fetch(replayUrl, { cache: 'no-store' }).then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.text(); })
        .then((t) => App.loadReplayText(t, replayUrl)).catch((e) => App.toast('Cannot load replay ' + replayUrl + ': ' + e.message));
    } else if (pollUrl) App.startPoll(pollUrl, params.get('interval') || 5);
    else if (server) App.connectLive(server, false);
    else if (params.has('relay_port')) { // ?relay_port=4242: shorthand for ?server=http://localhost:4242 (?server= wins if both are given)
      const base = relayPortBase(params.get('relay_port'));
      if (base) App.connectLive(base, false);
      else App.toast('Invalid relay_port "' + params.get('relay_port') + '": use a port number from 1 to 65535, e.g. ?relay_port=4242');
    }
    else if (/^https?:$/.test(location.protocol)) App.connectLive('', true); // served by a relay? try same origin
    else if (location.protocol === 'file:') App.connectLive(DEFAULT_RELAY, true); // opened locally? quietly try default relay
    updateText();
  }

  /**
   * ?relay_port=4242 is shorthand for ?server=http://localhost:4242.
   * Returns the relay base URL, or null if the port is not a whole number from 1 to 65535.
   */
  function relayPortBase(value) {
    const s = String(value == null ? '' : value);
    if (!/^\d+$/.test(s)) return null;
    const n = Number(s);
    return n >= 1 && n <= 65535 ? 'http://localhost:' + n : null;
  }

  root.cortex = {
    version: '0.1',
    /** Apply a command, or an array of commands, now. Returns the result(s). */
    send(cmd) { return Array.isArray(cmd) ? cmd.map((c) => App.apply(c, App.now(), 'api')) : App.apply(cmd, App.now(), 'api'); },
    /** Apply one command at an explicit wall time (ms). */
    apply(cmd, wallMs) { return App.apply(cmd, wallMs, 'api'); },
    state() { return JSON.parse(JSON.stringify(App.scene.toJSON(App.now()))); },
    snapshot() { return JSON.parse(JSON.stringify(App.scene.snapshot())); },
    loadSnapshot(doc) {
      const s = new C.Scene(App.now());
      const r = s.loadSnapshot(doc, App.now());
      if (!r.ok) return r;
      App.scene = s; App.flashes = []; App.lastObjCount = -1;
      App.applyUi(); App.syncControls(); if (App.view) App.view.invalidate();
      return { ok: true };
    },
    seq() { return App.lastSeq; },
    now() { return App.now(); },
    simTime() { return App.simT(); },
    position(id, t) { return App.scene.position(id, t === undefined ? App.simT() : (typeof t === 'string' ? App.scene.parseTime('t', t) : t)); },
    get mode() { return App.mode; },
    get errors() { return App.errors; },
    on: (n, f) => App.on(n, f), off: (n, f) => App.off(n, f),
    connect(server) { App.connectLive(server || '', false); },
    poll(url, seconds) { App.startPoll(url, seconds); },
    loadReplay(text, name) { return App.loadReplayText(text, name); },
    disconnect() { App.stopSources(); App.mode = 'idle'; App.modeInfo = ''; },
    select(id) { App.select(id); },
    core: C,
    _app: App,
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  }
})(window);
