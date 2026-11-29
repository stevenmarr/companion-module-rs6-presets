'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveSlot, releaseAction, applyEvent, emptyState } = require('../src/tourbox-chords');

const slots = [
  { control: 'knob', event: 'rotate-right', held: [], action: { id: 'zoom' } },
  { control: 'knob', event: 'rotate-right', held: ['side'], action: { id: 'focus' } },
  { control: 'knob', event: 'rotate-right', held: ['side', 'top'], action: { id: 'iris' } },
  { control: 'knob', event: 'rotate-left', held: ['side'], action: { id: 'focus-out' } },
  { control: 'side', event: 'press', held: [], action: { id: 'side' } },
];

test('the longest held combination wins, and rotate-left is not stolen', () => {
  assert.equal(resolveSlot(slots, 'knob', 'rotate-right', []).action.id, 'zoom');
  assert.equal(resolveSlot(slots, 'knob', 'rotate-right', ['side']).action.id, 'focus');
  assert.equal(resolveSlot(slots, 'knob', 'rotate-right', ['top', 'side']).action.id, 'iris');
  assert.equal(resolveSlot(slots, 'knob', 'rotate-left', ['side']).action.id, 'focus-out');
});

test('a modifier does not also fire on release unless also fire on tap is set', () => {
  assert.equal(releaseAction(slots, 'side', [], [slots[1]]), null);
  assert.equal(releaseAction(slots, 'side', [], []).action.id, 'side');
  const tap = [{ ...slots[4], alsoFireOnTap: true }];
  assert.equal(releaseAction(tap, 'side', [], [slots[1]]).action.id, 'side');
});

test('side plus knob runs the combination, and releasing side does not run side', () => {
  let state = emptyState();
  let step = applyEvent(state, slots, { kind: 'press', control: 'side', held: [] });
  assert.equal(step.run, null);
  state = step.state;
  step = applyEvent(state, slots, { kind: 'turn', control: 'knob', ticks: 1, held: ['side'] });
  assert.equal(step.run.action.id, 'focus');
  state = step.state;
  step = applyEvent(state, slots, { kind: 'release', control: 'side', held: [] });
  assert.equal(step.run, null);
});
