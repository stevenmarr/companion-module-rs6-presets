'use strict';
// 0.17.0: one wired system, read from Control Center's catalog.
// GET /api/core/catalog is the list. This file does not name RS6, E2, PixelHue, ATEM or PTZ.
// Presets are these actions. They are not cc_deck_key or cc_deck_dial presses.

const FEATURE = 'actionsCatalog';

function variableId(id) {
  return String(id || '').replace(/[^A-Za-z0-9_]/g, '_');
}

function optionOf(opt) {
  if (!opt || !opt.id) return null;
  if (opt.type === 'dropdown' && Array.isArray(opt.choices) && opt.choices.length) {
    const choices = opt.choices.map((c) => ({ id: c.id, label: String(c.label) }));
    const fallback = choices[0].id;
    return {
      type: 'dropdown',
      id: opt.id,
      label: opt.label || opt.id,
      default: opt.default == null ? fallback : opt.default,
      choices,
    };
  }
  if (opt.type === 'number') {
    const row = {
      type: 'number',
      id: opt.id,
      label: opt.label || opt.id,
      default: opt.default == null ? 0 : Number(opt.default),
      min: opt.min == null ? -100000 : Number(opt.min),
      max: opt.max == null ? 100000 : Number(opt.max),
    };
    return row;
  }
  return {
    type: 'textinput',
    id: opt.id,
    label: opt.label || opt.id,
    default: opt.default == null ? '' : String(opt.default),
  };
}

function systemOf(catalog, systemId) {
  const id = String(systemId || '').trim();
  if (!id) return null;
  return ((catalog && catalog.systems) || []).find((s) => s && s.id === id) || null;
}

function actionId(id) {
  return `cat_${id}`;
}

function meChoices(action) {
  const me = (action.options || []).find((o) => o && o.id === 'me' && Array.isArray(o.choices) && o.choices.length);
  return me ? me.choices : [null];
}

function optionsFor(action, overrides) {
  const out = {};
  for (const opt of action.options || []) {
    if (!opt || !opt.id) continue;
    if (overrides && Object.prototype.hasOwnProperty.call(overrides, opt.id)) out[opt.id] = overrides[opt.id];
    else out[opt.id] = opt.default;
  }
  return out;
}

function bindActions(system, run) {
  const out = {};
  for (const action of (system && system.actions) || []) {
    if (!action || !action.id) continue;
    const id = action.id;
    out[actionId(id)] = {
      name: action.label || id,
      description: action.description || action.label || id,
      options: (action.options || []).map(optionOf).filter(Boolean),
      callback: (event) => run(id, (event && event.options) || {}),
    };
  }
  return out;
}

function variableDefinitions(system) {
  return ((system && system.variables) || [])
    .filter((v) => v && v.id)
    .map((v) => ({ variableId: variableId(v.id), name: v.label || v.id }));
}

function variableValues(system) {
  const out = {};
  for (const v of (system && system.variables) || []) {
    if (!v || !v.id) continue;
    out[variableId(v.id)] = v.value == null ? '' : v.value;
  }
  return out;
}

function valuesFromSnapshot(snapshot, systemId, system) {
  const flat = (snapshot && snapshot.variables) || {};
  const prefix = `${systemId}.`;
  const byId = {};
  for (const [key, value] of Object.entries(flat)) {
    if (key.startsWith(prefix)) byId[key.slice(prefix.length)] = value;
  }
  const merged = system ? { ...system, variables: (system.variables || []).map((v) => ({ ...v })) } : { variables: [] };
  const seen = new Set(merged.variables.map((v) => v.id));
  for (const v of merged.variables) {
    if (Object.prototype.hasOwnProperty.call(byId, v.id)) v.value = byId[v.id];
  }
  for (const [id, value] of Object.entries(byId)) {
    if (!seen.has(id)) merged.variables.push({ id, label: id, value });
  }
  return variableValues(merged);
}

function feedbacks(system, readValues) {
  const out = {};
  const values = () => (typeof readValues === 'function' ? readValues() : readValues) || {};
  for (const v of (system && system.variables) || []) {
    if (!v || !v.id) continue;
    const vid = variableId(v.id);
    out[`cat_var_${vid}`] = {
      type: 'advanced',
      name: v.label || v.id,
      description: `Live ${v.label || v.id}, read back from Control Center`,
      options: [],
      callback: () => {
        const value = values()[vid];
        return { text: value == null || value === '' ? '' : String(value) };
      },
    };
  }
  for (const f of (system && system.feedbacks) || []) {
    if (!f || !f.id) continue;
    const source = f.variable || f.id;
    const vid = variableId(source);
    const fid = `cat_fb_${variableId(f.id)}`;
    if (out[fid]) continue;
    out[fid] = {
      type: 'advanced',
      name: f.label || f.id,
      description: f.label || f.id,
      options: [],
      callback: () => {
        const value = values()[vid];
        const on = value === true || value === 'true' || value === 1;
        return on
          ? { bgcolor: 0xc0392b, color: 0xffffff, text: f.label || String(value) }
          : { text: value == null ? '' : String(value) };
      },
    };
  }
  return out;
}

function liveVariableId(system, action, me) {
  const vars = new Set(((system && system.variables) || []).map((v) => v && v.id));
  const n = me == null ? 1 : me;
  if (/^(transition|style)/.test(action.id) && vars.has(`me${n}.transition`)) return `me${n}.transition`;
  if (/^wipe/.test(action.id) && vars.has(`me${n}.wipe`)) return `me${n}.wipe`;
  return null;
}

function presetFor(system, action, meChoice, byId) {
  const me = meChoice ? meChoice.id : null;
  const overrides = me == null ? {} : { me };
  const base = action.id.replace(/(Up|Down)$/, '');
  const up = byId.get(`${base}Up`) || (action.id.endsWith('Up') ? action : null);
  const down = byId.get(`${base}Down`) || (action.id.endsWith('Down') ? action : null);
  const rotary = !!(action.encoder && up && down && up !== down);
  const shown = rotary ? byId.get(base) || action : action;
  const name = meChoice ? `${meChoice.label} ${shown.label || shown.id}` : shown.label || shown.id;
  const live = liveVariableId(system, shown, me);
  const steps = rotary
    ? [{
      down: [],
      up: [],
      rotate_left: [{ actionId: actionId(down.id), options: optionsFor(down, { ...overrides, delta: down.options && down.options.some((o) => o.id === 'delta') ? 1 : undefined }) }],
      rotate_right: [{ actionId: actionId(up.id), options: optionsFor(up, { ...overrides, delta: up.options && up.options.some((o) => o.id === 'delta') ? 1 : undefined }) }],
    }]
    : [{ down: [{ actionId: actionId(action.id), options: optionsFor(action, overrides) }], up: [] }];
  const preset = {
    type: 'button',
    category: `Control Center: ${system.group || 'other'}`,
    name,
    style: { text: name, size: 'auto', color: 0xffffff, bgcolor: 0x141820 },
    steps,
    feedbacks: live ? [{ feedbackId: `cat_var_${variableId(live)}`, options: {} }] : [],
  };
  if (rotary) preset.options = { rotaryActions: true };
  return { id: `cat_${shown.id}${me == null ? '' : `_me${me}`}`, preset };
}

function presets(system) {
  const out = {};
  const actions = (system && system.actions) || [];
  const byId = new Map(actions.filter((a) => a && a.id).map((a) => [a.id, a]));
  const skip = new Set();
  for (const action of actions) {
    if (!action || !action.id) continue;
    if (/(Up|Down)$/.test(action.id) && byId.has(action.id.replace(/(Up|Down)$/, ''))) {
      skip.add(action.id);
    }
  }
  for (const action of actions) {
    if (!action || !action.id || skip.has(action.id)) continue;
    if (/(Up|Down)$/.test(action.id)) continue;
    for (const choice of meChoices(action)) {
      const built = presetFor(system, action, choice, byId);
      out[built.id] = built.preset;
      if (!action.encoder) {
        const up = byId.get(`${action.id}Up`);
        const down = byId.get(`${action.id}Down`);
        if (up && down && (up.encoder || down.encoder)) {
          const knob = presetFor(system, { ...action, encoder: true, id: action.id, label: `${action.label || action.id} encoder` }, choice, byId);
          knob.id = `cat_${action.id}_knob${choice ? `_me${choice.id}` : ''}`;
          knob.preset.name = choice ? `${choice.label} ${action.label || action.id} encoder` : `${action.label || action.id} encoder`;
          out[knob.id] = knob.preset;
        }
      }
    }
  }
  return out;
}

function usesDeckPress(preset) {
  const steps = (preset && preset.steps) || [];
  for (const step of steps) {
    for (const set of Object.values(step || {})) {
      if (!Array.isArray(set)) continue;
      for (const action of set) {
        if (action && (action.actionId === 'cc_deck_key' || action.actionId === 'cc_deck_dial')) return true;
      }
    }
  }
  return false;
}

module.exports = {
  FEATURE,
  variableId,
  optionOf,
  systemOf,
  actionId,
  bindActions,
  variableDefinitions,
  variableValues,
  valuesFromSnapshot,
  feedbacks,
  presets,
  usesDeckPress,
};
