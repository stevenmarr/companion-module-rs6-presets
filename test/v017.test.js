'use strict';
// 0.17.0: a connection with a wired system id builds its actions from the catalog
// response. The list is not hard-coded, and the new presets are not deck-slot presses.
const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');
const { mockApp } = require('./mock-app');

function stubBase() {
  class InstanceBase {
    constructor() { this.calls = { status: [], vars: {}, varDefs: [], presets: {}, actions: {}, feedbacks: {}, logs: [] }; }
    updateStatus(s, m) { this.calls.status.push([s, m]); }
    setVariableDefinitions(d) { this.calls.varDefs = d; }
    setVariableValues(v) { Object.assign(this.calls.vars, v); }
    setPresetDefinitions(structure, presets) { this.calls.presetStructure = structure; this.calls.presets = presets || structure; }
    setActionDefinitions(a) { this.calls.actions = a; }
    setFeedbackDefinitions(f) { this.calls.feedbacks = f; }
    checkFeedbacks() {}
    log(l, m) { this.calls.logs.push([l, m]); }
  }
  return {
    exports: {
      InstanceBase,
      InstanceStatus: { Ok: 'ok', Connecting: 'connecting', ConnectionFailure: 'connection_failure', BadConfig: 'bad_config', UnknownWarning: 'unknown_warning' },
      Regex: { HOSTNAME: '/.*/' },
      runEntrypoint: () => {},
    },
  };
}

const catalog = {
  version: 1,
  systems: [{
    id: 'atem',
    name: 'ATEM 1',
    type: 'atem',
    group: 'production switcher',
    connected: true,
    actions: [
      { id: 'cut', label: 'Cut', options: [{ id: 'me', type: 'dropdown', label: 'M/E', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }] },
      { id: 'style', label: 'Transition type', options: [{ id: 'style', type: 'dropdown', label: 'Type', default: 'MIX', choices: [{ id: 'MIX', label: 'MIX' }, { id: 'WIPE', label: 'WIPE' }] }, { id: 'me', type: 'dropdown', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }] },
      { id: 'transitionRateUp', label: 'Transition rate up', encoder: true, options: [{ id: 'me', type: 'number', default: 1 }, { id: 'delta', type: 'number', default: 1 }] },
      { id: 'wipePattern', label: 'Wipe pattern', options: [{ id: 'pattern', type: 'number', default: 0 }, { id: 'me', type: 'number', default: 1 }] },
    ],
    variables: [{ id: 'me1.transition', label: 'ME1 transition', value: 'WIPE 30f' }],
    feedbacks: [{ id: 'me1.onAir', label: 'ME1 transition running', variable: 'me1.transition', value: false }],
  }],
};

test('wired system actions, the WIPE 30f variable, and the rate-up press come from the catalog', async () => {
  const posts = [];
  let rev = 1;
  const srv = mockApp((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const url = req.url.split('?')[0];
      // The app holds GET /api/core?since= until the revision moves. Do the same
      // so the catalog loop waits instead of requesting again immediately.
      if (req.method === 'GET' && url === '/api/core' && req.url.includes('since=')) {
        const keep = () => { try { res.end(); } catch { /* already closed */ } };
        req.on('close', keep);
        return;
      }
      if (req.method === 'POST') posts.push({ url, body: body ? JSON.parse(body) : {} });
      let json = {};
      if (url === '/api/state') json = { appVersion: '0.40.0', apiVersion: 9, connected: true, rev: 1, presets: [], destinations: [] };
      else if (url === '/api/version') json = { appVersion: '0.40.0', apiVersion: 9, features: ['actionsCatalog'] };
      else if (url === '/api/core') json = { rev, catalog, variables: { 'atem.me1.transition': 'WIPE 30f' } };
      else if (url.startsWith('/api/core/catalog/')) json = { ok: true };
      else if (url.startsWith('/api/companion/')) json = { rev: '0', buttons: [], surfaces: [] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const mainPath = require.resolve('../src/main.js');
  delete require.cache[mainPath];
  let Captured = null;
  const stub = stubBase();
  stub.exports.runEntrypoint = (C) => { Captured = C; };
  const orig = Module._load;
  Module._load = function (request, ...rest) {
    return request === '@companion-module/base' ? stub.exports : orig.call(this, request, ...rest);
  };
  try { require('../src/main.js'); } finally { Module._load = orig; }
  const inst = new Captured();
  try {
    const fields = inst.getConfigFields();
    assert.equal(fields.find((f) => f.id === 'system').default, '');
    assert.equal(fields.find((f) => f.id === 'host').id, 'host', 'the app address is still one host field');
    await inst.init({ host: '127.0.0.1', port: srv.address().port, system: 'atem', updates: 'poll', poll: 200 });
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(inst.calls.actions.cat_cut, 'cut comes from the catalog');
    assert.ok(inst.calls.actions.cat_transitionRateUp);
    assert.ok(inst.calls.actions.cat_wipePattern);
    assert.ok(inst.calls.actions.cat_style);
    assert.ok(inst.calls.actions.cc_deck_key, 'existing deck press actions stay defined');
    assert.equal(inst.calls.actions.atem_cut, undefined, 'the hard-coded ATEM list is not this connection');
    assert.equal(inst.calls.vars.me1_transition, 'WIPE 30f');
    const presets = inst.calls.presets;
    const texts = JSON.stringify(presets);
    assert.equal(texts.includes('cc_deck_key'), false);
    assert.equal(texts.includes('cc_deck_dial'), false);
    assert.ok(presets.cat_style_me2 || presets.cat_style_me1 || Object.keys(presets).some((id) => id.startsWith('cat_style')));
    await inst.calls.actions.cat_transitionRateUp.callback({ options: { me: 1, delta: 1 } });
    assert.equal(posts.some((p) => p.url === '/api/core/catalog/atem/transitionRateUp' && p.body.me === 1), true);
    await inst.calls.actions.cat_style.callback({ options: { style: 'WIPE', me: 2 } });
    assert.equal(posts.some((p) => p.url === '/api/core/catalog/atem/style' && p.body.style === 'WIPE' && p.body.me === 2), true);
  } finally {
    await inst.destroy();
    await new Promise((r) => srv.close(r));
  }
});
