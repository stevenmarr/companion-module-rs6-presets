'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const Cat = require('../src/catalog');

const atem = {
  id: 'atem',
  name: 'ATEM 1',
  type: 'atem',
  group: 'production switcher',
  actions: [
    { id: 'cut', label: 'Cut', options: [{ id: 'me', type: 'dropdown', label: 'M/E', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }] },
    { id: 'transitionRate', label: 'Transition rate', encoder: true, options: [{ id: 'rate', type: 'number', label: 'Frames', default: 30 }, { id: 'me', type: 'dropdown', label: 'M/E', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }] },
    { id: 'transitionRateUp', label: 'Transition rate up', encoder: true, options: [{ id: 'me', type: 'dropdown', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }, { id: 'delta', type: 'number', default: 1 }] },
    { id: 'transitionRateDown', label: 'Transition rate down', encoder: true, options: [{ id: 'me', type: 'dropdown', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }, { id: 'delta', type: 'number', default: 1 }] },
    { id: 'wipePattern', label: 'Wipe pattern', options: [{ id: 'pattern', type: 'number', default: 0 }, { id: 'me', type: 'dropdown', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }] },
    { id: 'style', label: 'Transition type', options: [{ id: 'style', type: 'textinput', default: 'MIX' }, { id: 'me', type: 'dropdown', default: 1, choices: [{ id: 1, label: 'ME1' }, { id: 2, label: 'ME2' }] }] },
  ],
  variables: [
    { id: 'me1.transition', label: 'ME1 transition', value: 'WIPE 30f' },
    { id: 'me2.transition', label: 'ME2 transition', value: 'MIX 15f' },
    { id: 'me1.wipe', label: 'ME1 wipe pattern', value: 4 },
  ],
  feedbacks: [{ id: 'me1.onAir', label: 'ME1 transition running', variable: 'me1.transition', value: false }],
};

test('a system connection is built from the catalog, not from a hard-coded system list or a deck press', () => {
  const found = Cat.systemOf({ version: 1, systems: [atem, { id: 'cam', type: 'ptz', group: 'camera', actions: [] }] }, 'atem');
  assert.equal(found.name, 'ATEM 1');
  assert.equal(Cat.systemOf({ systems: [atem] }, 'e2'), null);
  const ran = [];
  const actions = Cat.bindActions(found, (id, options) => ran.push([id, options]));
  assert.ok(actions.cat_cut);
  assert.ok(actions.cat_transitionRate);
  assert.ok(actions.cat_wipePattern);
  assert.ok(actions.cat_style);
  assert.equal(actions.cc_deck_key, undefined);
  actions.cat_style.callback({ options: { style: 'WIPE', me: 2 } });
  assert.deepEqual(ran, [['style', { style: 'WIPE', me: 2 }]]);
  const presets = Cat.presets(found);
  for (const preset of Object.values(presets)) assert.equal(Cat.usesDeckPress(preset), false);
  const me1 = presets.cat_transitionRate_me1;
  assert.equal(me1.category, 'Control Center: production switcher');
  assert.equal(me1.options.rotaryActions, true);
  assert.equal(me1.steps[0].rotate_left[0].actionId, 'cat_transitionRateDown');
  assert.equal(me1.steps[0].rotate_left[0].options.me, 1);
  assert.equal(me1.steps[0].rotate_right[0].options.me, 1);
  assert.equal(me1.feedbacks[0].feedbackId, 'cat_var_me1_transition');
  assert.equal(presets.cat_transitionRate_me2.steps[0].rotate_right[0].options.me, 2);
  assert.equal(presets.cat_transitionRateUp_me1, undefined, 'up and down are the encoder, not their own preset');
  assert.equal(presets.cat_style_me2.steps[0].down[0].options.style, 'MIX');
  assert.equal(presets.cat_style_me2.steps[0].down[0].options.me, 2);
  const fbs = Cat.feedbacks(found, () => Cat.variableValues(found));
  assert.equal(fbs.cat_var_me1_transition.callback().text, 'WIPE 30f');
});

test('snapshot variables for one system overwrite the catalog values', () => {
  const values = Cat.valuesFromSnapshot({
    variables: { 'atem.me1.transition': 'WIPE 33f', 'atem.me2.transition': 'WIPE 26f', 'ptz.iris': 40 },
  }, 'atem', atem);
  assert.equal(values.me1_transition, 'WIPE 33f');
  assert.equal(values.me2_transition, 'WIPE 26f');
  assert.equal(values.iris, undefined);
});
