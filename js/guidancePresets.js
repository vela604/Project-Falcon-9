// ============================================================================
// guidancePresets.js — storage layer for user-authored guidance presets.
//
// SCOPE:
//   - CRUD over localStorage-backed user presets
//   - Strict validator (full-parity against a reference schema) for Apply /
//     Paste / Import-from-tester paths
//   - Lenient validator (missing / invalid → reference fallback) for the
//     full-backup restore path only
//   - Path helpers for nested access (used by the Important-fields UI)
//   - Full-backup export / import (single JSON with all user presets)
//
// WHAT THIS FILE DOES NOT DO:
//   - Any DOM / UI. That lives in controls.js (sim panel) and the presets
//     page script.
//   - Any worker communication. Preset selection is a purely local
//     operation — the caller resolves a preset to its `constants` bag and
//     hands that to Guidance.applyGuideConfig via the worker bridge.
//   - Any default-preset definition. Those are code-resident in
//     guideConfigDefaults.js and NEVER live in localStorage.
// ============================================================================

const GUIDANCE_PRESETS_KEY = 'rocketSim.guidancePresets.v1';

// One-time migration — legacy 'landbackV1' preset records remapped to
// 'orbitalMissionGNCV1'. Runs every load (fast no-op if no legacy records
// present); reads/writes raw localStorage directly so it works before any
// loadUserPresets call.
(function _migrateLegacyGuideNames() {
  try {
    const raw = localStorage.getItem(GUIDANCE_PRESETS_KEY);
    if (!raw) return;
    const list = JSON.parse(raw);
    if (!Array.isArray(list)) return;
    let changed = false;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      if (!p) continue;
      if (p.guideName === 'landbackV1') { p.guideName = 'orbitalMissionGNCV1'; changed = true; }
      if (p.id === 'default:landbackV1') { p.id = 'default:orbitalMissionGNCV1'; changed = true; }
      if (typeof p.id === 'string' && p.id.indexOf('landbackV1-') === 0) {
        p.id = 'orbitalMissionGNCV1-' + p.id.slice('landbackV1-'.length);
        changed = true;
      }
    }
    if (changed) {
      localStorage.setItem(GUIDANCE_PRESETS_KEY, JSON.stringify(list));
      console.log('[guidancePresets] migrated legacy presets landbackV1 \u2192 orbitalMissionGNCV1');
    }
  } catch (e) {
    console.warn('[guidancePresets] preset migration failed:', e);
  }
})();

// ---------------------------------------------------------------------------
// Storage primitives
//
// Safety rules (so a bad write can never silently destroy the preset list):
//   - saveUserPresets() returns false on failure AND records the reason
//     (getPresetStorageError()). Callers must treat false as "not saved".
//   - If the stored JSON is unreadable it is moved to ...corrupt before the
//     next write instead of being overwritten.
//   - Every successful write keeps the previous list at ...prev, so the last
//     change (import, delete, edit) can be undone with restorePresetSnapshot().
// ---------------------------------------------------------------------------
const GUIDANCE_PRESETS_PREV_KEY    = GUIDANCE_PRESETS_KEY + '.prev';
const GUIDANCE_PRESETS_CORRUPT_KEY = GUIDANCE_PRESETS_KEY + '.corrupt';
let _presetStorageError = null;

function getPresetStorageError() { return _presetStorageError; }

function _sanitizePresetList(parsed) {
  if (!Array.isArray(parsed)) return [];
  const out = [];
  const seen = new Set();
  for (const p of parsed) {
    if (!p || typeof p !== 'object' || Array.isArray(p)) continue;
    if (typeof p.guideName !== 'string' || !p.guideName) continue;
    if (typeof p.id !== 'string' || !p.id || seen.has(p.id)) p.id = genPresetId();
    seen.add(p.id);
    if (typeof p.name !== 'string' || !p.name.trim()) p.name = 'Unnamed Preset';
    if (!p.constants || typeof p.constants !== 'object' || Array.isArray(p.constants)) p.constants = {};
    if (!Array.isArray(p.tags)) p.tags = [];
    if (typeof p.description !== 'string') p.description = '';
    p.isDefault = false;
    out.push(p);
  }
  return out;
}

function loadUserPresets() {
  let raw = null;
  try {
    raw = localStorage.getItem(GUIDANCE_PRESETS_KEY);
    if (!raw) return [];
    return _sanitizePresetList(JSON.parse(raw));
  } catch (e) {
    console.warn('[guidancePresets] load failed - returning empty', e);
    // Keep the unreadable text so it is not lost when the list is rewritten.
    try { if (raw) localStorage.setItem(GUIDANCE_PRESETS_CORRUPT_KEY, raw); } catch (_) {}
    _presetStorageError = 'Stored presets were unreadable (a copy was kept under "' + GUIDANCE_PRESETS_CORRUPT_KEY + '").';
    return [];
  }
}

function saveUserPresets(list) {
  let prevRaw = null;
  try { prevRaw = localStorage.getItem(GUIDANCE_PRESETS_KEY); } catch (_) {}
  const text = JSON.stringify(list);
  try {
    localStorage.setItem(GUIDANCE_PRESETS_KEY, text);
  } catch (e) {
    // Quota? Drop the undo copy and retry once before giving up.
    try {
      localStorage.removeItem(GUIDANCE_PRESETS_PREV_KEY);
      localStorage.setItem(GUIDANCE_PRESETS_KEY, text);
    } catch (e2) {
      console.error('[guidancePresets] save failed', e2);
      _presetStorageError = 'Browser storage refused the write (' + (e2 && e2.name ? e2.name : 'error') +
        '). Storage may be full or blocked (private mode).';
      return false;
    }
  }
  if (prevRaw && prevRaw !== text) {
    try { localStorage.setItem(GUIDANCE_PRESETS_PREV_KEY, prevRaw); } catch (_) {}
  }
  _presetStorageError = null;
  return true;
}

// Undo the most recent write (import / edit / delete). Calling it again redoes.
function restorePresetSnapshot() {
  try {
    const prev = localStorage.getItem(GUIDANCE_PRESETS_PREV_KEY);
    if (!prev) return { ok: false, error: 'Nothing to undo.' };
    const list = _sanitizePresetList(JSON.parse(prev));
    if (!saveUserPresets(list)) return { ok: false, error: _presetStorageError || 'Restore failed.' };
    return { ok: true, count: list.length };
  } catch (e) {
    return { ok: false, error: 'Snapshot unreadable: ' + e.message };
  }
}

function hasPresetSnapshot() {
  try { return !!localStorage.getItem(GUIDANCE_PRESETS_PREV_KEY); } catch (_) { return false; }
}

function genPresetId() {
  return 'preset_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// True when a user preset with this name already exists for the guide.
// Used by the Save flows to give a clear message instead of silent duplicates.
function isPresetNameTaken(guideName, name, exceptId) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return false;
  return loadUserPresets().some(p =>
    p.guideName === guideName && p.id !== exceptId &&
    String(p.name || '').trim().toLowerCase() === n);
}

// ---------------------------------------------------------------------------
// CRUD
// ---------------------------------------------------------------------------
function getUserPreset(id) {
  return loadUserPresets().find(p => p.id === id) || null;
}

function getUserPresetsForGuide(guideName) {
  return loadUserPresets().filter(p => p.guideName === guideName);
}

// Presets for a guide that are applicable to a specific stack TYPE
// (stack.sequence). Legacy presets without a stackType are still returned
// (backward compat). Sorted default-first, then user insertion order.
function getPresetsForGuideAndStack(guideName, stackType) {
  const all = getAllPresetsForGuide(guideName);
  return all.filter(p => !p.stackType || p.stackType === stackType);
}

// Union of default + user presets for a given guide. Default always first.
// Order within each group is insertion order (default = single, user = chronological).
function getAllPresetsForGuide(guideName) {
  const defs = (typeof getAllDefaultPresetsForGuide === 'function')
    ? getAllDefaultPresetsForGuide(guideName)
    : (getGuideDefaultPreset(guideName) ? [getGuideDefaultPreset(guideName)] : []);
  const user = getUserPresetsForGuide(guideName);
  return [...defs, ...user];
}

// Resolve any preset id (default or user). Returns null if not found.
function getPresetById(id) {
  if (!id) return null;
  if (id.startsWith('default:')) {
    const guideName = id.slice('default:'.length);
    return getGuideDefaultPreset(guideName);
  }
  return getUserPreset(id);
}

function addUserPreset(data) {
  const list = loadUserPresets();
  const now = Date.now();
  const rec = {
  id: genPresetId(),
  name: (data && data.name ? String(data.name).trim() : '') || 'Unnamed Preset',
  description: (data && data.description ? String(data.description).trim() : '') || '',
  guideName: (data && data.guideName) || '',
  stackId: (data && data.stackId) || '',
  stackName: (data && data.stackName) || '',
  // Stack TYPE (the stack's `sequence`) — this preset only applies on
  // stacks of matching type. Empty = legacy preset (any stack, tolerated).
  stackType: (data && typeof data.stackType === 'string') ? data.stackType : '',
  tags: Array.isArray(data && data.tags) ? data.tags.map(String) : [],
  // Optional metadata — not part of constants, purely display/annotation.
  // null when unspecified so it stays out of the presets page display.
  mecoTimeS: (data && Number.isFinite(data.mecoTimeS)) ?
  data.mecoTimeS : null,
  payloadDeployTimeS: (data && Number.isFinite(data.payloadDeployTimeS)) ?
  data.payloadDeployTimeS : null,
  constants: normalizeConstantsForStorage(data && data.guideName, data && data.constants),
  createdAt: now,
  updatedAt: now,
  isDefault: false,
};
  if (!rec.guideName) {
    console.warn('[guidancePresets] addUserPreset: missing guideName, refusing');
    return null;
  }
  list.push(rec);
  if (!saveUserPresets(list)) return null;   // reason: getPresetStorageError()
  return rec;
}

function updateUserPreset(id, patch) {
  const list = loadUserPresets();
  const idx = list.findIndex(p => p.id === id);
  if (idx < 0) return null;
  const merged = { ...list[idx], ...patch, id, isDefault: false, updatedAt: Date.now() };
  // Constants deep-copied so caller's object can't be mutated later

if (typeof patch.stackType === 'string') merged.stackType = patch.stackType;
  if (patch.constants) {
    merged.constants = normalizeConstantsForStorage(merged.guideName, patch.constants);
  }
  list[idx] = merged;
  if (!saveUserPresets(list)) return null;
  return merged;
}

function deleteUserPreset(id) {
  const list = loadUserPresets();
  const tgt = list.find(p => p.id === id);
  if (!tgt) return false;
  if (tgt.isDefault) {
    console.warn('[guidancePresets] refusing to delete a default preset');
    return false;
  }
  return saveUserPresets(list.filter(p => p.id !== id));
}

// Create a "(copy)" of any preset (default or user). Name auto-suffixed;
// if a copy of that name already exists, appends a numeric index.
function duplicatePreset(id) {
  const src = getPresetById(id);
  if (!src) return null;
  const baseName = src.name.replace(/\s*\(\d*\)?\s*$/, '').trim() + ' (copy)';
  const list = loadUserPresets();
  let finalName = baseName;
  let n = 1;
  while (list.some(p => p.name === finalName)) {
    n++;
    finalName = baseName.replace('(copy)', `(copy ${n})`);
  }
  return addUserPreset({
    name: finalName,
    description: src.description,
    guideName: src.guideName,
    stackId: src.stackId,
    stackName: src.stackName,
    stackType: src.stackType,
    mecoTimeS: src.mecoTimeS,
    payloadDeployTimeS: src.payloadDeployTimeS,
    tags: [...(src.tags || [])],
    constants: src.constants,
  });
}

// ---------------------------------------------------------------------------
// Path helpers — dot notation for nested keys.
//   getByPath(obj, 'ASCENT.PUSH_T_S')   → obj.ASCENT.PUSH_T_S
//   getByPath(obj, 'MECO_APOGEE_KM')    → obj.MECO_APOGEE_KM
// ---------------------------------------------------------------------------
function getByPath(obj, path) {
  if (!obj || !path) return undefined;
  const parts = path.split('.');
  let cur = obj;
  for (const k of parts) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = cur[k];
  }
  return cur;
}

function setByPath(obj, path, value) {
  if (!obj || !path) return false;
  const parts = path.split('.');
  let cur = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const k = parts[i];
    if (cur[k] == null || typeof cur[k] !== 'object') cur[k] = {};
    cur = cur[k];
  }
  cur[parts[parts.length - 1]] = value;
  return true;
}

// ---------------------------------------------------------------------------
// Type inference — a leaf's expected type is derived from the reference
// value, NOT from the key name. Handles the case (noted during Step 1)
// where a config contains non-number leaves, e.g.
// FAIRING_OPEN_ENABLED: true.
// ---------------------------------------------------------------------------
function _leafTypeOf(v) {
  if (v === undefined)        return 'undefined';
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'string')  return 'string';
  if (typeof v === 'number')  return 'number';
  if (v === null)             return 'null';
  if (Array.isArray(v))       return 'array';
  return 'object';
}

function _leafOk(value, expected) {
  switch (expected) {
    case 'boolean': return typeof value === 'boolean';
    case 'string':  return typeof value === 'string';
    case 'number':  return typeof value === 'number' && Number.isFinite(value);
    case 'null':    return value === null || (typeof value === 'number' && Number.isFinite(value));
    case 'array':   return Array.isArray(value);
    case 'object':  return value !== null && typeof value === 'object' && !Array.isArray(value);
    default:        return false;
  }
}

// ---------------------------------------------------------------------------
// STRICT VALIDATOR — full-parity against a reference schema.
//
//   - Every reference key must be present in `values` (else missing-path error)
//   - No extra keys allowed (else extra-path error)
//   - Every leaf must match the reference leaf's type
//   - Any failure short-circuits and returns { ok:false, error, path }
//
// Used for: Apply (sim), Paste JSON (sim + presets), Import (tester).
// ---------------------------------------------------------------------------
function validateConstantsStrict(values, reference) {
  if (values === null || values === undefined) {
    return { ok: false, error: 'Values is empty', path: '' };
  }
  if (typeof values !== 'object' || Array.isArray(values)) {
    return { ok: false, error: 'Values must be a JSON object', path: '' };
  }
  return _strictRecurse(values, reference, '');
}

function _strictRecurse(values, reference, path) {
  // reference may be an object (sub-schema) or a leaf
  const refType = _leafTypeOf(reference);

  if (refType === 'object') {
    // Reference is a nested section → values must also be an object.
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      return { ok: false, error: `Expected nested object at "${path || '(root)'}"`, path };
    }
    // Missing keys
    for (const k in reference) {
      if (!(k in values)) {
        const p = path ? path + '.' + k : k;
        return { ok: false, error: `Missing key "${p}"`, path: p };
      }
    }
    // Extra keys
    for (const k in values) {
      if (!(k in reference)) {
        const p = path ? path + '.' + k : k;
        return { ok: false, error: `Unexpected key "${p}"`, path: p };
      }
    }
    // Recurse
    for (const k in reference) {
      const child = path ? path + '.' + k : k;
      const r = _strictRecurse(values[k], reference[k], child);
      if (!r.ok) return r;
    }
    return { ok: true };
  }

  // Reference is a leaf.
  if (!_leafOk(values, refType)) {
    return {
      ok: false,
      error: `Value at "${path || '(root)'}" must be ${refType} (got ${_leafTypeOf(values)})`,
      path,
    };
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Safe deep-clone — JSON round-trip but undefined-safe. Plain
// JSON.parse(JSON.stringify(undefined)) throws SyntaxError, which killed the
// lenient path if a reference leaf was literally undefined.
// ---------------------------------------------------------------------------
function _cloneVal(v) {
  if (v === undefined) return undefined;
  return JSON.parse(JSON.stringify(v));
}

// ---------------------------------------------------------------------------
// COMPAT VALIDATOR — tolerant of schema drift between a saved preset and the
// current default preset. Handles both directions silently, with warnings:
//   - key in reference but not in values  -> FILL from reference   (new key)
//   - key in values but not in reference  -> DROP                  (removed key)
//   - type mismatch                       -> FILL from reference   (corrupt)
// Never returns ok:false on structural drift. Only top-level input not
// being an object triggers a start-from-defaults recovery.
//
// Used on page load (renderFields) and on Apply so a preset saved against an
// older schema still renders all inputs filled and applies cleanly, instead
// of leaving blank fields that silently disable the Apply button.
//
// Returns { ok, constants, warnings:[] } — constants is always complete
// against reference; warnings is an audit trail for the console.
// ---------------------------------------------------------------------------
function validateConstantsCompat(values, reference) {
  const warnings = [];
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    warnings.push('Values unusable at root — starting from defaults');
    return { ok: true, constants: _cloneVal(reference), warnings };
  }
  const out = _compatRecurse(values, reference, '', warnings);
  return { ok: true, constants: out, warnings };
}

function _compatRecurse(values, reference, path, warnings) {
  const refType = _leafTypeOf(reference);

  if (refType === 'object') {
    if (values === null || typeof values !== 'object' || Array.isArray(values)) {
      warnings.push('Expected object at "' + (path || '(root)') + '" — using defaults');
      return _cloneVal(reference);
    }
    const out = {};
    for (const k in reference) {
      const child = path ? path + '.' + k : k;
      if (!(k in values)) {
        warnings.push('Missing "' + child + '" — filled from default');
        out[k] = _cloneVal(reference[k]);
      } else {
        out[k] = _compatRecurse(values[k], reference[k], child, warnings);
      }
    }
    for (const k in values) {
      if (!(k in reference)) {
        const child = path ? path + '.' + k : k;
        warnings.push('Unknown "' + child + '" — dropped');
      }
    }
    return out;
  }

  if (_leafOk(values, refType)) return values;
  const child = path || '(root)';
  warnings.push('Invalid "' + child + '" (' + _leafTypeOf(values) + ' vs ' + refType + ') — using default');
  return _cloneVal(reference);
}

// ---------------------------------------------------------------------------
// LENIENT VALIDATOR — same shape, but any missing / extra / invalid value
// silently falls back to the reference (default-preset) value.
//
// Used ONLY for the presets page's full-backup import path (Suggestion 6).
// Returns { ok, constants, warnings:[] }. `ok:false` only when the top-level
// input is unusable (not an object at all).
// ---------------------------------------------------------------------------
function validateConstantsLenient(values, reference) {
  const warnings = [];
  if (values === null || typeof values !== 'object' || Array.isArray(values)) {
    return { ok: false, error: 'Values must be a JSON object', warnings };
  }
  const out = _lenientRecurse(values, reference, '', warnings);
  return { ok: true, constants: out, warnings };
}

function _lenientRecurse(values, reference, path, warnings) {
  const refType = _leafTypeOf(reference);

  if (refType === 'object') {
    const src = (values && typeof values === 'object' && !Array.isArray(values)) ? values : {};
    const out = {};
    for (const k in reference) {
      const child = path ? path + '.' + k : k;
      if (!(k in src)) {
        warnings.push(`Missing "${child}" — using default`);
        out[k] = _cloneVal(reference[k]);
      } else {
        out[k] = _lenientRecurse(src[k], reference[k], child, warnings);
      }
    }
    // Extra keys — drop + warn
    if (values && typeof values === 'object') {
      for (const k in values) {
        if (!(k in reference)) {
          const child = path ? path + '.' + k : k;
          warnings.push(`Unknown "${child}" — dropped`);
        }
      }
    }
    return out;
  }

  // Leaf
  if (_leafOk(values, refType)) return values;
  const child = path || '(root)';
  warnings.push(`Invalid "${child}" — using default`);
  return _cloneVal(reference);
}

// ===========================================================================
// SMART IMPORT ENGINE
//
// One implementation shared by every page (sim, guided-mission-pro, guidance
// tester, presets page). It never fails on a single bad field: it repairs what
// it can, fills the rest from the default preset, and returns a precise report
// of everything it did. It only rejects when nothing usable is left, and then
// it says why (and, when it can tell, which guide the text actually belongs to).
// ===========================================================================
function _isPlainObj(v) { return v !== null && typeof v === 'object' && !Array.isArray(v); }

// ---- 1. tolerant JSON -----------------------------------------------------
function _tryParseJson(s) {
  try { return { ok: true, value: JSON.parse(s) }; }
  catch (e) { return { ok: false, error: e }; }
}

function _repairJsonText(s, notes) {
  const n = s.length;
  const mark = m => { if (notes.indexOf(m) < 0) notes.push(m); };
  const numRe = /-?\d+\.?\d*(?:[eE][+-]?\d+)?/y;
  let out = '', i = 0;
  while (i < n) {
    const c = s[i], d = s[i + 1];
    if (c === '/' && d === '/') { while (i < n && s[i] !== '\n') i++; mark('removed comments'); continue; }
    if (c === '/' && d === '*') { const e = s.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; mark('removed comments'); continue; }
    if (c === '"' || c === "'" || c === '\u201C' || c === '\u201D' || c === '\u2018' || c === '\u2019') {
      const curlyDouble = (c === '\u201C' || c === '\u201D');
      const closers = c === '"' ? ['"'] : curlyDouble ? ['"', '\u201C', '\u201D'] : ["'", '\u2018', '\u2019'];
      if (c !== '"') mark('fixed quote characters');
      i++;
      let body = '';
      while (i < n) {
        const ch = s[i];
        if (ch === '\\') {
          if (s[i + 1] === "'") { body += "'"; i += 2; continue; }
          body += ch + (s[i + 1] || ''); i += 2; continue;
        }
        if (closers.indexOf(ch) >= 0) break;
        if (ch === '"') body += '\\"';
        else if (ch === '\n') body += '\\n';
        else if (ch === '\r') body += '';
        else if (ch === '\t') body += '\\t';
        else body += ch;
        i++;
      }
      i++;
      out += '"' + body + '"';
      continue;
    }
    if (c === '}' || c === ']') {
      const m = out.match(/,(\s*)$/);
      if (m) { out = out.slice(0, out.length - m[0].length) + m[1]; mark('removed trailing commas'); }
      out += c; i++; continue;
    }
    if (c === '-' && s.startsWith('Infinity', i + 1)) { out += 'null'; i += 9; mark('replaced NaN/Infinity with null'); continue; }
    if ((c >= '0' && c <= '9') || (c === '-' && d >= '0' && d <= '9')) {
      numRe.lastIndex = i;
      const m = numRe.exec(s);
      if (m) { out += m[0]; i += m[0].length; continue; }
    }
    if (c === '+' && d >= '0' && d <= '9') { i++; mark('removed "+" before numbers'); continue; }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i;
      while (j < n && /[\w$]/.test(s[j])) j++;
      const id = s.slice(i, j);
      if (id === 'true' || id === 'false' || id === 'null') out += id;
      else if (id === 'NaN' || id === 'Infinity' || id === 'undefined') { out += 'null'; mark('replaced NaN/Infinity with null'); }
      else {
        let k = j;
        while (k < n && /\s/.test(s[k])) k++;
        if (s[k] === ':') { out += '"' + id + '"'; mark('quoted bare keys'); }
        else out += id;
      }
      i = j; continue;
    }
    out += c; i++;
  }
  return out;
}

function _jsonErrorDetail(err, text) {
  const msg = String((err && err.message) || err);
  let pos = null;
  let m = msg.match(/position (\d+)/);
  if (m) pos = parseInt(m[1], 10);
  if (pos == null) {
    m = msg.match(/line (\d+) column (\d+)/);
    if (m) {
      const lines = text.split('\n');
      pos = 0;
      for (let k = 0; k < parseInt(m[1], 10) - 1 && k < lines.length; k++) pos += lines[k].length + 1;
      pos += parseInt(m[2], 10) - 1;
    }
  }
  if (pos == null || pos > text.length) return msg;
  const before = text.slice(0, pos).split('\n');
  const line = before.length, col = before[before.length - 1].length + 1;
  const snip = text.slice(Math.max(0, pos - 18), Math.min(text.length, pos + 18)).replace(/\s+/g, ' ');
  return 'line ' + line + ', column ' + col + ' (near "' + snip + '")';
}

// Returns { ok, value, repairs:[...] } or { ok:false, error }.
function tolerantParseJSON(input) {
  if (typeof input !== 'string') return { ok: true, value: input, repairs: [] };
  let s = input.replace(/^\uFEFF/, '').trim();
  if (!s) return { ok: false, error: 'Nothing to import - the text is empty.' };
  const repairs = [];
  const fence = s.match(/^```[A-Za-z0-9_-]*[ \t]*\r?\n?([\s\S]*?)\r?\n?```\s*$/);
  if (fence) { s = fence[1].trim(); repairs.push('removed code fence'); }

  const finish = (r) => {
    let v = r.value;
    // Double-encoded ("{\"a\":1}") - unwrap once.
    if (typeof v === 'string' && /^\s*[\[{]/.test(v)) {
      const r2 = _tryParseJson(v);
      if (r2.ok) { repairs.push('unwrapped quoted JSON'); v = r2.value; }
    }
    return { ok: true, value: v, repairs };
  };

  let r = _tryParseJson(s);
  if (r.ok) return finish(r);

  // Strip surrounding prose / "const x = {...};"
  let cand = s;
  const a = s.search(/[{\[]/);
  const b = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  if (a >= 0 && b > a && (a > 0 || b < s.length - 1)) {
    cand = s.slice(a, b + 1);
    repairs.push('ignored text around the JSON');
    r = _tryParseJson(cand);
    if (r.ok) return finish(r);
  }
  const notes = [];
  const fixed = _repairJsonText(cand, notes);
  r = _tryParseJson(fixed);
  if (r.ok) { notes.forEach(x => repairs.push(x)); return finish(r); }
  return { ok: false, error: 'Not valid JSON - ' + _jsonErrorDetail(r.error, fixed) + '.' };
}

// ---- 2. leaf coercion + reconciliation -----------------------------------
function _numFromString(str) {
  const t = String(str).trim().replace(/_/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(t)) return NaN;
  return Number(t);
}

// Returns { ok, value, how? }. `how` is set when the value had to be converted.
function _coerceLeaf(v, ref) {
  const t = _leafTypeOf(ref);
  switch (t) {
    case 'number':
      if (typeof v === 'number') return Number.isFinite(v) ? { ok: true, value: v } : { ok: false };
      if (typeof v === 'string') { const x = _numFromString(v); if (Number.isFinite(x)) return { ok: true, value: x, how: 'text to number' }; }
      return { ok: false };
    case 'null':   // nullable number - blank / null means "use the guide's fallback"
      if (v === null) return { ok: true, value: null };
      if (typeof v === 'number') return Number.isFinite(v) ? { ok: true, value: v } : { ok: false };
      if (typeof v === 'string') {
        const tt = v.trim().toLowerCase();
        if (tt === '' || tt === 'null') return { ok: true, value: null, how: 'text to null' };
        const x = _numFromString(v);
        if (Number.isFinite(x)) return { ok: true, value: x, how: 'text to number' };
      }
      return { ok: false };
    case 'boolean':
      if (typeof v === 'boolean') return { ok: true, value: v };
      if (typeof v === 'string') {
        const tt = v.trim().toLowerCase();
        if (tt === 'true' || tt === 'yes' || tt === 'on' || tt === '1') return { ok: true, value: true, how: 'text to boolean' };
        if (tt === 'false' || tt === 'no' || tt === 'off' || tt === '0') return { ok: true, value: false, how: 'text to boolean' };
      }
      if (v === 1 || v === 0) return { ok: true, value: v === 1, how: 'number to boolean' };
      return { ok: false };
    case 'string':
      if (typeof v === 'string') return { ok: true, value: v };
      if (typeof v === 'number' || typeof v === 'boolean') return { ok: true, value: String(v), how: 'value to text' };
      return { ok: false };
    case 'array':
      return Array.isArray(v) ? { ok: true, value: _cloneVal(v) } : { ok: false };
    default:
      return v === undefined ? { ok: false } : { ok: true, value: _cloneVal(v) };
  }
}

function _expectedLabel(ref) {
  const t = _leafTypeOf(ref);
  return t === 'null' ? 'number (or blank)' : t;
}

function _countLeaves(o) {
  if (!_isPlainObj(o)) return 1;
  let n = 0;
  for (const k in o) n += _countLeaves(o[k]);
  return n;
}

function _leafPaths(o, prefix, out) {
  out = out || [];
  for (const k in o) {
    const p = prefix ? prefix + '.' + k : k;
    if (_isPlainObj(o[k])) _leafPaths(o[k], p, out); else out.push(p);
  }
  return out;
}

function _unflatten(flat) {
  const out = {};
  for (const k in flat) {
    if (k.indexOf('.') >= 0) setByPath(out, k, flat[k]); else out[k] = flat[k];
  }
  return out;
}

function _reconRecurse(values, ref, path, R, opts) {
  if (_isPlainObj(ref)) {
    if (!_isPlainObj(values)) {
      R.total += _countLeaves(ref);
      R.reset.push({ path: path || '(root)', reason: 'expected a section, got ' + _leafTypeOf(values), count: _countLeaves(ref) });
      return _cloneVal(ref);
    }
    const out = {};
    const srcKeys = Object.keys(values);
    const refKeys = Object.keys(ref);
    const map = {};                       // ref key -> source key
    srcKeys.forEach(k => { if (k in ref) map[k] = k; });
    // case-insensitive match for keys that are otherwise unknown
    srcKeys.forEach(k => {
      if (k in ref) return;
      const hit = refKeys.find(rk => !(rk in map) && rk.toLowerCase() === k.toLowerCase());
      if (hit) { map[hit] = k; R.moved.push({ path: (path ? path + '.' : '') + k, to: (path ? path + '.' : '') + hit, why: 'case' }); }
    });
    const usedSrc = new Set(Object.keys(map).map(rk => map[rk]));
    for (const k of refKeys) {
      const child = path ? path + '.' + k : k;
      if (k in map) {
        out[k] = _reconRecurse(values[map[k]], ref[k], child, R, opts);
      } else {
        const cnt = _countLeaves(ref[k]);
        R.total += cnt;
        R.filled.push({ path: child, count: cnt });
        out[k] = _cloneVal(ref[k]);
      }
    }
    srcKeys.forEach(k => {
      if (usedSrc.has(k)) return;
      R.unknown.push({ path: path ? path + '.' + k : k, parent: out, key: k, value: values[k] });
    });
    return out;
  }
  // leaf
  R.total++;
  R.seen++;
  const c = _coerceLeaf(values, ref);
  if (c.ok) {
    R.matched++;
    if (c.how) R.coerced.push({ path: path, from: values, to: c.value, how: c.how });
    return c.value;
  }
  R.reset.push({ path: path, reason: 'expected ' + _expectedLabel(ref) + ', got ' + _leafTypeOf(values) });
  return _cloneVal(ref);
}

// reconcileConstants(values, reference, { keepUnknown })
//  -> { constants, report:{ total, seen, matched, filled[], dropped[], coerced[], reset[], moved[], kept[] } }
// constants is ALWAYS complete against `reference`.
function reconcileConstants(values, reference, opts) {
  opts = opts || {};
  const R = { total: 0, seen: 0, matched: 0, filled: [], dropped: [], coerced: [], reset: [], moved: [], kept: [], unknown: [] };
  const out = _reconRecurse(values, reference, '', R, opts);
  // An unknown key whose LEAF NAME matches exactly one still-missing field is
  // treated as that field living in another section (renamed/moved section).
  const leafName = p => p.split('.').pop();
  R.unknown.forEach(u => {
    const uLeaf = leafName(u.path);
    if (!_isPlainObj(u.value)) {
      const cands = R.filled.filter(f => f.count === 1 && leafName(f.path) === uLeaf);
      if (cands.length === 1) {
        const target = cands[0].path;
        const refv = getByPath(reference, target);
        const c = _coerceLeaf(u.value, refv);
        if (c.ok) {
          setByPath(out, target, c.value);
          R.filled.splice(R.filled.indexOf(cands[0]), 1);
          R.moved.push({ path: u.path, to: target, why: 'section' });
          R.seen++; R.matched++;
          if (c.how) R.coerced.push({ path: target, from: u.value, to: c.value, how: c.how });
          return;
        }
      }
    }
    if (opts.keepUnknown) { u.parent[u.key] = _cloneVal(u.value); R.kept.push({ path: u.path }); }
    else R.dropped.push({ path: u.path });
  });
  delete R.unknown;
  return { constants: out, report: R };
}

// Which known guide do these keys look like? [{guideName, score, matched}] best first.
function guessGuideForConstants(values) {
  if (!_isPlainObj(values) || typeof GUIDE_DEFAULT_PRESETS === 'undefined') return [];
  const have = new Set(_leafPaths(values, ''));
  const seenGuides = new Set();
  const out = [];
  for (const k in GUIDE_DEFAULT_PRESETS) {
    const g = GUIDE_DEFAULT_PRESETS[k] && GUIDE_DEFAULT_PRESETS[k].guideName;
    if (!g || seenGuides.has(g)) continue;
    seenGuides.add(g);
    const refPaths = _leafPaths(getGuideDefaultPreset(g).constants, '');
    let m = 0;
    refPaths.forEach(p => { if (have.has(p)) m++; });
    out.push({ guideName: g, matched: m, total: refPaths.length, score: refPaths.length ? m / refPaths.length : 0 });
  }
  return out.sort((a, b) => b.score - a.score);
}

// Used when persisting: keeps unknown keys (SERENO-style extras), fills gaps,
// fixes types. Guides without a default (or no constants) pass through as-is.
function normalizeConstantsForStorage(guideName, constants) {
  if (!constants || typeof constants !== 'object') return {};
  const def = guideName ? getGuideDefaultPreset(guideName) : null;
  if (!def || !def.constants) return _cloneVal(constants);
  return reconcileConstants(constants, def.constants, { keepUnknown: true }).constants;
}

// ---- 3. payload shapes -> items ------------------------------------------
// Accepted: bare constants, flat "a.b": v map, {guide:{...}} wrapper, a preset
// record ({name, guideName, constants...}), an array of those, or a full
// backup ({presets:[...], records:[...]}).
const _META_KEYS = ['id', 'name', 'description', 'guideName', 'stackId', 'stackName', 'stackType', 'tags', 'mecoTimeS', 'payloadDeployTimeS'];
const _CONSTANT_ALIASES = ['constants', 'values', 'config', 'tunables'];

function _toItem(obj, notes) {
  if (!_isPlainObj(obj)) return null;
  let meta = {}, raw = obj;
  const alias = _CONSTANT_ALIASES.find(k => _isPlainObj(obj[k]));
  if (alias) {
    _META_KEYS.forEach(k => { if (obj[k] !== undefined) meta[k] = obj[k]; });
    raw = obj[alias];
  }
  const keys = Object.keys(raw);
  if (keys.length) {
    const dotted = keys.filter(k => k.indexOf('.') >= 0).length;
    if (dotted && dotted >= keys.length / 2) { raw = _unflatten(raw); notes.push('expanded dotted keys'); }
  }
  // { "orbitalMissionGNCV1": { ...constants } }
  const rk = Object.keys(raw);
  if (rk.length === 1 && _isPlainObj(raw[rk[0]]) &&
      ((typeof getGuideDefaultPreset === 'function' && getGuideDefaultPreset(rk[0])) || rk[0] === meta.guideName)) {
    if (!meta.guideName) meta.guideName = rk[0];
    raw = raw[rk[0]];
    notes.push('unwrapped guide wrapper');
  }
  return { meta, raw };
}

// -> { ok, kind:'constants'|'preset'|'list'|'backup', items:[{meta,raw}], records, repairs, error }
function parsePresetPayload(input) {
  const res = { ok: false, kind: null, items: [], records: null, repairs: [], error: null };
  const p = tolerantParseJSON(input);
  if (!p.ok) { res.error = p.error; return res; }
  res.repairs = p.repairs.slice();
  const v = p.value;
  const notes = res.repairs;
  if (Array.isArray(v)) {
    res.kind = 'list';
    v.forEach(e => { const it = _toItem(e, notes); if (it) res.items.push(it); });
  } else if (_isPlainObj(v) && Array.isArray(v.presets)) {
    res.kind = 'backup';
    if (Array.isArray(v.records)) res.records = v.records;
    v.presets.forEach(e => { const it = _toItem(e, notes); if (it) res.items.push(it); });
  } else if (_isPlainObj(v)) {
    const it = _toItem(v, notes);
    res.kind = (it && Object.keys(it.meta).length) ? 'preset' : 'constants';
    if (it) res.items.push(it);
  } else {
    res.error = 'The JSON must be an object of constants (or a preset / backup), not ' + _leafTypeOf(v) + '.';
    return res;
  }
  if (!res.items.length) {
    res.error = res.kind === 'backup' || res.kind === 'list'
      ? 'The file contains no presets.'
      : 'No constants found in the JSON.';
    return res;
  }
  res.ok = true;
  return res;
}

// ---- 4. human-readable report --------------------------------------------
function _listPaths(arr, mapFn, max) {
  max = max || 8;
  const names = arr.map(mapFn);
  return names.slice(0, max).join(', ') + (names.length > max ? ' (+' + (names.length - max) + ' more)' : '');
}

// -> { headline, lines:[...], hasNotes }
function describeImportReport(res) {
  const R = res.report || {};
  const lines = [];
  if (res.repairs && res.repairs.length) lines.push('JSON repaired: ' + res.repairs.join(', ') + '.');
  if (R.moved && R.moved.length) lines.push('Re-mapped ' + R.moved.length + ': ' + _listPaths(R.moved, m => m.path + ' -> ' + m.to) + '.');
  if (R.coerced && R.coerced.length) lines.push('Converted ' + R.coerced.length + ': ' + _listPaths(R.coerced, c => c.path + ' (' + c.how + ')') + '.');
  if (R.reset && R.reset.length) lines.push('Invalid, default used for ' + R.reset.length + ': ' + _listPaths(R.reset, r => r.path + ' (' + r.reason + ')') + '.');
  const filledN = (R.filled || []).reduce((a, f) => a + f.count, 0);
  if (filledN) lines.push('Missing, filled from defaults (' + filledN + '): ' + _listPaths(R.filled, f => f.count > 1 ? f.path + '.* (' + f.count + ')' : f.path) + '.');
  if (R.dropped && R.dropped.length) lines.push('Ignored unknown keys (' + R.dropped.length + '): ' + _listPaths(R.dropped, d => d.path) + '.');
  if (res.notes && res.notes.length) res.notes.forEach(n => lines.push(n));
  const headline = R.total
    ? 'Imported ' + R.matched + ' of ' + R.total + ' fields' + (lines.length ? ' - with adjustments' : '')
    : 'Imported';
  return { headline, lines, hasNotes: lines.length > 0 };
}

// ---- 5. single-bag import (sim paste, tester import, presets-page paste) --
// ctx: { guideName, reference, allowGuideMismatch, keepUnknown }
// -> { ok, constants, meta, kind, report, repairs, notes, error, hint, guessedGuide, summary, details }
function smartImportConstants(input, ctx) {
  ctx = ctx || {};
  const fail = (error, extra) => Object.assign({ ok: false, error, hint: null, summary: error, details: [] }, extra || {});
  const P = parsePresetPayload(input);
  if (!P.ok) return fail(P.error);

  let items = P.items;
  const notes = [];
  if (items.length > 1) {
    const same = ctx.guideName ? items.filter(it => it.meta.guideName === ctx.guideName) : items;
    if (same.length === 1) {
      items = same;
      notes.push('The text held ' + P.items.length + ' presets; used the one for this guide ("' + (same[0].meta.name || 'unnamed') + '").');
    } else {
      const pool = same.length ? same : items;
      return fail('The text contains ' + pool.length + ' presets (' +
        pool.slice(0, 5).map(it => '"' + (it.meta.name || 'unnamed') + '"').join(', ') +
        (pool.length > 5 ? ', ...' : '') + '). Paste just one of them.');
    }
  }
  const item = items[0];
  const meta = item.meta;
  if (ctx.guideName && meta.guideName && meta.guideName !== ctx.guideName && !ctx.allowGuideMismatch) {
    return fail('This preset is for guide "' + meta.guideName + '", but "' + ctx.guideName + '" is selected. Switch the guide first.',
      { guessedGuide: meta.guideName, meta });
  }
  const reference = ctx.reference ||
    ((ctx.guideName && getGuideDefaultPreset(ctx.guideName)) ? getGuideDefaultPreset(ctx.guideName).constants : null);
  if (!reference) {
    // Unknown schema: nothing to check against.
    const out = { ok: true, constants: _cloneVal(item.raw), meta, kind: P.kind, report: { total: 0 }, repairs: P.repairs, notes: ['No reference schema for this guide - values were not checked.'] };
    const d = describeImportReport(out);
    out.summary = d.headline; out.details = d.lines;
    return out;
  }
  const rec = reconcileConstants(item.raw, reference, { keepUnknown: !!ctx.keepUnknown });
  const R = rec.report;
  // Reject only when the text clearly is not this guide's constants: no field
  // name matches at all, or another guide matches far better. Partial pastes
  // (a few fields to override) are legitimate and are accepted.
  const guess = guessGuideForConstants(item.raw).filter(g => g.guideName !== ctx.guideName)[0];
  const betterElsewhere = guess && guess.score >= 0.3 && guess.matched > R.seen * 2;
  if (R.seen === 0 || betterElsewhere) {
    let hint = 'None of the field names match this guide\'s constants.';
    let guessed = null;
    if (guess && guess.score >= 0.3) {
      guessed = guess.guideName;
      hint = 'These field names look like guide "' + guess.guideName + '" (' + guess.matched + ' of ' + guess.total + ' match). Switch the guide and try again.';
    }
    return fail('This JSON does not match the selected guide' + (ctx.guideName ? ' ("' + ctx.guideName + '")' : '') + '. ' + hint,
      { hint, guessedGuide: guessed, meta, report: R, repairs: P.repairs });
  }
  if (R.total >= 8 && R.seen / R.total < 0.5) notes.push('Only ' + R.seen + ' of ' + R.total + ' fields were recognised - the rest come from defaults. Check this is the right guide.');
  if (meta.guideName && ctx.guideName && meta.guideName !== ctx.guideName) notes.push('Preset is tagged for "' + meta.guideName + '".');
  const out = { ok: true, constants: rec.constants, meta, kind: P.kind, report: R, repairs: P.repairs, notes };
  const d = describeImportReport(out);
  out.summary = d.headline;
  out.details = d.lines;
  return out;
}

// ---------------------------------------------------------------------------
// FULL BACKUP — single JSON with all user presets. Default presets are
// code-resident and never included.
// ---------------------------------------------------------------------------
function exportFullBackup() {
  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    presets: loadUserPresets(),
    records: (typeof loadMissionRecords === 'function') ? loadMissionRecords() : [],
  };
}

// Import presets (+ optional records). Accepts a full backup, a bare array of
// presets, a single preset record, or even bare constants (needs `guideName`
// in opts or a guessable guide).
//
//   opts.mode  'merge' (default) | 'replace'
//     merge   - presets with a known id are updated in place, new ones are
//               added; nothing else is touched. Ids are PRESERVED so mission
//               records that point at a preset id keep working.
//     replace - the user preset list becomes exactly the imported set.
//
// Never throws, never half-writes: the list is built in memory and saved once
// (the previous list stays recoverable via restorePresetSnapshot()).
// Returns { ok, mode, imported, added, updated, skipped, recordsImported,
//           warnings:[], error? }
function importFullBackup(raw, opts) {
  opts = opts || {};
  const mode = opts.mode === 'replace' ? 'replace' : 'merge';
  const warnings = [];
  const bad = (error) => ({ ok: false, error, mode, imported: 0, added: 0, updated: 0, recordsImported: 0, skipped: 0, warnings });
  const P = parsePresetPayload(raw);
  if (!P.ok) return bad(P.error);
  if (P.repairs.length) warnings.push('JSON repaired: ' + P.repairs.join(', ') + '.');

  const incoming = [];
  let skipped = 0;
  P.items.forEach((it, idx) => {
    const m = it.meta || {};
    const label = (m.name ? '"' + m.name + '"' : '#' + (idx + 1));
    let guideName = typeof m.guideName === 'string' ? m.guideName : (opts.guideName || '');
    if (!guideName) {
      const g = guessGuideForConstants(it.raw)[0];
      if (g && g.score >= 0.5) { guideName = g.guideName; warnings.push('Preset ' + label + ': guide not stated, detected "' + guideName + '".'); }
    }
    if (!guideName) { skipped++; warnings.push('Preset ' + label + ': guide unknown - skipped.'); return; }
    const name = (typeof m.name === 'string' && m.name.trim()) ? m.name.trim() : ('Imported preset ' + (idx + 1));
    let constants;
    const def = getGuideDefaultPreset(guideName);
    if (def) {
      const rec = reconcileConstants(it.raw, def.constants, { keepUnknown: true });
      if (rec.report.seen === 0 && rec.report.total > 0) {
        skipped++; warnings.push('Preset ' + label + ': none of its fields match guide "' + guideName + '" - skipped.'); return;
      }
      constants = rec.constants;
      const d = describeImportReport({ report: rec.report });
      d.lines.forEach(l => warnings.push('Preset ' + label + ': ' + l));
    } else {
      constants = _isPlainObj(it.raw) ? _cloneVal(it.raw) : {};
      warnings.push('Preset ' + label + ': unknown guide "' + guideName + '" - fields not checked.');
    }
    incoming.push({
      _wantId: (typeof m.id === 'string' && /^[\w.:-]{1,80}$/.test(m.id) && m.id.indexOf('default:') !== 0) ? m.id : '',
      name,
      description: typeof m.description === 'string' ? m.description : '',
      guideName,
      stackId: typeof m.stackId === 'string' ? m.stackId : '',
      stackName: typeof m.stackName === 'string' ? m.stackName : '',
      stackType: typeof m.stackType === 'string' ? m.stackType : '',
      tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
      mecoTimeS: Number.isFinite(m.mecoTimeS) ? m.mecoTimeS : null,
      payloadDeployTimeS: Number.isFinite(m.payloadDeployTimeS) ? m.payloadDeployTimeS : null,
      constants,
    });
  });
  if (!incoming.length) return Object.assign(bad('No usable presets found in the text.'), { skipped });

  const now = Date.now();
  const existing = mode === 'merge' ? loadUserPresets() : [];
  const list = existing.slice();
  const byId = new Map(list.map((p, i) => [p.id, i]));
  const usedIds = new Set(list.map(p => p.id));
  let added = 0, updated = 0;
  incoming.forEach(inc => {
    const want = inc._wantId; delete inc._wantId;
    if (want && byId.has(want)) {
      const i = byId.get(want);
      list[i] = Object.assign({}, inc, { id: want, createdAt: list[i].createdAt || now, updatedAt: now, isDefault: false });
      updated++;
      return;
    }
    let id = want && !usedIds.has(want) ? want : genPresetId();
    while (usedIds.has(id)) id = genPresetId();
    usedIds.add(id);
    list.push(Object.assign({}, inc, { id, createdAt: now, updatedAt: now, isDefault: false }));
    byId.set(id, list.length - 1);
    added++;
  });
  if (!saveUserPresets(list)) return Object.assign(bad(_presetStorageError || 'Could not save presets.'), { skipped });

  // Records - merge by comboKey (same key overwrites, new keys append).
  let recordsImported = 0;
  if (Array.isArray(P.records) && P.records.length > 0 &&
      typeof loadMissionRecords === 'function' && typeof saveMissionRecords === 'function') {
    try {
      const existingRecs = loadMissionRecords();
      const byKey = new Map();
      existingRecs.forEach(r => { if (r && r.comboKey) byKey.set(r.comboKey, r); });
      P.records.forEach(r => {
        if (!r || !r.comboKey) return;
        byKey.set(r.comboKey, r);
        recordsImported++;
      });
      saveMissionRecords(Array.from(byKey.values()));
    } catch (e) {
      warnings.push('Records import failed: ' + e.message);
    }
  }
  return { ok: true, mode, imported: added + updated, added, updated, skipped, recordsImported, warnings };
}

// ---------------------------------------------------------------------------
// Tag helpers — for the presets page filter chips.
// ---------------------------------------------------------------------------
function getAllUserTags() {
  const set = new Set();
  loadUserPresets().forEach(p => {
    (p.tags || []).forEach(t => set.add(t));
  });
  return [...set].sort();
}