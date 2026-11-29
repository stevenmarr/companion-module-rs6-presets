'use strict';
const { InstanceBase, InstanceStatus, Regex, runEntrypoint } = require('@companion-module/base');
const { AppApi } = require('./api');
const L = require('./logic');
const UpgradeScripts = require('./upgrades');
const X = require('./sys');
const { sysActions, sysFeedbacks } = require('./sysdefs');
const Cat = require('./catalog');
const Chords = require('./tourbox-chords');
const G = require('./graphics');
const C = require('./ccbuttons');
const D = require('./ccdeck');
const A = require('./ccart');
const MODULE_VERSION = require('../package.json').version;

// Module id: pvllc-control-center. companion/manifest.json still lists legacyIds ["rs6-presets"] and the GitHub repo
// is still named companion-module-rs6-presets. Both are internal only and never shown: Companion uses legacyIds to move
// connections made with the module's first release (id rs6-presets, 0.10.0) onto this module, keeping their buttons.
// Removing it would orphan those connections. JSON has no comments, so the reason lives here.

const FEEDBACK_IDS = ['preset_pvw', 'preset_pgm', 'dest_selected', 'auto_take_on', 'device_connected', 'input_pgm', 'input_pvw', 'dest_memory', 'master_memory', 'input_frozen', 'input_problem', 'backup_active', 'audio_muted'];
const TRI = { type: 'dropdown', id: 'mode', label: 'Mode', default: 'toggle', choices: [{ id: 'toggle', label: 'Toggle' }, { id: 'on', label: 'On' }, { id: 'off', label: 'Off' }] };
const SIDE_TARGET = { type: 'dropdown', id: 'target', label: 'To', default: 'preview', choices: [{ id: 'preview', label: 'Preview' }, { id: 'program', label: 'Program (no transition)' }] };
const tri = (m) => (m === 'toggle' || m === undefined ? undefined : m === 'on');
const BACKUP_TARGET = [
  { type: 'dropdown', id: 'kind', label: 'Backup of', default: 'input', choices: [{ id: 'input', label: 'Input' }, { id: 'bg', label: 'Background set' }, { id: 'group', label: 'Backup group' }] },
  { type: 'textinput', id: 'id', label: 'Input number / screen+set as S1/2 / group number', default: '1' },
];
const AUDIO_TARGET = [
  { type: 'dropdown', id: 'dir', label: 'Direction', default: 'inputs', choices: [{ id: 'inputs', label: 'Audio input (rx)' }, { id: 'outputs', label: 'Audio output (tx)' }] },
  { type: 'number', id: 'id', label: 'Input / output number', default: 1, min: 1, max: 256 },
  { type: 'number', id: 'channel', label: 'Channel', default: 1, min: 1, max: 64 },
];

class ControlCenterInstance extends InstanceBase {
  async init(config) {
    this.config = config; this.state = null; this.sig = null; this.failures = 0;
    this.cc = null; this.ccRev = null;
    this.deck = null; this.deckLayout = null; this.deckStarted = false;
    // 0.15.0: Control Center's pictures for the deck slots (app 0.35.0), fetched once per picture id
    this.destroyed = false;
    this.art = new A.ArtCache((id, signal) => (this.api ? this.api.ccDeckArt(id, { signal }) : Promise.reject(new Error('not connected'))));
    this.presetArtPending = false;
    this.sys = null; this.sysSig = null; this.sysFailures = 0; this.ptzCats = {}; this.catKeys = {}; this.holds = new Map();
    this.catalogMode = false; this.catalogSystem = null; this.catalogValues = {}; this.catalogFeedbackIds = []; this.catalogSig = '';
    this.setActionDefinitions(this.actions());
    this.setFeedbackDefinitions(this.feedbacks());
    this.applyState(null, true);
    this.start();
  }

  // 0.15.0: nothing outlives destroy(): picture fetches are aborted and no redraw or publish timer is left behind
  async destroy() {
    this.destroyed = true;
    if (this.art) this.art.stop();
    if (this.republishTimer) clearTimeout(this.republishTimer);
    this.republishTimer = null;
    await this.releaseHolds();
    this.stop();
  }

  async configUpdated(config) { await this.releaseHolds(); this.config = config; this.stop(); this.sig = null; this.sysSig = null; this.catalogMode = false; this.catalogSystem = null; this.catalogSig = ''; if (this.art) this.art.clear(); this.start(); }

  getConfigFields() {
    return [
      { type: 'static-text', id: 'info', width: 12, label: 'About', value: 'Performance Video Control Center. Every command goes through the Control Center app; this module never talks to a device. Enter the app address once. A connection for one wired system reuses that same address. Leave Wired system empty on the connection you add yourself.' },
      { type: 'textinput', id: 'host', label: 'App host / IP', width: 8, default: '127.0.0.1', regex: Regex.HOSTNAME },
      { type: 'number', id: 'port', label: 'App port', width: 4, default: 8080, min: 1, max: 65535 },
      { type: 'dropdown', id: 'updates', label: 'Updates', width: 8, default: 'longpoll', choices: [{ id: 'longpoll', label: 'Long-poll (instant, app 0.2.0+; falls back to polling)' }, { id: 'poll', label: 'Poll only' }] },
      { type: 'number', id: 'poll', label: 'Poll interval (ms)', width: 4, default: 300, min: 100, max: 5000 },
      { type: 'textinput', id: 'system', label: 'Wired system', width: 8, default: '', tooltip: 'Empty on the one Control Center address. Companion fills this with a wired system id for each system connection. Leave it empty if you added the connection yourself.' },
      { type: 'dropdown', id: 'systems', label: 'E2 / PixelHue / ATEM / PTZ', width: 8, default: 'on', choices: [{ id: 'on', label: 'On (app 0.8.0+, API 8)' }, { id: 'off', label: 'Off (main system only)' }] },
      { type: 'multidropdown', id: 'deck_surfaces', label: 'Control Center deck pages for (app 0.32.0+)', width: 12, default: D.DEFAULT_SURFACES.slice(), choices: D.SURFACES.map((x) => ({ id: x.id, label: x.label })), tooltip: 'Which Stream Deck sizes get the CC deck presets: HOME, PTZ, ATEM and CONSOLE pages with the knobs and touch-strip readouts' },
      { type: 'number', id: 'max_hold', label: 'PTZ max hold (ms)', width: 4, default: 20000, min: 1000, max: 120000, tooltip: 'A held pan/tilt/zoom/focus button stops by itself after this long, in case the release is lost' },
    ];
  }

  // ---------- updates: long-poll on /api/state?since=rev, with plain polling as fallback ----------
  start() {
    const host = (this.config.host || '').trim();
    if (!host) { this.updateStatus(InstanceStatus.BadConfig, 'Set the app host'); return; }
    this.api = new AppApi(host, this.config.port || 8080);
    this.updateStatus(InstanceStatus.Connecting);
    this.running = true; this.ctrl = new AbortController();
    this.longPoll = this.config.updates !== 'poll';
    this.loop(this.ctrl.signal);
    this.sysStarted = false; // the multi-system loop starts once the app reports API 8+ (an older app sees no extra requests)
    this.ccStarted = false; // the Control Center buttons loop starts once the app reports API 9 and lists companionBridge
    this.catalogStarted = false;
    if (this.wiredSystem()) { this.catalogStarted = true; this.catalogLoop(this.ctrl.signal); }
  }

  wiredSystem() { return String((this.config && this.config.system) || '').trim(); }

  // 0.10.0: Control Center BUTTONS / PAGES (app 0.31.0+). Checks the revision every few seconds; a change (an edit in
  // the app, or SYNC on its COMPANION tab) republishes the presets and dropdowns. An older app answers 404: back off.
  maybeStartCc(st) {
    if (this.ccStarted || !this.ctrl || !(Number(st && st.apiVersion) >= L.EXPECTED_API)) return;
    this.ccStarted = true; this.ccLoop(this.ctrl.signal);
  }

  async ccLoop(signal) {
    let quietUntil = 0; let warned = false; let supported = false;
    while (this.running && !signal.aborted) {
      if (Date.now() >= quietUntil) {
        try {
          if (!supported) {
            const v = await this.api.version({ signal });
            if (signal.aborted) break;
            if (!(v && Array.isArray(v.features) && v.features.includes(C.FEATURE))) {
              quietUntil = Date.now() + 60000; // an app before 0.31.0: check again in a minute, no other requests
              await this.sleep(3000, signal); continue;
            }
            supported = true;
            // 0.12.0: the deck pages (app 0.32.0) have their own long-poll loop
            if (v.features.includes(D.FEATURE) && !this.deckStarted) { this.deckStarted = true; this.deckLoop(signal); }
          }
          const m = await this.api.ccButtons({ signal });
          if (signal.aborted) break;
          if (!m || typeof m.rev !== 'string' || !Array.isArray(m.buttons)) throw new Error('no buttons model');
          warned = false;
          const changed = !!(m && m.rev !== this.ccRev);
          if (changed) {
            this.cc = m; this.ccRev = m.rev;
            this.redefine();
            this.setVariableValues(C.variableValues(m));
            this.checkFeedbacks('cc_button_look');
          }
          // tell the app's COMPANION tab which module version is here and which revision it has (on change, else every 30 s)
          if (changed || !this.ccHelloAt || Date.now() - this.ccHelloAt > 30000) {
            this.ccHelloAt = Date.now();
            this.api.ccHello({ moduleVersion: MODULE_VERSION, label: this.label || '', rev: this.ccRev, presets: Object.keys(C.presets(this.cc)).length, ...this.deckHello() }).then((h) => { if (h && Array.isArray(h.warnings)) this.ccWarnStatus(h.warnings); }, () => {});
          }
        } catch (e) {
          if (signal.aborted) break;
          if (!warned) { warned = true; this.log('info', `Control Center buttons and pages are not available (${e.message}); they need app 0.31.0`); }
          quietUntil = Date.now() + 30000; supported = false;
        }
      }
      await this.sleep(3000, signal);
    }
  }

  // 0.12.0: Control Center deck pages (HOME, PTZ, ATEM, CONSOLE, + / + XL strip readouts), app 0.32.0+.
  // Long-polls GET /api/companion/deck; a new value only updates feedbacks and variables, a new page set
  // (layoutRev) republishes the presets.
  async deckLoop(signal) {
    let rev = null; let warned = false;
    while (this.running && !signal.aborted) {
      try {
        const surfaces = D.surfaceIds(this.config);
        const m = await this.api.ccDeck(surfaces, rev, 20000, signal);
        if (signal.aborted) break;
        if (!m || typeof m.rev !== 'string' || !Array.isArray(m.surfaces)) throw new Error('no deck model');
        if (warned || this.deckState !== 'ok') {
          const n = Object.keys(D.presets(m, surfaces)).length;
          this.log('info', `Control Center deck pages: ${n} presets for ${surfaces.join(', ')} (Presets → "CC deck: ...", listed first)`);
        }
        warned = false; this.deckState = 'ok'; this.deckError = '';
        if (m.rev !== rev) this.applyDeck(m, surfaces);
        rev = m.rev;
      } catch (e) {
        if (signal.aborted) break;
        if (!warned) { warned = true; this.log('warn', `Control Center deck pages are not available (${e.message}); they need app 0.32.0`); }
        this.deckState = 'error'; this.deckError = String(e.message || e).slice(0, 120);
        rev = null;
        await this.sleep(5000, signal);
      }
    }
    this.deckStarted = false;
  }

  applyDeck(m, surfaces = D.surfaceIds(this.config)) {
    this.deck = m;
    const key = D.layoutKey(m, surfaces);
    if (key !== this.deckLayout) { this.deckLayout = key; this.presetArtPending = !!(m && m.art); this.redefine(); }
    this.setVariableValues(D.variableValues(m, surfaces));
    this.checkFeedbacks('cc_deck_look', 'cc_dial_look');
    this.fetchArt(m, surfaces);
  }

  // 0.15.0: fetch the pictures this model uses that we do not have yet, then redraw. The first time after a new page
  // set the presets are published again too, so the Presets list shows Control Center's pictures and not text.
  fetchArt(m, surfaces) {
    if (this.destroyed || !m || !m.art || !this.art) return Promise.resolve(0);
    const ids = A.artIds(m, surfaces);
    return this.art.want(ids).then((got) => {
      if (this.destroyed) return 0;
      // keep only what the newest model uses (an older value's picture is never shown again)
      this.art.keepOnly(this.deck === m ? ids : A.artIds(this.deck, surfaces));
      if (got) this.checkFeedbacks('cc_deck_look', 'cc_dial_look');
      if (got && this.presetArtPending) { this.presetArtPending = false; this.republishSoon(); }
      return got;
    }, () => 0);
  }

  // 0.13.0: what the COMPANION tab shows about the deck pages: how many deck presets are published and for which deck
  // sizes, or why there are none (the app has no deck pages, or the long-poll fails).
  deckHello() {
    const surfaces = D.surfaceIds(this.config);
    return {
      deckPresets: Object.keys(D.presets(this.deck, surfaces)).length,
      deckSurfaces: surfaces,
      deckState: this.deckState || (this.deckStarted ? 'loading' : 'off'),
      deckError: this.deckError || '',
    };
  }

  // after a deck action the long-poll answers by itself; nothing to do here (kept for tests and future use)
  deckChanged() {}

  maybeStartSys(st) {
    if (this.wiredSystem()) return; // a per-system connection reads the catalog, not the hard-coded system list
    if (this.sysStarted || this.config.systems === 'off' || !this.ctrl || !(Number(st && st.apiVersion) >= L.SYS_API)) return;
    this.sysStarted = true; this.sysLoop(this.ctrl.signal);
  }

  stop() { this.running = false; if (this.ctrl) this.ctrl.abort(); this.ctrl = null; }

  sleep(ms, signal) { return new Promise((r) => { const t = setTimeout(r, ms); signal.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); }); }

  async loop(signal) {
    const pollMs = Math.max(100, Number(this.config.poll) || 300);
    while (this.running && !signal.aborted) {
      const useLong = this.longPoll && this.state && typeof this.state.rev === 'number';
      try {
        const st = useLong ? await this.api.stateSince(this.state.rev, 20000, signal) : await this.api.state({ signal });
        if (signal.aborted) break;
        this.failures = 0;
        if (this.longPoll && typeof st.rev !== 'number' && !this.warnedNoRev) { this.warnedNoRev = true; this.log('info', 'App has no long-poll support (pre-0.2.0); polling instead'); }
        this.applyState(st);
        this.maybeStartSys(st);
        this.maybeStartCc(st);
        // 0.5.0: say so when the app and this module don't match (log once per app version)
        const vp = L.versionProblem(st);
        const vkey = `${st.appVersion}|${st.apiVersion}`;
        if (vp && this.warnedVersion !== vkey) { this.warnedVersion = vkey; this.log('warn', vp); }
        if (!vp) this.warnedVersion = null;
        if (!this.wiredSystem()) {
          if (vp && !L.versionSoft(st)) this.updateStatus(InstanceStatus.UnknownWarning, vp);
          else if (st.connected) this.updateStatus(InstanceStatus.Ok);
          else if (this.sysConnected().length) this.updateStatus(InstanceStatus.Ok, `RS6 not connected; ${this.sysConnected().join(', ')} connected`);
          else this.updateStatus(InstanceStatus.UnknownWarning, 'App reachable, but it is not connected to the RS6');
        }
        if (!(this.longPoll && typeof st.rev === 'number')) await this.sleep(pollMs, signal);
      } catch (e) {
        if (signal.aborted) break;
        if (++this.failures === 1) this.log('warn', `Control Center app unreachable: ${e.message}`);
        this.updateStatus(InstanceStatus.ConnectionFailure, e.message);
        if (this.state) this.applyState(null);
        await this.sleep(pollMs, signal);
      }
    }
  }

  applyState(st, force = false) {
    this.state = st;
    const sig = `${L.presetSignature(st)}|${this.label || ''}`; // the label is in the preset button texts
    if (force || sig !== this.sig) { this.sig = sig; this.redefine(); }
    this.setVariableValues(L.variableValues(st));
    this.checkFeedbacks(...FEEDBACK_IDS);
  }

  // definitions from the app state (logic.js) plus the multi-system API (sys.js), rebuilt when either structure changes.
  // A wired-system connection (config.system) uses the catalog instead of the hard-coded system list.
  redefine() {
    const sysVars = this.catalogMode ? [] : X.variableDefinitions(this.sys);
    const catalogVars = this.catalogMode && this.catalogSystem ? Cat.variableDefinitions(this.catalogSystem) : [];
    this.setVariableDefinitions(G.variableObject([...L.variableDefinitions(this.state), ...sysVars, ...catalogVars, ...C.variableDefinitions(), ...D.variableDefinitions(this.deck, D.surfaceIds(this.config))]));
    this.publishPresets();
    this.setActionDefinitions(this.actions()); // refresh dropdowns
    this.setFeedbackDefinitions(this.feedbacks());
    if (this.catalogMode) this.setVariableValues(this.catalogValues || {});
  }

  // 0.14.0: Control Center presets only: the CC deck pages, then the CC buttons and pages. The older per-system preset
  // sections (and their config switch) are gone. Every action and feedback is still defined, so buttons already placed
  // keep working.
  presets() {
    if (this.catalogMode && this.catalogSystem) return Cat.presets(this.catalogSystem);
    return { ...D.presets(this.deck, D.surfaceIds(this.config), this.art), ...C.presets(this.cc) };
  }

  // Layered buttons (comfortable text size, shrink-to-fit, outline) plus the classic style as a fallback.
  publishPresets() {
    const published = G.publishPresets(this.presets());
    this.setPresetDefinitions(published.structure, published.presets);
  }

  // 0.7.0: pages generated by the Control Center app hold linked ("preset-reference") buttons whose cache is empty;
  // each carries the cc_pages_refresh feedback, and its subscription makes us publish the presets again so
  // Companion fills the buttons in (that replaces the cache, so the feedback goes away by itself)
  republishSoon() {
    if (this.destroyed) return;
    if (this.republishTimer) clearTimeout(this.republishTimer);
    this.republishTimer = setTimeout(() => { this.republishTimer = null; this.publishPresets(); }, 300);
  }

  // ---------- 0.6.0: E2 / PixelHue / ATEM / PTZ through the app's multi-system API ----------
  sysConnected() { return Object.keys(X.SYS_NAMES).filter((k) => k !== 'rs6' && X.connected(this.sys, k)); }

  async sysLoop(signal) {
    let rev = -1; let warned = false;
    while (this.running && !signal.aborted) {
      try {
        if (rev < 0) {
          // check once per (re)connect that the app has the multi-system API (app 0.8.0, API 8 features)
          const v = await this.api.version({ signal });
          if (!L.sysSupported(v)) {
            if (!warned) { warned = true; this.log('warn', `Control Center app ${(v && v.appVersion) || ''} has no multi-system API (needs app 0.8.0, features ${L.SYS_FEATURES.join(', ')}): E2 / PixelHue / ATEM / PTZ are off, RS6 works`); }
            if (this.sys) this.applySys(null);
            await this.sleep(30000, signal); continue;
          }
        }
        const S = await this.api.sysSince(rev, 20000, signal);
        if (signal.aborted) break;
        if (this.sysFailures) this.log('info', 'Control Center multi-system API reachable again');
        this.sysFailures = 0; warned = false;
        rev = typeof S.rev === 'number' ? S.rev : rev;
        this.applySys(S);
        if (typeof S.rev !== 'number') await this.sleep(Math.max(100, Number(this.config.poll) || 300), signal);
      } catch (e) {
        if (signal.aborted) break;
        if (++this.sysFailures === 1) this.log('warn', `Control Center multi-system API failed: ${e.message}`);
        rev = -1;
        this.dropHolds(); // the app's dead-man stops a held camera on its own when the keep-alives stop
        if (this.sys) this.applySys(null);
        await this.sleep(Math.max(1000, Number(this.config.poll) || 300), signal);
      }
    }
  }

  applySys(S) {
    // keep local optimistic PTZ values until the app reports the camera again
    this.sys = S;
    const sig = `${X.signature(S)}|${this.label || ''}`;
    if (sig !== this.sysSig) { this.sysSig = sig; this.redefine(); }
    this.setVariableValues(X.variableValues(S, this.ptzCats));
    // module-base 2 refuses a bare checkFeedbacks(): name the E2 / PixelHue / ATEM / PTZ feedbacks
    if (!this.sysFeedbackIds) this.sysFeedbackIds = Object.keys(sysFeedbacks(this));
    if (this.sysFeedbackIds.length) this.checkFeedbacks(...this.sysFeedbackIds);
    this.loadCatalogs();
  }

  // each camera's own command catalog (options and ranges for its series), fetched once per camera series
  loadCatalogs() {
    for (const c of X.cams(this.sys)) {
      const key = `${c.series}|${c.model}`;
      if (this.catKeys[c.id] === key || !c.connected) continue;
      this.catKeys[c.id] = key;
      this.api.ptzCatalog(c.id).then((cat) => { this.ptzCats[c.id] = cat; }).catch((e) => { delete this.catKeys[c.id]; this.log('debug', `PTZ catalog for ${c.id}: ${e.message}`); });
    }
  }

  optimistic(cam, op, value) {
    const c = X.camOf(this.sys, cam); if (c && c.values) c.values[op] = value;
  }

  async runSys(label, fn) {
    if (!this.api) return undefined;
    try { return await fn(); } catch (e) { this.log('error', `${label} failed: ${e.message}`); return undefined; }
  }

  // ---- PTZ hold-to-run: DOWN starts the motion and the keep-alives, UP (ptz_stop) ends both ----
  async ptzHold(axis, cam, send) {
    const id = X.camId(this.sys, cam);
    if (!id) { this.log('warn', 'PTZ: no camera configured in the app'); return; }
    try { await send(id); } catch (e) { this.log('error', `PTZ ${axis} failed: ${e.message}`); return; }
    const h = this.holds.get(id) || { axes: new Set(), timer: null, since: 0 };
    h.axes.add(axis); h.since = Date.now();
    const max = Math.max(1000, Number(this.config.max_hold) || 20000);
    if (!h.timer) {
      h.timer = setInterval(() => {
        if (Date.now() - h.since > max) { this.log('warn', `PTZ ${id}: held for more than ${max} ms, stopping`); this.ptzRelease(id, 'all'); return; }
        this.api.ptz('keepalive', { cam: id }).catch(() => {});
      }, 500);
    }
    this.holds.set(id, h);
  }

  // 0.7.0 knob turn: start a zoom / focus run and stop it `ms` after the last detent (each detent re-arms the stop)
  async ptzPulse(axis, cam, send, ms = 250) {
    const id = X.camId(this.sys, cam);
    if (!id) { this.log('warn', 'PTZ: no camera configured in the app'); return; }
    this.pulses = this.pulses || new Map();
    const key = `${id}|${axis}`; const old = this.pulses.get(key); if (old) clearTimeout(old);
    try { await send(id); } catch (e) { this.log('error', `PTZ ${axis} failed: ${e.message}`); }
    this.pulses.set(key, setTimeout(() => {
      this.pulses.delete(key);
      this.api.ptz('stop', { cam: id, axes: [axis] }).catch((e) => this.log('error', `PTZ stop ${id} failed: ${e.message}`));
    }, Math.max(50, Number(ms) || 250)));
  }

  async ptzRelease(cam, axes = 'all') {
    // "Selected camera" stops every camera this module is holding plus the selected one (the selection may have changed mid-hold)
    const ids = new Set(cam === 'selected' || !cam ? [...this.holds.keys(), X.camId(this.sys, 'selected')].filter(Boolean) : [String(cam)]);
    const list = axes && axes !== 'all' ? [axes] : null;
    await Promise.all([...ids].map(async (id) => {
      const h = this.holds.get(id);
      if (h) { if (list) h.axes.delete(axes); else h.axes.clear(); if (!h.axes.size) { clearInterval(h.timer); this.holds.delete(id); } }
      try { await this.api.ptz('stop', list ? { cam: id, axes: list } : { cam: id }); } catch (e) { this.log('error', `PTZ stop ${id} failed: ${e.message}`); }
    }));
  }

  async ptzReleaseAll() {
    this.dropHolds();
    try { await this.api.ptz('stopAll'); } catch (e) { this.log('error', `PTZ all stop failed: ${e.message}`); }
  }

  dropHolds() { for (const h of this.holds.values()) clearInterval(h.timer); this.holds.clear(); if (this.pulses) { for (const t of this.pulses.values()) clearTimeout(t); this.pulses.clear(); } }

  async releaseHolds() {
    const ids = [...this.holds.keys()]; this.dropHolds();
    if (this.api) await Promise.all(ids.map((id) => this.api.ptz('stop', { cam: id }).catch(() => {})));
  }

  // overhaul P1 (0.16.0): a refused press is no longer silent. Control Center 0.37.0 answers { ok: false, noop: true,
  // reason } for a key with no function or no handler; that and an error go to the log as a warning and to the
  // connection status for a few seconds. refetch: false for deck actions, whose own long-poll redraws the deck (the
  // extra GET /api/state after every press only doubled the traffic).
  async run(label, fn, { refetch = true } = {}) {
    if (!this.api) return;
    try {
      const r = await fn();
      if (r && typeof r === 'object' && r.ok === false) this.refused(label, r.reason || r.error || 'refused by Control Center');
    } catch (e) { this.log('error', `${label} failed: ${e.message}`); this.refused(label, e.message); }
    if (!refetch) return;
    try { this.applyState(await this.api.state()); } catch { /* next update will retry */ }
  }

  refused(label, why) {
    this.lastRefusal = { label, why: String(why || '').slice(0, 160), at: Date.now() };
    this.log('warn', `${label}: ${this.lastRefusal.why}`);
    try { this.updateStatus(InstanceStatus.UnknownWarning, `Last press refused: ${this.lastRefusal.why}`); } catch { /* status is cosmetic */ }
    clearTimeout(this.refusalTimer);
    this.refusalTimer = setTimeout(() => { this.lastRefusal = null; this.ccWarnStatus(); }, 8000);
  }

  // overhaul P1: Control Center's hello answer lists what blocks buttons now (panel LOCK, a PTZ paint lock, a second
  // Control Center connection, an old imported module). Shown as the connection status; the log gets each once.
  ccWarnStatus(list) {
    if (Array.isArray(list)) {
      const fresh = list.filter((w) => !(this.ccWarnings || []).includes(w));
      for (const w of fresh) this.log('warn', `Control Center: ${w}`);
      this.ccWarnings = list;
    }
    if (this.lastRefusal) return;
    const w = this.ccWarnings || [];
    try { if (w.length) this.updateStatus(InstanceStatus.UnknownWarning, w[0]); else if (this.ccWarnedStatus) this.updateStatus(InstanceStatus.Ok); } catch { /* cosmetic */ }
    this.ccWarnedStatus = w.length > 0;
  }

  inputChoices() { return L.inputChoices(this.state); }
  destChoicesAny() { return [{ id: 'any', label: 'Any destination' }, ...this.destChoices()]; }
  inputOpt() { const c = this.inputChoices(); return { type: 'dropdown', id: 'input', label: 'Input', default: c[0].id, choices: c, allowCustom: true, regex: '/^\\d+$/' }; }

  // Preset dropdown built from the app's combined presets; custom numbers still allowed.
  presetOpt() { const c = L.presetChoices(this.state); return { type: 'dropdown', id: 'preset', label: 'Preset', default: c[0].id, choices: c, allowCustom: true, regex: '/^\\d+$/' }; }

  destChoices() {
    const ds = (this.state && this.state.destinations) || [];
    return ds.length ? ds.map((d) => ({ id: d.key, label: `${d.key} ${d.label}` })) : [{ id: 'S1', label: 'S1' }];
  }

  async runCatalog(actionId, options) {
    const systemId = this.wiredSystem();
    if (!systemId) return;
    await this.run(actionId, () => this.api.catalogAction(systemId, actionId, options || {}), { refetch: false });
  }

  // 0.17.0: per wired system. The hub connection (no system id) keeps the old actions.
  async catalogLoop(signal) {
    const systemId = this.wiredSystem();
    let rev = -1;
    let warned = false;
    while (this.running && !signal.aborted && this.wiredSystem() === systemId) {
      try {
        const snap = await this.api.coreSince(rev, 20000, signal);
        if (signal.aborted) break;
        const features = snap && snap.features;
        if (Array.isArray(features) && !features.includes(Cat.FEATURE)) {
          this.catalogMode = false;
          this.updateStatus(InstanceStatus.UnknownWarning, 'Control Center has no actions catalog. This connection needs app 0.40.0.');
          await this.sleep(15000, signal);
          continue;
        }
        if (!snap || !snap.catalog) {
          const version = await this.api.version({ signal });
          if (!(version && Array.isArray(version.features) && version.features.includes(Cat.FEATURE))) {
            this.catalogMode = false;
            this.updateStatus(InstanceStatus.UnknownWarning, 'Control Center has no actions catalog. This connection needs app 0.40.0.');
            await this.sleep(15000, signal);
            continue;
          }
        }
        const catalog = snap && snap.catalog;
        const sys = Cat.systemOf(catalog, systemId);
        if (!sys) {
          this.catalogMode = false;
          this.catalogSystem = null;
          this.updateStatus(InstanceStatus.UnknownWarning, `Control Center has no wired system "${systemId}".`);
          rev = typeof snap.rev === 'number' ? snap.rev : rev;
          await this.sleep(3000, signal);
          continue;
        }
        warned = false;
        rev = typeof snap.rev === 'number' ? snap.rev : rev;
        const sig = JSON.stringify((sys.actions || []).map((a) => a.id)) + '|' + JSON.stringify((sys.variables || []).map((v) => v.id));
        this.catalogValues = Cat.valuesFromSnapshot(snap, systemId, sys);
        const changed = sig !== this.catalogSig || !this.catalogMode;
        this.catalogSystem = sys;
        this.catalogMode = true;
        if (changed) { this.catalogSig = sig; this.redefine(); }
        else {
          this.setVariableValues(this.catalogValues);
          if (this.catalogFeedbackIds.length) this.checkFeedbacks(...this.catalogFeedbackIds);
        }
        this.updateStatus(InstanceStatus.Ok);
      } catch (e) {
        if (signal.aborted) break;
        if (!warned) { warned = true; this.log('warn', `Control Center catalog failed: ${e.message}`); }
        this.updateStatus(InstanceStatus.ConnectionFailure, `Control Center is unreachable (${e.message})`);
        rev = -1;
        await this.sleep(3000, signal);
      }
    }
  }

  // ---------- actions ----------
  actions() {
    if (this.catalogMode && this.catalogSystem) {
      return { ...Cat.bindActions(this.catalogSystem, (id, options) => this.runCatalog(id, options)), ...C.actions(this), ...D.actions(this) };
    }
    return { ...this.rs6Actions(), ...sysActions(this), ...C.actions(this), ...D.actions(this) };
  }

  rs6Actions() {
    return {
      recall_preset: {
        name: 'Recall preset to Preview (combined: Master + per-screen memories + Multiviewer)',
        options: [this.presetOpt()],
        callback: (a) => this.run('Recall', async () => {
          const n = Number(a.options.preset);
          await this.api.recall(n);
          // The app should move the TAKE selection onto this preset's destinations. If it didn't
          // (or the state we can see is still the previous group), set that group explicitly.
          const st = await this.api.state();
          const keys = L.selectionToApply(st, n);
          if (keys) await this.api.setSelection(keys);
        }),
      },
      load_screen_memory: {
        name: 'Load a Screen memory to ONE destination',
        options: [
          { type: 'dropdown', id: 'dest', label: 'Destination', default: this.destChoices()[0].id, choices: this.destChoices(), allowCustom: true, regex: '/^[SAsa]\\d+$/' },
          { type: 'dropdown', id: 'memory', label: 'Screen memory (imported from the RS6)', default: L.memoryChoices(this.state, 'screen')[0].id, choices: L.memoryChoices(this.state, 'screen'), allowCustom: true, regex: '/^\\d+$/' },
          SIDE_TARGET,
        ],
        callback: (a) => this.run('Load Screen memory', () => this.api.loadMemory('screen', a.options.memory, String(a.options.dest).toUpperCase(), a.options.target)),
      },
      load_master_memory: {
        name: 'Load a Master memory',
        options: [
          { type: 'dropdown', id: 'memory', label: 'Master memory (imported from the RS6)', default: L.memoryChoices(this.state, 'master')[0].id, choices: L.memoryChoices(this.state, 'master'), allowCustom: true, regex: '/^\\d+$/' },
          SIDE_TARGET,
        ],
        callback: (a) => this.run('Load Master memory', async () => {
          const slot = Number(a.options.memory);
          const keys = L.masterSelection(this.state, slot);
          await this.api.loadMemory('master', slot, undefined, a.options.target);
          // Preset recall moves the TAKE selection onto that preset's screens. Loading a Master
          // memory by itself does not (app 0.9.0), so set the destination group stored for it.
          if (keys) await this.api.setSelection(keys);
        }),
      },
      load_mv_memory: {
        name: 'Load a Multiviewer memory',
        options: [
          { type: 'dropdown', id: 'mv', label: 'Multiviewer output', default: L.mvChoices(this.state)[0].id, choices: L.mvChoices(this.state), allowCustom: true, regex: '/^[Mm]\\d+$/' },
          { type: 'number', id: 'memory', label: 'Multiviewer memory (1-50)', default: 1, min: 1, max: 50 },
        ],
        callback: (a) => this.run('Load Multiviewer memory', () => this.api.loadMemory('multiviewer', a.options.memory, String(a.options.mv).toUpperCase())),
      },
      refresh_memories: { name: 'Re-import memories from the RS6', options: [], callback: () => this.run('Refresh memories', () => this.api.refreshMemories()) },
      take: { name: 'TAKE (selected destinations)', options: [], callback: () => this.run('Take', () => this.api.take()) },
      cut: { name: 'CUT (selected destinations)', options: [], callback: () => this.run('Cut', () => this.api.cut()) },
      toggle_destination: {
        name: 'Toggle destination',
        options: [{ type: 'dropdown', id: 'dest', label: 'Destination (S<n> screen / A<n> aux)', default: this.destChoices()[0].id, choices: this.destChoices(), allowCustom: true, regex: '/^[SAsa]\\d+$/' }],
        callback: (a) => this.run('Toggle destination', () => this.api.toggleDestination(String(a.options.dest).toUpperCase())),
      },
      auto_take: {
        name: 'Auto take on recall',
        options: [{ type: 'dropdown', id: 'mode', label: 'Mode', default: 'toggle', choices: [{ id: 'toggle', label: 'Toggle' }, { id: 'on', label: 'On' }, { id: 'off', label: 'Off' }] }],
        callback: (a) => this.run('Auto take', () => this.api.autoTake(a.options.mode === 'toggle' ? undefined : a.options.mode === 'on')),
      },
      input_freeze: {
        name: 'Input freeze',
        options: [this.inputOpt(), TRI],
        callback: (a) => this.run('Freeze', () => this.api.freeze(a.options.input, tri(a.options.mode))),
      },
      backup_trigger: {
        name: 'Backup: select primary / backup slot',
        options: [...BACKUP_TARGET, { type: 'dropdown', id: 'slot', label: 'Slot', default: '1', choices: [{ id: 'NONE', label: 'Primary (NONE)' }, { id: '1', label: 'Backup 1' }, { id: '2', label: 'Backup 2' }] }],
        callback: (a) => this.run('Backup', () => this.api.backup(a.options.kind, a.options.id, a.options.slot)),
      },
      backup_mode: {
        name: 'Backup: automatic switching mode',
        options: [...BACKUP_TARGET, { type: 'dropdown', id: 'auto', label: 'Mode', default: 'on', choices: [{ id: 'on', label: 'Automatic' }, { id: 'off', label: 'Manual' }] }],
        callback: (a) => this.run('Backup mode', () => this.api.backupMode(a.options.kind, a.options.id, a.options.auto === 'on')),
      },
      audio_mute: {
        name: 'Audio channel mute',
        options: [...AUDIO_TARGET, TRI],
        callback: (a) => this.run('Audio mute', () => this.api.audioMute(a.options.dir, a.options.id, a.options.channel, tri(a.options.mode))),
      },
    };
  }

  // ---------- feedbacks ----------
  feedbacks() {
    const sys = this.catalogMode ? {} : sysFeedbacks(this);
    this.sysFeedbackIds = Object.keys(sys);
    const cat = this.catalogMode && this.catalogSystem ? Cat.feedbacks(this.catalogSystem, () => this.catalogValues || {}) : {};
    this.catalogFeedbackIds = Object.keys(cat);
    const rs6 = this.catalogMode ? {} : this.rs6Feedbacks();
    return {
      ...rs6, ...sys, ...cat, ...C.feedbacks(this), ...D.feedbacks(this),
      cc_pages_refresh: {
        type: 'boolean', name: 'Generated pages: fill in linked buttons (internal, never shows)',
        description: 'Put on the linked buttons of pages generated by the Control Center app; it makes this connection publish its presets again so those buttons fill in after an import.',
        defaultStyle: {}, options: [],
        // module-base 2 dropped subscribe (and warns about it), so the evaluation does that job: Companion runs it when
        // a button with this feedback appears; republishSoon() folds a burst of them into one publish
        callback: () => { this.republishSoon(); return false; },
      },
    };
  }

  rs6Feedbacks() {
    const presetOpts = [
      this.presetOpt(),
      { type: 'checkbox', id: 'partial', label: 'Also light when only some of its destinations match', default: false },
    ];
    return {
      preset_pvw: {
        type: 'boolean', name: 'Preset on Preview (green tally)', defaultStyle: { bgcolor: L.COLORS.green, color: L.COLORS.white }, options: presetOpts,
        callback: (f) => L.presetTally(this.state, f.options.preset, 'pvw', f.options.partial),
      },
      preset_pgm: {
        type: 'boolean', name: 'Preset on Program (red tally)', defaultStyle: { bgcolor: L.COLORS.red, color: L.COLORS.white }, options: presetOpts,
        callback: (f) => L.presetTally(this.state, f.options.preset, 'pgm', f.options.partial),
      },
      dest_selected: {
        type: 'boolean', name: 'Destination selected', defaultStyle: { bgcolor: L.COLORS.amber, color: L.COLORS.black },
        options: [{ type: 'dropdown', id: 'dest', label: 'Destination', default: this.destChoices()[0].id, choices: this.destChoices(), allowCustom: true }],
        callback: (f) => L.destSelected(this.state, f.options.dest),
      },
      auto_take_on: {
        type: 'boolean', name: 'Auto take is ON', defaultStyle: { bgcolor: L.COLORS.amber, color: L.COLORS.black }, options: [],
        callback: () => !!(this.state && this.state.autoTake),
      },
      device_connected: {
        type: 'boolean', name: 'App connected to the RS6', defaultStyle: { bgcolor: L.COLORS.green, color: L.COLORS.white }, options: [],
        callback: () => !!(this.state && this.state.connected),
      },
      input_pgm: {
        type: 'boolean', name: 'Input on Program (red tally, from the device)', defaultStyle: { bgcolor: L.COLORS.red, color: L.COLORS.white },
        options: [this.inputOpt(), { type: 'dropdown', id: 'dest', label: 'On destination', default: 'any', choices: this.destChoicesAny() }],
        callback: (f) => L.inputTally(this.state, f.options.input, 'pgm', f.options.dest),
      },
      input_pvw: {
        type: 'boolean', name: 'Input on Preview (green tally, from the device)', defaultStyle: { bgcolor: L.COLORS.green, color: L.COLORS.white },
        options: [this.inputOpt(), { type: 'dropdown', id: 'dest', label: 'On destination', default: 'any', choices: this.destChoicesAny() }],
        callback: (f) => L.inputTally(this.state, f.options.input, 'pvw', f.options.dest),
      },
      dest_memory: {
        type: 'boolean', name: 'Destination last Screen memory is X', defaultStyle: { bgcolor: L.COLORS.amber, color: L.COLORS.black },
        options: [
          { type: 'dropdown', id: 'dest', label: 'Destination', default: this.destChoices()[0].id, choices: this.destChoices(), allowCustom: true },
          { type: 'dropdown', id: 'side', label: 'Side', default: 'pgm', choices: [{ id: 'pgm', label: 'Program' }, { id: 'pvw', label: 'Preview' }] },
          { type: 'dropdown', id: 'memory', label: 'Screen memory', default: L.memoryChoices(this.state, 'screen')[0].id, choices: L.memoryChoices(this.state, 'screen'), allowCustom: true, regex: '/^\\d+$/' },
        ],
        callback: (f) => L.destMemoryIs(this.state, f.options.dest, f.options.side, f.options.memory),
      },
      master_memory: {
        type: 'boolean', name: 'Last Master memory is X', defaultStyle: { bgcolor: L.COLORS.amber, color: L.COLORS.black },
        options: [
          { type: 'dropdown', id: 'side', label: 'Side', default: 'pgm', choices: [{ id: 'pgm', label: 'Program' }, { id: 'pvw', label: 'Preview' }] },
          { type: 'dropdown', id: 'memory', label: 'Master memory', default: L.memoryChoices(this.state, 'master')[0].id, choices: L.memoryChoices(this.state, 'master'), allowCustom: true, regex: '/^\\d+$/' },
        ],
        callback: (f) => L.masterIs(this.state, f.options.side, f.options.memory),
      },
      input_frozen: {
        type: 'boolean', name: 'Input frozen', defaultStyle: { bgcolor: L.COLORS.blue, color: L.COLORS.white }, options: [this.inputOpt()],
        callback: (f) => L.inputFrozen(this.state, f.options.input),
      },
      input_problem: {
        type: 'boolean', name: 'Input unavailable / disabled', defaultStyle: { bgcolor: L.COLORS.yellow, color: L.COLORS.black },
        options: [this.inputOpt(), { type: 'dropdown', id: 'what', label: 'Condition', default: 'either', choices: [{ id: 'either', label: 'Unavailable or disabled' }, { id: 'unavailable', label: 'Unavailable (no valid signal)' }, { id: 'disabled', label: 'Disabled' }] }],
        callback: (f) => L.inputProblem(this.state, f.options.input, f.options.what),
      },
      backup_active: {
        type: 'boolean', name: 'Backup active', defaultStyle: { bgcolor: L.COLORS.amber, color: L.COLORS.black },
        options: [...BACKUP_TARGET, { type: 'dropdown', id: 'slot', label: 'Slot', default: 'any', choices: [{ id: 'any', label: 'Any backup slot (1 or 2)' }, { id: '1', label: 'Backup 1' }, { id: '2', label: 'Backup 2' }, { id: 'NONE', label: 'Primary (NONE)' }] }],
        callback: (f) => L.backupActive(this.state, f.options.kind, f.options.id, f.options.slot),
      },
      audio_muted: {
        type: 'boolean', name: 'Audio channel muted', defaultStyle: { bgcolor: L.COLORS.red, color: L.COLORS.white }, options: AUDIO_TARGET,
        callback: (f) => L.audioMuted(this.state, f.options.dir, f.options.id, f.options.channel),
      },
    };
  }
}

// module-base 2.x has no runEntrypoint: Companion imports this file and takes the default export (the class)
// plus its UpgradeScripts. Base 1.x (and the test stubs) still provide runEntrypoint, so call it only when present.
module.exports = ControlCenterInstance;
module.exports.UpgradeScripts = UpgradeScripts;
// TourBox combinations. Companion owns the surface. These rules are the same ones the fork runs.
module.exports.tourboxChords = Chords;
if (typeof runEntrypoint === 'function') runEntrypoint(ControlCenterInstance, UpgradeScripts);
