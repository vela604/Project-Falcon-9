// ============================================================================
// debriefPanel.js — Mission Debrief (research data sheets)
// ----------------------------------------------------------------------------
// Reads the recorder output that guidance pushes inside every guide status
// (window.__lastGuideStatus.debrief, see guidance-debrief.js) and shows it as
// per-stage data sheets: measured values only, frames and units stated, no
// scoring. The researcher judges the run.
//
// Opened from a real toolbar button (simulation page: right guidance toolbar,
// viewer page: top dock). The window follows each page's own theme.
//
//   Overview · Booster ascent · Booster return · Booster landing · Fairing
//   Stage burn & shutdown · Circularisation · Payload orbit (+ decay estimate)
//   Stage deorbit
//
// While a fast-forward runs, finished sections are queued and opened after it.
// ============================================================================
(function () {
  'use strict';
  if (window.MissionDebrief) return;

  const GMP = !!document.getElementById('gbtn') || /guided-mission-pro/i.test(location.pathname);
  let DB = null, STATUS = null, ffUsed = false, lastMarkN = 0;
  const seen = new Set(), ready = new Map();
  let queue = [], openId = null, isOpen = false, autoOpen = true;
  try { autoOpen = localStorage.getItem('dbxAuto') !== '0'; } catch (e) {}

  // ---------------------------------------------------------------- format
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const has = (x) => Number.isFinite(x);
  const num = (x, d, u) => (has(x) ? x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }).replace(/,/g, '\u2009') + (u ? '\u202f' + u : '') : '—');
  const sgn = (x, d, u) => (has(x) ? (x > 0 ? '+' : x < 0 ? '−' : '') + num(Math.abs(x), d, u) : '—');
  function fmtT(s) {
    if (!has(s)) return '—';
    const neg = s < 0; let ms = Math.round(Math.abs(s) * 1000);       // round first, so 59.9999 s never prints as "0:60.000"
    const h = Math.floor(ms / 3600000); ms -= h * 3600000;
    const m = Math.floor(ms / 60000), sec = (ms - m * 60000) / 1000;
    return 'T' + (neg ? '−' : '+') + (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + (sec < 10 ? '0' : '') + sec.toFixed(3);
  }
  function durD(s, d) {
    if (!has(s)) return '—';
    if (s < 120) return s.toFixed(d) + ' s';
    const k = Math.pow(10, d), n = Math.round(s * k);
    return Math.floor(n / (60 * k)) + ' min ' + ((n % (60 * k)) / k).toFixed(d) + ' s';
  }
  const dur = (s) => durD(s, 3);            // intervals between events
  const bdur = (s) => durD(s, 2);           // engine burn times
  const tOf = (st) => (st ? (has(st.tPlus) ? st.tPlus : st.t) : null);
  const altTxt = (m) => (has(m) ? (Math.abs(m) >= 10000 ? num(m / 1000, 3, 'km') : num(m, 0, 'm')) : '—');
  // eccentricity: 5 decimals down to 0.01, scientific below it (near-circular orbits live at 1e-4 ... 1e-9)
  const eTxt = (e) => (!has(e) ? '—' : e === 0 ? '0' : e >= 0.01 ? num(e, 5) : e.toExponential(3));
  // apogee / perigee decimals (km): 6 (mm) once the orbit is circular enough that 3 cannot tell them apart
  const apD = (o) => (o && has(o.e) && o.e < 1e-5 ? 6 : 3);
  const orbTxt = (o) => num(o.hp, apD(o)) + ' × ' + num(o.ha, apD(o)) + ' km';
  const perTxt = (p) => (has(p) ? num(p, 3, 's') + ' · ' + num(p / 60, 3, 'min') : '—');
  function lifeTxt(r) {
    if (!r) return '—';
    if (!r.reentered) return '> ' + num(r.years, 0, 'years');
    const d = r.days;
    if (d < 2) return num(d * 24, 0, 'hours');
    if (d < 100) return num(d, 0, 'days');
    if (d < 730) return num(d / 30.44, 1, 'months');
    return num(d / 365.25, 1, 'years');
  }

  // ------------------------------------------------------------ data access
  const segs = () => (DB ? DB.segs : []);
  const marks = (n) => (DB ? DB.marks.filter((m) => m.name === n) : []);
  const mark1 = (n, role) => marks(n).find((m) => !role || m.role === role) || null;
  const bound1 = (track, phase, kind) => (DB ? DB.bounds.find((b) => b.track === track && b.phase === phase && b.kind === kind) || null : null);
  const contacts = (role) => (DB ? DB.contacts.filter((c) => !role || c.role === role) : []);
  const liftT = () => (DB && has(DB.liftoffT) ? DB.liftoffT : 0);
  const rowsOf = (idx) => (DB && DB.series && DB.series[idx] ? DB.series[idx].rows : []);
  function boosterIdx() {
    const b = DB.bounds.find((x) => x.track === 'rtls'); if (b) return b.bodyIdx;
    const c = DB.contacts.find((x) => x.role === 'booster'); return c ? c.bodyIdx : null;
  }
  function stageIdx() { const b = DB.bounds.find((x) => x.track === 'main' && x.phase === 'STAGE_BURN'); return b ? b.bodyIdx : 0; }
  function segKind(sg) {
    const ph = String(sg.phase || '').toUpperCase();
    if (ph.includes('BOOSTBACK')) return 'boostback';
    if (ph.includes('ENTRY')) return 'entry';
    if (ph.includes('LANDING')) return 'landing';
    if (ph.includes('STAGE_BURN') || ph.includes('SEPARATED')) return 'stage';
    if (ph.includes('CIRCULAR')) return 'circ';
    if (ph.includes('SUICIDE') || ph.includes('DEORBIT')) return 'deorbit';
    if (ph.includes('ASCENT') || ph.includes('MECO')) return 'ascent';
    return 'other';
  }
  const segsOf = (k) => segs().filter((s) => segKind(s) === k);

  // ------------------------------------------------------------------ pieces
  const tile = (label, value, sub, tone) => '<div class="dbx-tile' + (tone ? ' t-' + tone : '') + '"><div class="tl">' + esc(label) + '</div><div class="tv">' + value + '</div>' + (sub ? '<div class="ts">' + sub + '</div>' : '') + '</div>';
  const tiles = (arr) => '<div class="dbx-tiles">' + arr.filter(Boolean).join('') + '</div>';
  const card = (title, body, right) => '<section class="dbx-card"><header><h4>' + esc(title) + '</h4>' + (right ? '<span>' + right + '</span>' : '') + '</header>' + body + '</section>';
  const kvs = (rows) => '<div class="dbx-kv">' + rows.filter(Boolean).join('') + '</div>';
  const kv = (k, v, sub) => '<div class="k">' + esc(k) + '</div><div class="v">' + v + (sub ? '<small>' + sub + '</small>' : '') + '</div>';
  const note = (t) => '<p class="dbx-note">' + t + '</p>';
  const badge = (t, tone) => '<span class="dbx-badge2 ' + (tone || '') + '">' + esc(t) + '</span>';
  const grid2 = (...c) => '<div class="dbx-g2">' + c.filter(Boolean).join('') + '</div>';

  function stateTable(cols) {
    cols = cols.filter((c) => c && c.st);
    if (!cols.length) return '';
    const hi = cols.some((c) => has(c.st.alt) && c.st.alt > 80000);
    const rows = [
      ['Time', (s) => fmtT(tOf(s))],
      ['Altitude (MSL)', (s) => altTxt(s.alt)],
      ['Altitude above pad', (s) => (has(s.altAGL) && s.altAGL < 20000 ? num(s.altAGL, 3, 'm') : null)],
      ['Downrange (Earth-fixed)', (s) => num(s.downrangeKm, 3, 'km')],
      ['Speed · Earth-fixed', (s) => num(s.vEf, 3, 'm/s')],
      ['Speed · inertial', (s) => num(s.vI, 3, 'm/s')],
      ['Vertical speed', (s) => sgn(s.vr, 3, 'm/s')],
      ['Horizontal speed (E)', (s) => sgn(s.vtEf, 3, 'm/s')],
      ['Flight-path angle', (s) => sgn(s.gamma, 4, '°')],
      ['Tilt from vertical', (s) => sgn(s.tilt, 3, '°')],
      ['Rotation rate', (s) => sgn(s.omega, 4, '°/s')],
      ['Mass', (s) => num(s.mass, 1, 'kg')],
      ['Propellant', (s) => num(s.fuel, 1, 'kg')],
      ['Throttle (running engines)', (s) => (s.enginesOn ? num(s.throttle * 100, 1, '%') + ' · ' + s.enginesOn + '/' + s.enginesTotal : 'off')],
      ['Dynamic pressure', (s) => (has(s.q) && s.q > 0.05 ? num(s.q, 3, 'kPa') : null)],
      ['Proper acceleration', (s) => (has(s.g) && s.g > 0.005 ? num(s.g, 3, 'g') : null)],
      ['Apogee altitude', (s) => (hi && s.orbit && has(s.orbit.ha) ? num(s.orbit.ha, apD(s.orbit), 'km') : null)],
      ['Perigee altitude', (s) => (hi && s.orbit && has(s.orbit.hp) ? num(s.orbit.hp, apD(s.orbit), 'km') : null)],
      ['Eccentricity', (s) => (hi && s.orbit && has(s.orbit.e) ? eTxt(s.orbit.e) : null)],
      ['Orbital period', (s) => (hi && s.orbit && has(s.orbit.period) ? perTxt(s.orbit.period) : null)],
    ];
    let out = '<div class="dbx-st" style="--n:' + cols.length + '"><div class="h"></div>' + cols.map((c) => '<div class="h">' + esc(c.label) + '</div>').join('');
    for (const [label, f] of rows) {
      const cells = cols.map((c) => f(c.st));
      if (cells.every((x) => x == null || x === '—')) continue;
      out += '<div class="k">' + esc(label) + '</div>' + cells.map((x) => '<div class="v">' + (x == null ? '—' : x) + '</div>').join('');
    }
    return out + '</div>';
  }

  // -------------------------------------------------------------- SVG charts
  function niceTicks(lo, hi, n) {
    if (!(hi > lo)) hi = lo + 1;
    const step0 = (hi - lo) / n, mag = Math.pow(10, Math.floor(Math.log10(step0))), nm = step0 / mag;
    const step = (nm < 1.5 ? 1 : nm < 3 ? 2 : nm < 7 ? 5 : 10) * mag, out = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-6; v += step) out.push(+v.toFixed(10));
    return out;
  }
  const tickTxt = (v) => (Math.abs(v) >= 1000 ? (v / 1000).toFixed(Math.abs(v) >= 10000 ? 0 : 1) + 'k' : (Math.abs(v) < 10 && v % 1 ? v.toFixed(1) : String(Math.round(v))));
  // o: {w,h, series:[{pts,cls,axis,area,label}], xlab, ylab, y2lab, marks:[{x,label}], bands:[{x0,x1,label}], xmin,xmax,ymin,ymax,y2min,y2max}
  function chart(o) {
    const W = o.w || 640, H = o.h || 190, L = 46, R = o.y2lab ? 44 : 12, T = 12, B = 34, iw = W - L - R, ih = H - T - B;
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const s of o.series) for (const p of s.pts) {
      if (!has(p[0]) || !has(p[1])) continue;
      x0 = Math.min(x0, p[0]); x1 = Math.max(x1, p[0]);
      if (s.axis === 2) { z0 = Math.min(z0, p[1]); z1 = Math.max(z1, p[1]); } else { y0 = Math.min(y0, p[1]); y1 = Math.max(y1, p[1]); }
    }
    if (!has(x0)) return '<div class="dbx-nodata">no samples recorded</div>';
    if (has(o.xmin)) x0 = o.xmin; if (has(o.xmax)) x1 = o.xmax;
    if (has(o.ymin)) y0 = o.ymin; if (has(o.ymax)) y1 = o.ymax;
    if (has(o.y2min)) z0 = o.y2min; if (has(o.y2max)) z1 = o.y2max;
    if (!has(y0)) { y0 = 0; y1 = 1; }
    if (x1 <= x0) x1 = x0 + 1; if (y1 <= y0) y1 = y0 + 1;
    const py = (y1 - y0) * 0.06; if (!has(o.ymin)) y0 -= (y0 === 0 ? 0 : py * 0.3); if (!has(o.ymax)) y1 += py;
    if (has(z0)) { if (z1 <= z0) z1 = z0 + 1; const pz = (z1 - z0) * 0.06; if (!has(o.y2min)) z0 -= pz * 0.3; if (!has(o.y2max)) z1 += pz; }
    const sx = (x) => L + (x - x0) / (x1 - x0) * iw, sy = (y) => T + ih - (y - y0) / (y1 - y0) * ih, sz = (y) => T + ih - (y - z0) / (z1 - z0) * ih;
    let g = '';
    for (const b of o.bands || []) {
      const a = Math.max(L, sx(b.x0)), z = Math.min(L + iw, sx(b.x1));
      if (z > a) g += '<rect class="band' + (b.cls ? ' ' + b.cls : '') + '" x="' + a.toFixed(1) + '" y="' + T + '" width="' + (z - a).toFixed(1) + '" height="' + ih + '"><title>' + esc(b.label || '') + '</title></rect>';
    }
    for (const v of niceTicks(y0, y1, 4)) g += '<line class="grid" x1="' + L + '" x2="' + (L + iw) + '" y1="' + sy(v).toFixed(1) + '" y2="' + sy(v).toFixed(1) + '"/><text class="ax" x="' + (L - 5) + '" y="' + (sy(v) + 3).toFixed(1) + '" text-anchor="end">' + tickTxt(v) + '</text>';
    if (has(z0)) for (const v of niceTicks(z0, z1, 4)) g += '<text class="ax a2" x="' + (L + iw + 5) + '" y="' + (sz(v) + 3).toFixed(1) + '">' + tickTxt(v) + '</text>';
    // short windows (spool-down close-up) need decimals on the time axis, or neighbouring ticks print the same number
    const xt = niceTicks(x0, x1, Math.max(3, Math.floor(iw / 90))), xStep = xt.length > 1 ? xt[1] - xt[0] : 1;
    const xTxt = (v) => (xStep < 1 ? v.toFixed(xStep < 0.1 ? 2 : 1) : tickTxt(v));
    for (const v of xt) g += '<line class="grid v" x1="' + sx(v).toFixed(1) + '" x2="' + sx(v).toFixed(1) + '" y1="' + T + '" y2="' + (T + ih) + '"/><text class="ax" x="' + sx(v).toFixed(1) + '" y="' + (H - 17) + '" text-anchor="middle">' + xTxt(v) + '</text>';
    for (const s of o.series) {
      const f = s.axis === 2 ? sz : sy, pts = s.pts.filter((p) => has(p[0]) && has(p[1]));
      if (pts.length < 2) continue;
      const d = pts.map((p, i) => (i ? 'L' : 'M') + sx(p[0]).toFixed(1) + ' ' + f(p[1]).toFixed(1)).join('');
      if (s.area) g += '<path class="area ' + (s.cls || 's1') + '" d="' + d + 'L' + sx(pts[pts.length - 1][0]).toFixed(1) + ' ' + (T + ih) + 'L' + sx(pts[0][0]).toFixed(1) + ' ' + (T + ih) + 'Z"/>';
      g += '<path class="ln ' + (s.cls || 's1') + '" d="' + d + '"/>';
    }
    let lastX = -99;
    for (const m of (o.marks || []).slice().sort((a, b) => a.x - b.x)) {
      if (m.x < x0 || m.x > x1) continue;
      const X = sx(m.x);
      g += '<line class="mk" x1="' + X.toFixed(1) + '" x2="' + X.toFixed(1) + '" y1="' + T + '" y2="' + (T + ih) + '"/>';
      const low = X - lastX <= 13;
      if (!low || m.keep) { g += '<text class="mkt" transform="translate(' + (X + 3).toFixed(1) + ' ' + (low ? T + Math.round(ih * 0.5) : T + 4) + ') rotate(90)">' + esc(m.label) + '</text>'; if (!low) lastX = X; }
    }
    const leg = o.series.filter((s) => s.label).map((s, i) => '<span class="lg ' + (s.cls || 's1') + '">' + esc(s.label) + '</span>').join('');
    return '<div class="dbx-chart"><div class="cap"><b>' + esc(o.title || '') + '</b>' + leg + '</div><svg viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet"><rect class="plot" x="' + L + '" y="' + T + '" width="' + iw + '" height="' + ih + '"/>' + g +
      '<text class="axl" x="' + (L + iw / 2) + '" y="' + (H - 4) + '" text-anchor="middle">' + esc(o.xlab || '') + '</text>' + (o.ylab ? '<text class="axl" transform="translate(10 ' + (T + ih / 2) + ') rotate(-90)" text-anchor="middle">' + esc(o.ylab) + '</text>' : '') + (o.y2lab ? '<text class="axl" transform="translate(' + (W - 4) + ' ' + (T + ih / 2) + ') rotate(90)" text-anchor="middle">' + esc(o.y2lab) + '</text>' : '') + '</svg></div>';
  }

  // Polar orbit diagram.
  //  - Orbits that stay above the ground: radial scale exaggerated so a 300 km orbit is visible next to the Earth.
  //  - Any orbit whose perigee is below the surface (e.g. 320 x -2200 km before circularisation): TRUE scale, Earth drawn
  //    at its real size, the part of the ellipse underneath the surface dashed. (Exaggerating a sub-surface perigee
  //    collapses it onto the centre of the disk, which is what the old diagram did.)
  function orbitSvg(orbs, targets) {
    const W = 360, H = 300, cx = W / 2, cy = H / 2, Re = 6371;
    const valid = orbs.filter((o) => o.orbit && has(o.orbit.ha) && has(o.orbit.hp) && has(o.orbit.e));
    const sub = valid.some((o) => o.orbit.hp < 0);
    let g, scaleNote, rv, R0;
    if (sub) {
      let rMax = Re + 50;
      for (const o of valid) rMax = Math.max(rMax, Re + o.orbit.ha);
      if (targets && has(targets.apoKm)) rMax = Math.max(rMax, Re + targets.apoKm);
      const k = 128 / rMax;                                  // px per km
      R0 = Re * k; rv = (altKm) => (Re + altKm) * k;
      scaleNote = 'True scale (1 px ≈ ' + num(1 / k, 0) + ' km). Dashed = part of the orbit below the surface; a perigee below 0 km means this orbit would hit the Earth.';
    } else {
      R0 = 64;
      let maxAlt = 50;
      for (const o of valid) maxAlt = Math.max(maxAlt, o.orbit.ha);
      if (targets && has(targets.apoKm)) maxAlt = Math.max(maxAlt, targets.apoKm);
      const k = 78 / maxAlt;
      rv = (altKm) => R0 + Math.max(altKm, 0) * k;
      scaleNote = 'Radial scale exaggerated ×' + num(k * Re / R0, 0) + ' so a low orbit can be seen.';
    }
    g = '<circle class="earth" cx="' + cx + '" cy="' + cy + '" r="' + R0.toFixed(1) + '"/><text class="ax" x="' + cx + '" y="' + (cy + 4) + '" text-anchor="middle">Earth</text>';
    if (targets && has(targets.periKm)) g += '<circle class="tgt" cx="' + cx + '" cy="' + cy + '" r="' + rv(targets.periKm).toFixed(1) + '"/>' + (has(targets.apoKm) && targets.apoKm !== targets.periKm ? '<circle class="tgt" cx="' + cx + '" cy="' + cy + '" r="' + rv(targets.apoKm).toFixed(1) + '"/>' : '');
    const cls = ['s1', 's2', 's3'];
    valid.forEach((o, n) => {
      const ob = o.orbit, a = (Re + ob.ha + Re + ob.hp) / 2, e = ob.e, p = a * (1 - e * e);
      const runs = []; let cur = null;
      for (let i = 0; i <= 180; i++) {
        const th = i / 180 * Math.PI * 2, r = p / (1 + e * Math.cos(th)), alt = r - Re, rr = rv(alt), under = sub && alt < 0;
        const pt = (cx + rr * Math.cos(th)).toFixed(1) + ' ' + (cy - rr * Math.sin(th)).toFixed(1);
        if (!cur || cur.under !== under) { const prev = cur; cur = { under, d: prev ? 'M' + prev.last + 'L' + pt : 'M' + pt, last: pt }; runs.push(cur); }
        else { cur.d += 'L' + pt; cur.last = pt; }
      }
      for (const r of runs) g += '<path class="ln ' + cls[n % 3] + '"' + (r.under ? ' stroke-dasharray="4 3" opacity="0.8"' : '') + ' d="' + r.d + '"/>';
      if (n === 0) {
        g += '<circle class="pt" cx="' + (cx + rv(ob.hp)).toFixed(1) + '" cy="' + cy + '" r="3.5"/><text class="ax" x="' + (cx + rv(ob.hp) - 8).toFixed(1) + '" y="' + (cy - 8) + '" text-anchor="end">Pe ' + num(ob.hp, apD(ob)) + '</text>' +
          '<circle class="pt" cx="' + (cx - rv(ob.ha)).toFixed(1) + '" cy="' + cy + '" r="3.5"/><text class="ax" x="' + (cx - rv(ob.ha) + 8).toFixed(1) + '" y="' + (cy - 8) + '">Ap ' + num(ob.ha, apD(ob)) + '</text>';
      }
    });
    const leg = orbs.map((o, n) => o.label ? '<span class="lg ' + cls[n % 3] + '">' + esc(o.label) + '</span>' : '').join('') + (targets ? '<span class="lg tg">target ' + num(targets.periKm, 0) + (targets.apoKm !== targets.periKm ? '–' + num(targets.apoKm, 0) : '') + ' km</span>' : '');
    return '<div class="dbx-chart"><div class="cap"><b>Orbit (altitudes, km)</b>' + leg + '</div><svg viewBox="0 0 ' + W + ' ' + H + '"><g>' + g + '</g></svg><div class="dbx-note">' + scaleNote + '</div></div>';
  }

  function gantt() {
    const items = [];
    for (const track of ['rtls', 'main']) {
      for (const a of DB.bounds.filter((b) => b.track === track && b.kind === 'start')) {
        const z = DB.bounds.find((b) => b.track === track && b.kind === 'end' && b.phase === a.phase && b.t >= a.t);
        items.push({ track, phase: a.phase, t0: a.t, t1: z ? z.t : (STATUS && STATUS.simTime) || a.t });
      }
    }
    if (!items.length) return '';
    const lanes = { main: 'Stack / stage', rtls: 'Booster' };
    const t0 = Math.min(...items.map((i) => i.t0)), t1 = Math.max(...items.map((i) => i.t1)), W = 640, L = 78, H = 84, iw = W - L - 8;
    const sx = (t) => L + (t - t0) / Math.max(1, t1 - t0) * iw;
    let g = '';
    ['main', 'rtls'].forEach((tr, li) => {
      const y = 18 + li * 30;
      g += '<text class="ax" x="' + (L - 6) + '" y="' + (y + 15) + '" text-anchor="end">' + lanes[tr] + '</text>';
      for (const it of items.filter((i) => i.track === tr)) {
        const x = sx(it.t0), w = Math.max(1.5, sx(it.t1) - x), burn = /BURN|BOOST/.test(it.phase) && !/COAST|STEER/.test(it.phase);
        g += '<rect class="gb ' + (burn ? 'burn' : '') + '" x="' + x.toFixed(1) + '" y="' + y + '" width="' + w.toFixed(1) + '" height="22" rx="3"><title>' + esc(it.phase) + ' · ' + dur(it.t1 - it.t0) + '</title></rect>';
        if (w > 46) g += '<text class="gt" x="' + (x + 4).toFixed(1) + '" y="' + (y + 15) + '">' + esc(it.phase.replace(/_/g, ' ').toLowerCase().slice(0, Math.floor(w / 5.6))) + '</text>';
      }
    });
    for (const v of niceTicks(0, t1 - t0, 6)) g += '<text class="ax" x="' + sx(t0 + v).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle">' + tickTxt(v) + ' s</text>';
    return '<div class="dbx-chart"><div class="cap"><b>Phase timeline</b><span class="lg gb2">burn phases</span><span class="lg">other phases</span></div><svg viewBox="0 0 ' + W + ' ' + H + '">' + g + '</svg></div>';
  }

  // series helpers --------------------------------------------------------
  const T0 = () => liftT();
  function pts(rows, ix, iy, t0, t1, fx, fy) {
    const out = [];
    for (const r of rows) {
      if (r[0] < t0 || r[0] > t1) continue;
      out.push([fx ? fx(r) : r[ix], fy ? fy(r) : r[iy]]);
    }
    return out;
  }
  const evMarks = (names, t0, t1) => names.map(([n, lbl, role]) => { const m = mark1(n, role); return m && m.t >= t0 && m.t <= t1 ? { x: m.t - T0(), label: lbl } : null; }).filter(Boolean);
  const burnBands = (kinds, idx) => segs().filter((s) => !s.open && kinds.includes(segKind(s)) && (idx == null || s.bodyIdx === idx)).map((s) => ({ x0: s.tStart - T0(), x1: s.tEnd - T0(), label: (s.phase || 'burn') }));

  // -------------------------------------------------------------- burn card
  function burnCard(sg, title) {
    const st = sg.start, en = sg.end;
    let body = tiles([
      tile('Duration', bdur(sg.open ? null : sg.burnS)),
      tile('Engine Δv', num(sg.dvThrust, 3, 'm/s'), 'rocket equation, from thrust and mass'),
      tile('Propellant used', num(sg.fuelUsed, 1, 'kg')),
      tile('Throttle', has(sg.fracMean) ? num(sg.fracMean * 100, 1, '%') : '—', has(sg.fracMin) ? 'min ' + num(sg.fracMin * 100, 1) + ' · max ' + num(sg.fracMax * 100, 1) + ' %' : (has(sg.fracMax) ? 'max ' + num(sg.fracMax * 100, 1) + ' %' : '')),
      tile('Peak thrust', num(sg.thrustPeak / 1000, 1, 'kN'), sg.nOnMax ? sg.nOnMax + ' engine' + (sg.nOnMax > 1 ? 's' : '') : ''),
      sg.gPeak > 0.01 || sg.qPeak > 0.05 ? tile('Peak load in burn', num(sg.gPeak, 3, 'g'), sg.qPeak > 0.05 ? 'Q ' + num(sg.qPeak, 3, 'kPa') : '') : '',
    ]);
    const cu = sg.cut;
    if (cu) body += tiles([
      tile('At cutoff', num(cu.throttle * 100, 1, '%') + ' · ' + num(cu.thrust / 1000, 1, 'kN'), 'last tick before the engine-off command ' + fmtT(has(cu.tPlus) ? cu.tPlus : cu.t) + ' · spool-down ' + bdur(cu.spoolDownS)),
      tile('Load at cutoff', num(cu.g, 3, 'g'), 'mass ' + num(cu.mass, 1, 'kg') + ' · vertical speed ' + sgn(cu.vr, 3, 'm/s')),
      has(sg.gPeakT) ? tile('Peak load at', fmtT(sg.gPeakT - liftT()), num(sg.gPeak, 3, 'g') + (has(sg.gPeakThr) ? ' · throttle ' + num(sg.gPeakThr * 100, 1, '%') : '') + ' · mass ' + num(sg.gPeakM, 1, 'kg')) : '',
    ]);
    body += stateTable([{ label: 'Ignition (spool-up begins)', st }, { label: 'Full shutdown', st: en }]);
    return card(title, body, sg.open ? badge('in progress') : fmtT(tOf(st)) + ' → ' + fmtT(tOf(en)));
  }

  // ------------------------------------------------------------------ sections
  function secOverview() {
    if (!DB || !mark1('LIFTOFF')) return null;
    return { id: 'summary', icon: '◎', title: 'Overview', html() {
      const t = (STATUS && STATUS.simTime), lo = liftT();
      const lastC = DB.contacts;
      const bC = lastC.find((c) => c.role === 'booster'), paySep = mark1('PAYLOAD_SEPARATED'), meco = mark1('MECO');
      const fair = marks('FAIRING_SPLASHDOWN');
      let o = tiles([
        tile('Mission time', fmtT(has(t) ? t - lo : null), esc(((DB.meta && DB.meta.guide) || '') + '')),
        tile('Booster', bC ? esc(bC.result === 'crashed' ? 'Crashed' : 'Landed') : 'In flight', bC && bC.pad ? sgn(bC.pad.offsetM, 3, 'm') + ' from pad centre' : ''),
        tile('Fairing', fair.length ? fair.length + ' splashdown' + (fair.length > 1 ? 's' : '') : 'In flight'),
        tile('Payload orbit', paySep && paySep.state.orbit ? orbTxt(paySep.state.orbit) : '—', paySep ? 'e = ' + eTxt(paySep.state.orbit.e) + ' · final, after separation' : 'awaiting payload separation'),
        meco ? tile('MECO', fmtT(tOf(meco.state)), altTxt(meco.state.alt) + ' · ' + num(meco.state.vEf, 3, 'm/s')) : '',
        tile('Fast-forward', ffUsed ? 'used' : 'not used'),
      ]);
      o += gantt();
      const ev = DB.marks.slice().sort((a, b) => a.t - b.t);
      o += card('Event log', '<div class="dbx-st ev" style="--n:3"><div class="h">Event</div><div class="h">Time</div><div class="h">Body</div><div class="h">Alt · speed (Earth-fixed)</div>' +
        ev.map((m) => '<div class="k">' + esc(m.name.replace(/_/g, ' ').toLowerCase()) + '</div><div class="v">' + fmtT(tOf(m.state)) + '</div><div class="v">' + esc(m.role) + '</div><div class="v">' + altTxt(m.state.alt) + ' · ' + num(m.state.vEf, 3, 'm/s') + '</div>').join('') + '</div>', ev.length + ' events');
      // propellant / Δv per phase
      const rows = [];
      for (const tr of ['main', 'rtls']) for (const a of DB.bounds.filter((b) => b.track === tr && b.kind === 'start')) {
        const z = DB.bounds.find((b) => b.track === tr && b.kind === 'end' && b.phase === a.phase && b.t >= a.t); if (!z) continue;
        const ca = a.state.cum, cz = z.state.cum; if (!ca || !cz) continue;
        const f = cz.fuelUsed - ca.fuelUsed, dv = cz.dvThrust - ca.dvThrust, rc = cz.dvRcs - ca.dvRcs;
        if (f < 1 && dv < 0.5 && rc < 0.05) continue;
        rows.push({ t0: a.t, ph: a.phase, tr, len: z.t - a.t, f, dv, rc });
      }
      rows.sort((a, b) => a.t0 - b.t0);
      if (rows.length) o += card('Propellant and Δv by phase', '<div class="dbx-st" style="--n:4"><div class="h">Phase</div><div class="h">Length</div><div class="h">Propellant</div><div class="h">Engine Δv</div><div class="h">RCS Δv</div>' +
        rows.map((r) => '<div class="k">' + esc(r.ph.replace(/_/g, ' ').toLowerCase()) + '<small>' + (r.tr === 'rtls' ? 'booster' : 'stack/stage') + '</small></div><div class="v">' + dur(r.len) + '</div><div class="v">' + num(r.f, 1, 'kg') + '</div><div class="v">' + num(r.dv, 3, 'm/s') + '</div><div class="v">' + num(r.rc, 3, 'm/s') + '</div>').join('') + '</div>', 'difference of running counters');
      const w = DB.meta && DB.meta.wind, tg = DB.meta && DB.meta.targets, pl = DB.meta && DB.meta.payload;
      o += card('Run conditions', kvs([
        kv('Guide', esc((DB.meta && DB.meta.guide) || '—')),
        tg ? kv('Target orbit', num(tg.periKm, 0) + ' × ' + num(tg.apoKm, 0) + ' km') : '',
        pl ? kv('Payload', esc(pl.name || 'payload'), num(pl.mass, 0, 'kg') + (pl.width ? ' · ' + num(pl.width, 1) + ' × ' + num(pl.height, 1) + ' m' : '')) : '',
        w ? kv('Wind', w.enabled ? num(w.speed, 1, 'm/s') + ' @ ' + num(w.directionDeg, 0, '°') : 'off') : '',
        kv('Fast-forward used', ffUsed ? 'yes — state carried through' : 'no (this session)'),
        kv('Physics step', (typeof CONFIG !== 'undefined' && CONFIG.DT) ? num(CONFIG.DT * 1000, 2, 'ms') : '—'),
      ]) + note('Earth-fixed speeds are relative to the rotating ground, inertial speeds to the non-rotating frame. Altitude is above mean sea level unless marked. Engine Δv is ∫ thrust/mass dt; RCS Δv is the sensed acceleration while the main engines are off above 100 km.'));
      return o;
    } };
  }

  function secAscent() {
    const meco = mark1('MECO'), sep = marks('STAGE_SEPARATION');
    if (!meco || !sep.length) return null;
    return { id: 'ascent', icon: '▲', title: 'Booster · Ascent', html() {
      const asc = segs().find((s) => !s.open && s.bodyIdx === meco.bodyIdx && s.tEnd <= meco.t + 1) || segsOf('ascent').find((s) => !s.open);
      const maxq = mark1('MAX_Q'), lo = liftT(), sepSt = sep.find((m) => m.role === 'stage') || sep[0];
      const flip = bound1('rtls', 'FLIP', 'start');
      let o = tiles([
        maxq ? tile('Max-Q', num(maxq.peakQ_kPa, 3, 'kPa'), fmtT(maxq.t - lo) + ' · ' + altTxt(maxq.state.alt)) : '',
        tile('MECO', fmtT(tOf(meco.state)), altTxt(meco.state.alt) + ' · ' + num(meco.state.vEf, 3, 'm/s')),
        tile('Stage separation', fmtT(tOf(sepSt.state)), 'MECO + ' + dur(sepSt.t - meco.t)),
        asc ? tile('Ascent burn', bdur(asc.burnS), 'engine Δv ' + num(asc.dvThrust, 3, 'm/s')) : '',
        asc ? tile('Peak G', num(asc.gPeak, 3, 'g'), 'propellant used ' + num(asc.fuelUsed, 1, 'kg')) : '',
        tile('Downrange at MECO', num(meco.state.downrangeKm, 3, 'km'), 'γ ' + num(meco.state.gamma, 4, '°')),
      ]);
      const rows = rowsOf(meco.bodyIdx), tEnd = (sepSt.t || meco.t) + 60;
      const marksA = evMarks([['MAX_Q', 'max-Q'], ['MECO', 'MECO'], ['STAGE_SEPARATION', 'separation', 'stage'], ['FAIRING_DEPLOY', 'fairing'], ['KARMAN_UP', 'Kármán', 'stage']], lo, tEnd);
      const bands = burnBands(['ascent'], meco.bodyIdx);
      o += grid2(
        chart({ title: 'Altitude', xlab: 'T+ (s)', ylab: 'km', series: [{ pts: pts(rows, 0, 0, lo, tEnd, (r) => r[0] - lo, (r) => r[1] / 1000), cls: 's1', area: true }], marks: marksA, bands }),
        chart({ title: 'Speed (Earth-fixed) and throttle', xlab: 'T+ (s)', ylab: 'm/s', y2lab: '% throttle', series: [{ pts: pts(rows, 0, 0, lo, tEnd, (r) => r[0] - lo, (r) => r[2]), cls: 's2' }, { pts: pts(rows, 0, 0, lo, tEnd, (r) => r[0] - lo, (r) => r[4] * 100), cls: 's3', axis: 2 }], marks: marksA, bands, y2min: 0, y2max: 105 }));
      o += card('State at MECO and separation', stateTable([{ label: 'MECO', st: meco.state }, { label: 'Separation · stage', st: sepSt.state }, { label: 'Booster · flip start', st: flip && flip.state }]));
      if (asc) o += burnCard(asc, 'Ascent burn');
      return o;
    } };
  }

  function secReturn() {
    const bb = segsOf('boostback').filter((s) => !s.open), en = segsOf('entry').filter((s) => !s.open);
    if (!en.length && !bb.length) return null;
    if (!bound1('rtls', 'PRE_ENTRY_STEER', 'start') && !en.length) return null;
    return { id: 'return', icon: '↩', title: 'Booster · Return', html() {
      const bi = boosterIdx(), ap = marks('APOGEE_CROSS').find((m) => m.role === 'booster'), gf = mark1('GRID_FINS_DEPLOY');
      const flip = bound1('rtls', 'FLIP', 'start');
      let o = tiles([
        flip ? tile('Flip', fmtT(tOf(flip.state)), altTxt(flip.state.alt)) : '',
        bb.length ? tile('Boostback', bdur(bb.reduce((a, s) => a + s.burnS, 0)), 'Δv ' + num(bb.reduce((a, s) => a + s.dvThrust, 0), 3, 'm/s')) : '',
        ap ? tile('Booster apogee', altTxt(ap.state.alt), fmtT(tOf(ap.state))) : '',
        en.length ? tile('Entry burn', bdur(en.reduce((a, s) => a + s.burnS, 0)), 'Δv ' + num(en.reduce((a, s) => a + s.dvThrust, 0), 3, 'm/s') + ' · ' + altTxt(en[0].start.alt) + ' → ' + altTxt(en[en.length - 1].end.alt)) : '',
        en.length ? tile('Entry burn start', fmtT(tOf(en[0].start)), num(en[0].start.vEf, 3, 'm/s') + ' · γ ' + num(en[0].start.gamma, 4, '°')) : '',
        gf ? tile('Grid fins', fmtT(tOf(gf.state)), altTxt(gf.state.alt)) : '',
      ]);
      // path: ascent of the stack (before separation) + the booster's own series
      const sepT = (mark1('STAGE_SEPARATION') || {}).t || 0;
      const a0 = rowsOf(0).filter((r) => r[0] <= sepT), a1 = bi != null && bi !== 0 ? rowsOf(bi) : [];
      const path = a0.concat(a1).map((r) => [r[3], r[1] / 1000, r[0], r[4]]);
      const bandsP = [];
      const hot = segs().filter((s) => !s.open && s.role === 'booster' && ['boostback', 'entry', 'landing'].includes(segKind(s)));
      const burnPts = hot.map((s) => ({ cls: segKind(s) === 'landing' ? 's3' : 's2', pts: a1.filter((r) => r[0] >= s.tStart && r[0] <= s.tEnd + 1).map((r) => [r[3], r[1] / 1000]) }));
      o += chart({ title: 'Booster path — downrange vs altitude', xlab: 'downrange (km, Earth-fixed)', ylab: 'altitude (km)', h: 230, series: [{ pts: path.map((p) => [p[0], p[1]]), cls: 's1', label: 'coast / ascent' }].concat(burnPts.filter((b) => b.pts.length > 1).map((b, i) => ({ pts: b.pts, cls: b.cls, label: i === 0 ? 'burns' : '' }))) });
      if (a1.length) {
        const t0 = a1[0][0], t1 = a1[a1.length - 1][0];
        o += chart({ title: 'Booster speed and altitude', xlab: 'T+ (s)', ylab: 'm/s', y2lab: 'km', series: [{ pts: pts(a1, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[2]), cls: 's2', label: 'speed' }, { pts: pts(a1, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[1] / 1000), cls: 's1', axis: 2, label: 'altitude' }], bands: burnBands(['boostback', 'entry', 'landing'], bi), marks: evMarks([['APOGEE_CROSS', 'apogee', 'booster'], ['KARMAN_DOWN', 'Kármán', 'booster'], ['ENTRY_BURN_START', 'entry'], ['LANDING_BURN', 'landing']], t0, t1) });
      }
      o += gantt();
      bb.forEach((s) => { o += burnCard(s, 'Boostback burn'); });
      en.forEach((s) => { o += burnCard(s, 'Entry burn'); });
      return o;
    } };
  }

  function secLanding() {
    const c = contacts('booster')[0];
    if (!c) return null;
    // after touchdown the engine is still spooling down: wait for engine-off so the sheet is complete
    if (c.result !== 'crashed' && segsOf('landing').some((s) => s.open)) return null;
    return { id: 'landing', icon: '⤓', title: 'Booster · Landing', html() {
      const lb = segsOf('landing').filter((s) => !s.open), legs = mark1('LEGS_DEPLOY'), p = c.pre, po = c.post, bi = c.bodyIdx;
      const crashed = c.result === 'crashed';
      let o = tiles([
        tile('Result', crashed ? 'Crashed' : (c.settled ? 'Landed · settled' : 'Landed'), 'contact at ' + fmtT(c.tPlus != null ? c.tPlus : c.t), crashed ? 'bad' : 'good'),
        p ? tile('Vertical speed', sgn(p.vVert, 3, 'm/s'), 'last tick before contact') : '',
        p ? tile('Horizontal speed', sgn(p.vHoriz, 3, 'm/s'), 'Earth-fixed') : '',
        p ? tile('Tilt', sgn(p.tilt, 3, '°'), 'rate ' + sgn(p.omega, 4, '°/s')) : '',
        c.pad ? tile('Pad offset', sgn(c.pad.offsetM, 3, 'm'), esc(c.pad.name || c.pad.id || 'pad') + ' · east +') : '',
        tile('Propellant left', num(po.fuel, 1, 'kg'), 'mass ' + num(po.mass, 1, 'kg')),
      ]);
      const rows = rowsOf(bi), tc = c.t, t0 = tc - 75;
      const off = lb.length ? lb[lb.length - 1].tEnd : null;             // thrust and mass flow reached zero
      const t1 = Math.max(tc + 2, has(off) ? off + 0.5 : tc + 2);
      const lbBands = lb.map((s) => ({ x0: s.tStart - T0(), x1: s.tEnd - T0(), label: 'landing burn' }));
      const endMarks = [{ x: tc - T0(), label: 'touchdown', keep: true }].concat(has(off) ? [{ x: off - T0(), label: 'engine off', keep: true }] : []);
      o += grid2(
        chart({ title: 'Final descent — altitude and vertical speed', xlab: 'T+ (s)', ylab: 'm', y2lab: 'm/s', series: [{ pts: pts(rows, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[1]), cls: 's1', area: true, label: 'altitude' }, { pts: pts(rows, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[5]), cls: 's2', axis: 2, label: 'vertical speed' }], bands: lbBands, marks: evMarks([['LANDING_BURN', 'ignition'], ['LEGS_DEPLOY', 'legs']], t0, t1).concat(endMarks) }),
        chart({ title: 'Final descent — tilt and horizontal speed', xlab: 'T+ (s)', ylab: '°', y2lab: 'm/s', series: [{ pts: pts(rows, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[8]), cls: 's3', label: 'tilt' }, { pts: pts(rows, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[9]), cls: 's2', axis: 2, label: 'horizontal speed (east +)' }], bands: lbBands, marks: endMarks }));
      // the whole landing burn, ignition → thrust and mass flow zero
      if (has(off)) {
        const b0 = lb[0].tStart, burnMarks = [{ x: b0 - T0(), label: 'ignition', keep: true }].concat(endMarks);
        o += chart({ title: 'Landing burn, ignition → engine off — thrust and mass flow', xlab: 'T+ (s)', ylab: 'kN', y2lab: 'kg/s', series: [{ pts: pts(rows, 0, 0, b0 - 0.5, off + 0.5, (r) => r[0] - T0(), (r) => r[6] / 1000), cls: 's3', area: true, label: 'thrust' }, { pts: pts(rows, 0, 0, b0 - 0.5, off + 0.5, (r) => r[0] - T0(), (r) => r[7]), cls: 's2', axis: 2, label: 'mass flow' }], ymin: 0, y2min: 0, marks: burnMarks });
      }
      lb.forEach((s) => { o += burnCard(s, 'Landing burn'); });
      const b = po && po.cum;
      o += card('Touchdown detail', kvs([
        kv('Altitude at last tick', p ? num(p.altMSL, 3, 'm') : '—', 'above sea level'),
        kv('Pre-contact speed', p ? num(p.vEf, 3, 'm/s') : '—', 'vertical ' + (p ? sgn(p.vVert, 3) : '—') + ' · horizontal ' + (p ? sgn(p.vHoriz, 3) : '—')),
        p && has(p.legs) ? kv('Legs deployed', num(p.legs * 100, 1, '%')) : '',
        legs ? kv('Legs deploy', fmtT(tOf(legs.state)), 'altitude ' + num(has(legs.state.altAGL) ? legs.state.altAGL : legs.state.alt, 3, 'm')) : '',
        kv('MECO → contact', dur(c.t - ((mark1('MECO') || {}).t || c.t))),
      ]));
      if (b) o += card('Booster totals, liftoff → touchdown', tiles([
        tile('Propellant used', num(b.fuelUsed, 1, 'kg')), tile('Engine Δv', num(b.dvThrust, 3, 'm/s')), tile('Engine burn time', bdur(b.burnT)), tile('RCS Δv (sensed)', num(b.dvRcs, 3, 'm/s'))]));
      return o;
    } };
  }

  function secFairing() {
    const sp = marks('FAIRING_SPLASHDOWN'), simT = STATUS && STATUS.simTime;
    if (!sp.length || !(sp.length >= 2 || (has(simT) && simT - sp[0].t > 120))) return null;
    return { id: 'fairing', icon: '◖◗', title: 'Fairing', html() {
      const dep = mark1('FAIRING_DEPLOY');
      const halves = sp.map((s) => {
        const cd = marks('CHUTE_DEPLOY').find((m) => m.bodyIdx === s.bodyIdx) || marks('CHUTE_DEPLOY').find((m) => m.side === s.side);
        return { label: 'Half ' + esc(s.side != null ? s.side : s.bodyIdx), s, cd, ct: contacts('fairing').find((c) => c.bodyIdx === s.bodyIdx) };
      });
      let o = tiles([
        dep ? tile('Deploy', fmtT(tOf(dep.state)), altTxt(dep.state.alt) + ' · ' + num(dep.state.vEf, 3, 'm/s')) : '',
        ...halves.map((h) => tile(h.label + ' · splashdown', num(h.s.state.downrangeKm, 3, 'km'), (h.ct && h.ct.pre ? num(h.ct.pre.vEf, 3, 'm/s') + ' at impact · ' : '') + fmtT(tOf(h.s.state)))),
        halves.length > 1 && has(halves[0].s.state.downrangeKm) ? tile('Half separation', num(Math.abs(halves[0].s.state.downrangeKm - halves[1].s.state.downrangeKm), 3, 'km'), 'downrange difference') : '',
      ]);
      o += chart({ title: 'Fairing paths — downrange vs altitude', xlab: 'downrange (km)', ylab: 'altitude (km)', h: 210, series: halves.map((h, i) => ({ pts: rowsOf(h.s.bodyIdx).map((r) => [r[3], r[1] / 1000]), cls: ['s2', 's3'][i % 2], label: h.label })) });
      o += card('Chute deploy and splashdown', stateTable(halves.map((h) => ({ label: h.label + ' · chute', st: h.cd && h.cd.state })).concat(halves.map((h) => ({ label: h.label + ' · splash', st: h.s.state })))));
      o += card('Impact', kvs(halves.flatMap((h) => [h.cd ? kv(h.label + ' · time under chute', dur(h.s.t - h.cd.t)) : '', h.ct && h.ct.pre ? kv(h.label + ' · impact speed', num(h.ct.pre.vEf, 3, 'm/s'), 'vertical ' + sgn(h.ct.pre.vVert, 3) + ' · horizontal ' + sgn(h.ct.pre.vHoriz, 3)) : ''])));
      return o;
    } };
  }

  function stageBurnData() {
    return { burns: segsOf('stage').filter((s) => !s.open), rcsS: bound1('main', 'RCS_BOOST', 'start'), rcsE: bound1('main', 'RCS_BOOST', 'end') };
  }
  function secStageBurn() {
    const d = stageBurnData();
    if (!d.burns.length || !d.rcsE) return null;
    return { id: 'stageburn', icon: '▲', title: 'Stage · Burn & shutdown', html() {
      const first = d.burns[0], last = d.burns[d.burns.length - 1], endSt = d.rcsE.state, tg = DB.meta && DB.meta.targets;
      const rcsDv = d.rcsS && endSt.cum && d.rcsS.state.cum ? endSt.cum.dvRcs - d.rcsS.state.cum.dvRcs : null;
      const margin = has(endSt.dvAvail) && endSt.dv && has(endSt.dv.dvCircApo) ? endSt.dvAvail - endSt.dv.dvCircApo : null;
      let o = tiles([
        tile('Ignition', fmtT(tOf(first.start)), altTxt(first.start.alt) + ' · ' + num(first.start.vEf, 3, 'm/s')),
        tile('Main-engine cutoff', fmtT(tOf(last.end)), 'burn ' + bdur(d.burns.reduce((a, s) => a + s.burnS, 0))),
        tile('RCS boost', d.rcsS ? bdur(d.rcsE.t - d.rcsS.t) : '—', has(rcsDv) ? 'Δv sensed ' + num(rcsDv, 3, 'm/s') : ''),
        tile('Full shutdown', fmtT(tOf(endSt)), 'end of the stage burn'),
        tile('Orbit at shutdown', endSt.orbit ? orbTxt(endSt.orbit) : '—', endSt.orbit ? 'e = ' + eTxt(endSt.orbit.e) + ' · P = ' + perTxt(endSt.orbit.period) : ''),
        tile('Engine Δv', num(d.burns.reduce((a, s) => a + s.dvThrust, 0), 3, 'm/s'), 'propellant ' + num(d.burns.reduce((a, s) => a + s.fuelUsed, 0), 1, 'kg')),
      ]);
      if (endSt.dv) {
        o += card('Δv still needed', tiles([
          tile('Circularise at apogee', num(endSt.dv.dvCircApo, 3, 'm/s'), 'prograde burn at apogee'),
          has(endSt.dv.dvToTargetPeri) ? tile('Raise perigee to target', sgn(endSt.dv.dvToTargetPeri, 3, 'm/s'), tg ? 'target ' + num(tg.periKm, 0) + ' km' : '') : '',
          has(endSt.dvAvail) ? tile('Available', num(endSt.dvAvail, 3, 'm/s'), 'remaining propellant, rocket equation') : '',
          has(margin) ? tile('Margin', sgn(margin, 3, 'm/s'), 'available − circularise') : '',
          tg && endSt.orbit ? tile('Apogee vs target', sgn(endSt.orbit.ha - tg.apoKm, apD(endSt.orbit), 'km')) : '',
          tg && endSt.orbit ? tile('Perigee vs target', sgn(endSt.orbit.hp - tg.periKm, apD(endSt.orbit), 'km')) : '',
        ]), tg ? 'target ' + num(tg.periKm, 0) + ' × ' + num(tg.apoKm, 0) + ' km' : '');
      }
      const si = first.bodyIdx, rows = rowsOf(si), t0 = first.tStart - 20, t1 = d.rcsE.t + 20;
      const bands = d.burns.map((s) => ({ x0: s.tStart - T0(), x1: s.tEnd - T0(), label: 'stage burn' })).concat(d.rcsS ? [{ x0: d.rcsS.t - T0(), x1: d.rcsE.t - T0(), label: 'RCS boost', cls: 'alt' }] : []);
      o += grid2(
        chart({ title: 'Stage altitude and speed', xlab: 'T+ (s)', ylab: 'km', y2lab: 'm/s', series: [{ pts: pts(rows, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[1] / 1000), cls: 's1', area: true, label: 'altitude' }, { pts: pts(rows, 0, 0, t0, t1, (r) => r[0] - T0(), (r) => r[2]), cls: 's2', axis: 2, label: 'speed' }], bands }),
        orbitSvg([{ orbit: first.start.orbit && first.start.alt > 80000 ? first.start.orbit : null, label: 'at ignition' }, { orbit: endSt.orbit, label: 'at shutdown' }].filter((x) => x.orbit), tg));
      o += card('State at ignition, cutoff and full shutdown', stateTable([{ label: 'Ignition', st: first.start }, { label: 'Main cutoff', st: last.end }, { label: 'Full shutdown', st: endSt }]));
      const tot = endSt.cum;
      if (tot) o += note('Stage totals so far — propellant used ' + num(tot.fuelUsed, 1, 'kg') + ' (from liftoff, whole stack) · engine Δv ' + num(tot.dvThrust, 3, 'm/s') + ' · RCS Δv ' + num(tot.dvRcs, 3, 'm/s') + '.');
      d.burns.forEach((s) => { o += burnCard(s, 'Stage burn · detail'); });
      return o;
    } };
  }

  function secCirc() {
    const cs = segsOf('circ');
    if (!cs.length || !cs.every((s) => !s.open)) return null;
    return { id: 'circ', icon: '◯', title: 'Stage · Circularisation', html() {
      const sb = stageBurnData(), pred = sb.rcsE && sb.rcsE.state.dv ? sb.rcsE.state.dv.dvCircApo : null;
      const done = cs.reduce((a, s) => a + s.dvThrust, 0), last = cs[cs.length - 1], tg = DB.meta && DB.meta.targets;
      let o = tiles([
        tile('Δv executed', num(done, 3, 'm/s'), has(pred) ? 'predicted ' + num(pred, 3) + ' · difference ' + sgn(done - pred, 3) : ''),
        tile('Burn time', bdur(cs.reduce((a, s) => a + s.burnS, 0)), 'propellant ' + num(cs.reduce((a, s) => a + s.fuelUsed, 0), 1, 'kg')),
        last.end && last.end.orbit ? tile('Resulting orbit', orbTxt(last.end.orbit), 'e = ' + eTxt(last.end.orbit.e)) : '',
        tg && last.end && last.end.orbit ? tile('Stage vs target', sgn(last.end.orbit.hp - tg.periKm, apD(last.end.orbit)) + ' / ' + sgn(last.end.orbit.ha - tg.apoKm, apD(last.end.orbit)) + ' km', 'perigee / apogee' + (has(DB.meta && DB.meta.kickMps) ? ' · stage ends ≈' + num(DB.meta.kickMps, 3) + ' m/s short on purpose (payload kick)' : '')) : '',
        last.end ? tile('Propellant left', num(last.end.fuel, 1, 'kg'), has(last.end.dvAvail) ? 'Δv reserve ' + num(last.end.dvAvail, 3, 'm/s') : '') : '',
      ]);
      o += orbitSvg([{ orbit: sb.rcsE && sb.rcsE.state.orbit, label: 'before' }, { orbit: last.end && last.end.orbit, label: 'after' }].filter((x) => x.orbit), tg);
      cs.forEach((s) => { o += burnCard(s, 'Circularisation burn'); });
      return o;
    } };
  }

  const _decayCache = {};
  function decayRuns(orb, pl) {
    const key = [orb.hp, orb.ha, pl && pl.mass, pl && pl.width, pl && pl.height].join('|');
    if (_decayCache[key]) return _decayCache[key];
    const area = pl ? GuideDebrief.payloadArea(pl.width, pl.height) : null, cd = 2.2;
    const assumed = !(area && pl.mass > 0), B = assumed ? 0.015 : cd * area / pl.mass;
    const runs = [['Solar minimum', 0.3, 's3'], ['Mean activity', 1, 's1'], ['Solar maximum', 3.5, 's2']].map(([name, sc, cls]) => ({ name, cls, r: GuideDebrief.decayEstimate({ hp: orb.hp, ha: orb.ha, B, densScale: sc }) }));
    return (_decayCache[key] = { runs, B, area, cd, assumed });
  }

  // Final payload orbit = the PAYLOAD body right after the physical separation (eject kick included).
  // Guidance requests the release (PAYLOAD_RELEASE) but physics only separates once the engines have spooled
  // down, and the stage is deliberately flown to (target − kick), so neither the request time nor the circularisation-end
  // orbit is the payload's orbit.
  function circEndState() {
    const cs = segsOf('circ').filter((s) => !s.open);
    if (cs.length) return cs[cs.length - 1].end;
    const o = mark1('ORBIT_ACHIEVED'); return o ? o.state : null;
  }
  function secPreOrbit() {
    if (mark1('PAYLOAD_SEPARATED')) return null;
    const req = mark1('PAYLOAD_RELEASE');
    const src = circEndState() || (req && req.state);
    if (!src || !src.orbit || !has(src.orbit.ha)) return null;
    const now = STATUS && STATUS.simTime, late = !!(req && has(now) && has(req.t) && now - req.t > 8);   // separation should follow within a few seconds
    return { id: 'orbitpre', icon: '◌', title: late ? 'Stage · Orbit at release (separation not recorded)' : 'Stage · Orbit before release', quiet: !late, html() {
      const ob = src.orbit, tg = DB.meta && DB.meta.targets, kick = DB.meta && DB.meta.kickMps;
      let o = tiles([
        tile('Stage orbit', orbTxt(ob), (circEndState() ? 'after circularisation' : 'at release request') + ' · provisional', 'accent'),
        tile('Eccentricity', eTxt(ob.e), 'period ' + perTxt(ob.period)),
        tg ? tile('Stage vs target', sgn(ob.hp - tg.periKm, apD(ob)) + ' / ' + sgn(ob.ha - tg.apoKm, apD(ob)) + ' km', 'perigee / apogee') : '',
        tile('Time', fmtT(tOf(src)), circEndState() ? 'full engine shutdown' : 'release requested'),
      ]);
      if (late) o += note('<b>The payload separation was not recorded</b> although the release was requested ' + dur(now - req.t) + ' ago. The final payload orbit needs the separation record; the numbers here are the stage orbit only.' + recorderDiag());
      o += note('This is the <b>stage</b>, not the payload. Guidance ends the stage ' + (has(kick) ? 'about ' + num(kick, 3, 'm/s') + ' ' : '') + 'below the target speed on purpose, so that the payload eject kick brings the payload onto the target orbit. The final payload orbit (and its decay estimate) is recorded at physical separation, when the payload becomes its own body.');
      o += orbitSvg([{ orbit: ob, label: 'stage' }], tg);
      return o;
    } };
  }
  function recorderDiag() {
    const d = DB && DB.diag; if (!d) return '';
    return ' <br><small>Recorder: ' + d.n + ' ticks, last at ' + fmtT(d.lastT - liftT()) + (d.errs ? ', <b>' + d.errs + ' errors</b>: ' + esc((d.err && d.err.msg) || (d.drive && d.drive.msg) || '?') : ', no errors') + '.</small>';
  }

  function secPayload() {
    const sep = mark1('PAYLOAD_SEPARATED');
    if (!sep || !sep.state.orbit || !has(sep.state.orbit.ha)) return null;
    return { id: 'payload', icon: '✦', title: 'Payload · Final orbit', html() {
      const s = sep.state, ob = s.orbit, stg = sep.stageAfter, tg = DB.meta && DB.meta.targets, pl = DB.meta && DB.meta.payload, kick = DB.meta && DB.meta.kickMps;
      const req = mark1('PAYLOAD_RELEASE'), opn = mark1('PAYLOAD_OPEN'), pre = circEndState();
      const D = decayRuns(ob, pl), mean = D.runs[1].r, lo = D.runs[0].r, hi = D.runs[2].r;
      const yrs = Math.max(...D.runs.map((x) => (x.r ? x.r.days : 0))) > 900;
      let o = tiles([
        tile('Final payload orbit', orbTxt(ob), 'perigee × apogee, after separation and eject kick', 'accent'),
        tile('Eccentricity', eTxt(ob.e), 'period ' + perTxt(ob.period)),
        tg ? tile('Error vs target', sgn(ob.hp - tg.periKm, apD(ob)) + ' / ' + sgn(ob.ha - tg.apoKm, apD(ob)) + ' km', 'perigee / apogee · target ' + num(tg.periKm, 0) + ' × ' + num(tg.apoKm, 0)) : '',
        tile('Orbital speed', num(s.vI, 3, 'm/s'), 'inertial · γ ' + num(s.gamma, 4, '°')),
        tile('Separation', fmtT(tOf(s)), req ? 'requested ' + fmtT(tOf(req.state)) + ' · +' + dur(sep.t - req.t) + ' (engines spooling down)' : ''),
        has(sep.sepSpeed) ? tile('Eject speed', num(sep.sepSpeed, 3, 'm/s'), 'relative to the stage' + (has(kick) ? ' · design kick ' + num(kick, 3) : '')) : '',
        tile('Tip-off rate', sgn(s.omega, 4, '°/s'), 'tilt ' + sgn(s.tilt, 3, '°')),
        tile('Estimated orbital lifetime', lifeTxt(mean), 'mean solar activity · range ' + lifeTxt(lo) + ' – ' + lifeTxt(hi), 'accent'),
        opn ? tile('Payload opened', '+' + dur(opn.t - sep.t), 'after separation') : '',
      ]);
      o += grid2(
        orbitSvg([{ orbit: ob, label: 'payload' }].concat(stg && stg.orbit ? [{ orbit: stg.orbit, label: 'stage' }] : []), tg),
        chart({ title: 'Orbit decay estimate — perigee altitude', xlab: yrs ? 'years after separation' : 'days after separation', ylab: 'km', h: 250, series: D.runs.map((x) => ({ pts: x.r ? x.r.track.map((p) => [yrs ? p[0] / 365.25 : p[0], Math.max(p[1], 100)]) : [], cls: x.cls, label: x.name })), ymax: ob.ha + 20, ymin: 80 }));
      o += card('What the separation did to the orbit', stateTable([{ label: 'Stage · end of circularisation', st: pre }, { label: 'Stage · at separation', st: stg }, { label: 'Payload · at separation', st: s }]),
        has(sep.sepSpeed) ? 'payload moves ' + num(sep.sepSpeed, 3, 'm/s') + ' relative to the stage' : '');
      o += card('Orbit decay estimate', tiles(D.runs.map((x) => tile(x.name, lifeTxt(x.r), x.r && x.r.reentered ? 're-entry below 100 km' : 'beyond ' + num(x.r ? x.r.years : 0, 0) + ' y', x.cls === 's1' ? 'accent' : ''))) +
        kvs([
          kv('Payload', pl ? esc(pl.name || 'payload') : 'not recorded', pl ? num(pl.mass, 0, 'kg') + (pl.width ? ' · ' + num(pl.width, 2) + ' × ' + num(pl.height, 2) + ' m' : '') : ''),
          kv('Mean cross-section', D.area ? num(D.area, 2, 'm²') : 'assumed', 'tumbling average (surface area / 4)'),
          kv('Ballistic coefficient', num(1 / D.B, 0, 'kg/m²'), 'Cd = ' + num(D.cd, 1) + (D.assumed ? ' · mass/size not recorded, B assumed' : '')),
        ]) + note('Estimate: orbit-averaged drag decay in a static exponential atmosphere (mean solar activity; ×0.3 and ×3.5 density for solar min/max), non-rotating air, constant Cd, no third-body or J2 effects. Re-entry is counted below 100 km. Treat it as an order-of-magnitude figure, not a prediction.'), 'model');
      const cum = s.cum;
      if (cum) o += note('Whole-vehicle totals up to separation: propellant used ' + num(cum.fuelUsed, 1, 'kg') + ' · engine Δv ' + num(cum.dvThrust, 3, 'm/s') + ' · RCS Δv ' + num(cum.dvRcs, 3, 'm/s') + (stg && has(stg.dvAvail) ? ' · stage reserve ' + num(stg.dvAvail, 3, 'm/s') + ' (' + num(stg.fuel, 1, 'kg') + ' propellant left)' : '') + '.');
      return o;
    } };
  }

  function secDeorbit() {
    const dc = mark1('DEORBIT_COMPLETE'), ds = mark1('DEORBIT_START');
    if (!dc && !ds) return null;
    const burns = segsOf('deorbit').filter((s) => !s.open);
    if (!dc && !burns.length) return null;
    return { id: 'deorbit', icon: '⤵', title: 'Stage · Deorbit', html() {
      const trim = mark1('DEORBIT_TRIM_DONE'), fin = dc || trim || ds;
      const imp = fin && fin.state && fin.state.impact;
      const st = contacts('stage')[0] || contacts().find((c) => c.role !== 'booster' && c.role !== 'fairing' && c.role !== 'payload');
      let o = tiles([
        ds ? tile('Start', fmtT(tOf(ds.state)), altTxt(ds.state.alt)) : '',
        tile('Engine Δv', num(burns.reduce((a, s) => a + s.dvThrust, 0), 3, 'm/s'), bdur(burns.reduce((a, s) => a + s.burnS, 0))),
        fin && fin.state.orbit ? tile('Orbit after burn', orbTxt(fin.state.orbit)) : '',
        imp ? tile('Predicted impact', fmtT(DB.liftoffT != null ? imp.t - DB.liftoffT : imp.t), num(imp.downrangeKm, 3, 'km') + ' downrange · in ' + dur(imp.tof)) : '',
        st && st.post ? tile('Actual contact', fmtT(st.tPlus != null ? st.tPlus : st.t), num(st.post.downrangeKm, 3, 'km') + (imp ? ' · ' + sgn(st.post.downrangeKm - imp.downrangeKm, 3, 'km') + ' vs predicted' : '')) : '',
        fin ? tile('Propellant left', num(fin.state.fuel, 1, 'kg')) : '',
      ]);
      burns.forEach((s) => { o += burnCard(s, 'Deorbit burn'); });
      o += card('State at start, trim and completion', stateTable([{ label: 'Start', st: ds && ds.state }, { label: 'Trim done', st: trim && trim.state }, { label: 'Complete', st: dc && dc.state }]));
      return o;
    } };
  }

  const BUILDERS = [secOverview, secAscent, secReturn, secLanding, secFairing, secStageBurn, secCirc, secPreOrbit, secPayload, secDeorbit];

  // ---------------------------------------------------------------- styling
  const CSS = `
.dbx-ov{position:fixed;inset:0;z-index:99990;display:none;align-items:center;justify-content:center;background:rgba(2,5,10,.62);backdrop-filter:blur(3px);padding:max(10px,env(safe-area-inset-top)) max(10px,env(safe-area-inset-right)) max(10px,env(safe-area-inset-bottom)) max(10px,env(safe-area-inset-left))}
.dbx-ov.open{display:flex}
.dbx{--bg:#0a1120;--pn:#0d1424;--pn2:#101a30;--ln:#1c2b45;--tx:#dbe6f5;--dm:#6b7d9c;--c1:#35d6ff;--c2:#ff9248;--c3:#4ade80;--c4:#a78bfa;--rad:10px;--fh:'Space Grotesk',system-ui,sans-serif;--fm:'JetBrains Mono',Consolas,monospace;
 width:min(1040px,100%);height:min(860px,100%);display:flex;flex-direction:column;background:var(--bg);color:var(--tx);font:13px/1.4 var(--fh);border:1px solid var(--ln);border-radius:14px;box-shadow:0 20px 70px #000c;overflow:hidden}
.dbx.gmp{--bg:rgba(10,13,20,.94);--pn:rgba(255,255,255,.045);--pn2:rgba(255,255,255,.07);--ln:rgba(255,255,255,.13);--tx:#e9eff9;--dm:#7d8aa2;--c1:#cfe3ff;--c2:#ffd9a8;--c3:#b6f0cf;--c4:#d8c8ff;--rad:14px;--fh:'Barlow Semi Condensed',system-ui,sans-serif;--fm:'DM Mono',ui-monospace,Menlo,monospace;backdrop-filter:blur(18px);border-radius:20px}
.dbx *{box-sizing:border-box;user-select:text;-webkit-user-select:text}
.dbx header.top{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid var(--ln);background:var(--pn)}
.dbx header.top h2{margin:0;font-size:16px;letter-spacing:.2px;font-weight:600;flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dbx header.top h2 small{display:block;font:400 11px var(--fm);color:var(--dm);margin-top:1px;overflow:hidden;text-overflow:ellipsis}
.dbx button{font:600 11.5px var(--fh);color:var(--tx);background:var(--pn2);border:1px solid var(--ln);border-radius:${'8px'};padding:6px 11px;cursor:pointer}
.dbx.gmp button{border-radius:999px}
.dbx button:hover{border-color:var(--c1);color:var(--c1)}
.dbx .auto{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--dm);white-space:nowrap}
.dbx .main{flex:1;min-height:0;display:flex}
.dbx nav{width:196px;flex:0 0 auto;border-right:1px solid var(--ln);padding:10px 8px;overflow:auto;display:flex;flex-direction:column;gap:4px;background:var(--pn)}
.dbx nav button{display:flex;align-items:center;gap:9px;text-align:left;width:100%;padding:9px 10px;border-radius:9px;border:1px solid transparent;background:transparent;font-weight:500;font-size:12.5px}
.dbx.gmp nav button{border-radius:12px}
.dbx nav button i{font-style:normal;width:18px;text-align:center;color:var(--c1)}
.dbx nav button.on{background:var(--pn2);border-color:var(--ln);color:#fff}
.dbx nav button .nw{margin-left:auto;width:7px;height:7px;border-radius:50%;background:var(--c2);box-shadow:0 0 8px var(--c2)}
.dbx .body{flex:1;min-width:0;overflow:auto;padding:14px;-webkit-overflow-scrolling:touch}
.dbx-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:9px;margin-bottom:12px}
.dbx-tile{background:var(--pn);border:1px solid var(--ln);border-radius:var(--rad);padding:10px 12px;min-width:0}
.dbx-tile .tl{font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;color:var(--dm)}
.dbx-tile .tv{font:600 19px/1.15 var(--fm);margin-top:4px;color:#fff;overflow-wrap:anywhere}
.dbx-tile .ts{font-size:11px;color:var(--dm);margin-top:3px;overflow-wrap:anywhere}
.dbx-tile.t-accent{border-color:var(--c1);background:linear-gradient(180deg,var(--pn2),var(--pn))}
.dbx-tile.t-accent .tv{color:var(--c1)}
.dbx-tile.t-good .tv{color:var(--c3)}.dbx-tile.t-bad .tv{color:#ff6b86}
.dbx-card{background:var(--pn);border:1px solid var(--ln);border-radius:var(--rad);padding:11px 12px;margin:0 0 12px;min-width:0}
.dbx-card header{display:flex;align-items:baseline;justify-content:space-between;gap:8px;margin-bottom:8px}
.dbx-card h4{margin:0;font-size:12px;letter-spacing:.09em;text-transform:uppercase;color:var(--c1);font-weight:600}
.dbx-card header span{font:11px var(--fm);color:var(--dm)}
.dbx-card .dbx-tiles{margin-bottom:8px}
.dbx-g2{display:grid;grid-template-columns:repeat(auto-fit,minmax(300px,1fr));gap:12px;margin-bottom:12px}
.dbx-g2>.dbx-chart{margin:0}
.dbx-kv{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:6px 14px}
.dbx-kv .k{color:var(--dm)}.dbx-kv .v{text-align:right;font-family:var(--fm);font-variant-numeric:tabular-nums}
.dbx-kv small,.dbx-st small{display:block;color:var(--dm);font:10.5px var(--fh)}
.dbx-st{display:grid;grid-template-columns:minmax(120px,1.5fr) repeat(var(--n,2),minmax(0,1fr));gap:3px 10px;overflow-x:auto;font-size:12px}
.dbx-st .h{font-weight:600;color:var(--dm);font-size:11px;padding-bottom:4px;border-bottom:1px solid var(--ln);position:sticky;top:0}
.dbx-st .k{color:var(--dm)}.dbx-st .v{text-align:right;font-family:var(--fm);font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
.dbx-st.ev{max-height:340px;overflow-y:auto}
.dbx-chart{background:var(--pn);border:1px solid var(--ln);border-radius:var(--rad);padding:8px 10px 6px;margin:0 0 12px;min-width:0}
.dbx-chart .cap{display:flex;flex-wrap:wrap;gap:4px 12px;align-items:baseline;font-size:11.5px;margin-bottom:2px}
.dbx-chart .cap b{color:var(--tx);font-weight:600;margin-right:auto}
.dbx-chart .lg{font-size:10.5px;color:var(--dm);display:inline-flex;align-items:center;gap:5px}
.dbx-chart .lg:before{content:'';width:12px;height:3px;border-radius:2px;background:currentColor}
.dbx-chart svg{width:100%;height:auto;display:block}
.dbx-chart text{font-family:var(--fm)}
.dbx .ax{fill:var(--dm);font-size:9.5px}.dbx .ax.a2{fill:var(--c3)}.dbx .axl{fill:var(--dm);font-size:9.5px;letter-spacing:.04em}
.dbx .plot{fill:none}.dbx .grid{stroke:var(--ln);stroke-width:1;opacity:.7}.dbx .grid.v{opacity:.35}
.dbx .ln{fill:none;stroke-width:2;stroke-linejoin:round;stroke-linecap:round}.dbx .area{opacity:.16;stroke:none}
.dbx .s1{stroke:var(--c1);color:var(--c1)}.dbx .s2{stroke:var(--c2);color:var(--c2)}.dbx .s3{stroke:var(--c3);color:var(--c3)}.dbx .s4{stroke:var(--c4);color:var(--c4)}
.dbx path.area.s1{fill:var(--c1)}.dbx path.area.s2{fill:var(--c2)}.dbx path.area.s3{fill:var(--c3)}
.dbx .lg.s1,.dbx .lg.s2,.dbx .lg.s3{stroke:none}
.dbx .band{fill:var(--c2);opacity:.1}.dbx .band.alt{fill:var(--c4);opacity:.16}
.dbx .mk{stroke:var(--dm);stroke-dasharray:3 3;opacity:.6}.dbx .mkt{fill:var(--dm);font-size:9px}
.dbx .earth{fill:var(--pn2);stroke:var(--ln)}.dbx .tgt{fill:none;stroke:var(--dm);stroke-dasharray:4 4}
.dbx .pt{fill:var(--tx)}.dbx .lg.tg{color:var(--dm)}
.dbx .gb{fill:var(--pn2);stroke:var(--ln)}.dbx .gb.burn{fill:var(--c2);fill-opacity:.35;stroke:var(--c2)}.dbx .gt{fill:var(--tx);font-size:9.5px}
.dbx .lg.gb2{color:var(--c2)}
.dbx-note{font-size:11.5px;color:var(--dm);margin:8px 0 0}
p.dbx-note{margin:8px 0}
.dbx-nodata{padding:30px;text-align:center;color:var(--dm);font-size:12px}
.dbx-badge2{font:600 10.5px var(--fm);padding:2px 8px;border-radius:999px;border:1px solid var(--c2);color:var(--c2)}
.dbx-hostbadge{display:none;margin-left:7px;min-width:17px;padding:1px 6px;border-radius:9px;background:#ff9d2e;color:#1a1000;font:700 10.5px/1.5 system-ui,sans-serif;text-align:center;vertical-align:middle}
.dbx-pulse{animation:dbxp 1.4s ease-in-out 3}
@keyframes dbxp{0%,100%{box-shadow:0 0 0 0 rgba(255,157,46,0)}50%{box-shadow:0 0 0 6px rgba(255,157,46,.35)}}
@media (max-width:760px){
 .dbx-ov{padding:0}.dbx{width:100%;height:100%;border-radius:0}
 .dbx .main{flex-direction:column}
 .dbx nav{width:auto;flex-direction:row;border-right:0;border-bottom:1px solid var(--ln);overflow-x:auto;padding:7px}
 .dbx nav button{width:auto;white-space:nowrap;flex:0 0 auto;padding:7px 10px}
 .dbx .body{padding:10px}.dbx-tiles{grid-template-columns:repeat(2,1fr)}.dbx-tile .tv{font-size:16px}
 .dbx header.top .auto span{display:none}
}`;

  // ------------------------------------------------------------------- UI
  let elOv, elWin, elNav, elBody, elTitle, hostBtn, hostBadge;
  function build() {
    const st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    elOv = document.createElement('div'); elOv.className = 'dbx-ov'; elOv.id = 'dbxOverlay';
    elOv.innerHTML = '<div class="dbx' + (GMP ? ' gmp' : '') + '" role="dialog" aria-label="Mission debrief"><header class="top"><h2 id="dbxTitle">Mission debrief<small id="dbxSub"></small></h2>' +
      '<label class="auto"><input type="checkbox" id="dbxAuto"><span>auto-open results</span></label><button id="dbxExp">Export JSON</button><button id="dbxCopy">Copy</button><button id="dbxX" aria-label="Close">✕</button></header>' +
      '<div class="main"><nav id="dbxNav"></nav><div class="body" id="dbxBody"></div></div></div>';
    document.body.appendChild(elOv);
    elWin = elOv.firstChild; elNav = elOv.querySelector('#dbxNav'); elBody = elOv.querySelector('#dbxBody'); elTitle = elOv.querySelector('#dbxSub');
    const au = elOv.querySelector('#dbxAuto'); au.checked = autoOpen;
    au.onchange = () => { autoOpen = au.checked; try { localStorage.setItem('dbxAuto', autoOpen ? '1' : '0'); } catch (e) {} };
    elOv.querySelector('#dbxX').onclick = close;
    elOv.querySelector('#dbxExp').onclick = exportJson;
    elOv.querySelector('#dbxCopy').onclick = copyJson;
    elOv.addEventListener('pointerdown', (e) => { if (e.target === elOv) close(); });
    document.addEventListener('keydown', (e) => { if (isOpen && e.key === 'Escape') close(); });
    hostBtn = GMP ? document.getElementById('dbBtn') : document.getElementById('btnMissionDebrief');
    if (hostBtn) {
      hostBadge = document.createElement('span'); hostBadge.className = 'dbx-hostbadge'; hostBtn.appendChild(hostBadge);
      hostBtn.addEventListener('click', (e) => { e.preventDefault(); if (isOpen) close(); else openFirst(); });
    }
  }
  function renderNav() {
    elNav.innerHTML = '';
    for (const sec of ready.values()) {
      const b = document.createElement('button'); b.className = sec.id === openId ? 'on' : '';
      b.innerHTML = '<i>' + esc(sec.icon || '•') + '</i><span>' + esc(sec.title) + '</span>' + (seen.has(sec.id) || sec.id === 'summary' || sec.quiet ? '' : '<span class="nw"></span>');
      b.onclick = () => show(sec.id); elNav.appendChild(b);
    }
  }
  function show(id) {
    const sec = ready.get(id); if (!sec) return;
    openId = id; seen.add(id); queue = queue.filter((x) => x !== id);
    elOv.classList.add('open'); isOpen = true;
    let html; try { html = sec.html(); } catch (e) { console.error('[debrief]', e); html = '<div class="dbx-nodata">Could not render this section: ' + esc(e && e.message) + '</div>'; }
    elBody.innerHTML = '<h3 style="margin:0 0 10px;font-size:15px;font-weight:600">' + esc(sec.title) + '</h3>' + html;
    elBody.scrollTop = 0;
    const t = STATUS && STATUS.simTime; elTitle.textContent = (DB && DB.meta && DB.meta.guide ? DB.meta.guide + ' · ' : '') + (has(t) ? fmtT(t - liftT()) : '');
    renderNav(); updateBadge();
  }
  function close() { elOv.classList.remove('open'); isOpen = false; openId = null; updateBadge(); }
  function openFirst() {
    const unseen = queue[0] || [...ready.keys()].find((k) => !seen.has(k) && k !== 'summary' && !ready.get(k).quiet);
    show(unseen || [...ready.keys()][0] || 'summary');
  }
  function updateBadge() {
    const n = [...ready.keys()].filter((k) => !seen.has(k) && k !== 'summary' && !ready.get(k).quiet).length;
    if (hostBadge) { hostBadge.style.display = n ? 'inline-block' : 'none'; hostBadge.textContent = n; }
  }
  const FALLBACK_BTN = () => {                       // only when a page has no host button
    if (hostBtn) return;
    hostBtn = document.createElement('button'); hostBtn.textContent = 'Debrief'; hostBtn.style.cssText = 'position:fixed;right:10px;bottom:10px;z-index:99980;padding:7px 12px;border-radius:14px;background:#0d1b2e;color:#9fd8ff;border:1px solid #2a5a8a;font:600 12px system-ui';
    document.body.appendChild(hostBtn); hostBadge = document.createElement('span'); hostBadge.className = 'dbx-hostbadge'; hostBtn.appendChild(hostBadge);
    hostBtn.onclick = () => (isOpen ? close() : openFirst());
  };

  // --------------------------------------------------------------- export
  function payload() { return { exportedAt: new Date().toISOString(), tool: 'Falcon-9 sim mission debrief', schema: 2, fastForwardUsed: ffUsed, runResult: STATUS && STATUS.runResult, simTime: STATUS && STATUS.simTime, debrief: DB }; }
  function exportJson() {
    try {
      const blob = new Blob([JSON.stringify(payload())], { type: 'application/json' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob);
      a.download = 'mission-debrief-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json';
      document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
    } catch (e) { console.error('[debrief] export failed', e); }
  }
  function copyJson() { if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(JSON.stringify(payload())).catch(() => {}); }

  // ----------------------------------------------------------------- poll
  const ffNow = () => document.body.classList.contains('ff-active');
  function poll() {
    const st = window.__lastGuideStatus;
    if (st) { STATUS = st; if (st.debrief) DB = st.debrief; }
    const ff = ffNow(); if (ff) ffUsed = true;
    if (!DB) return;
    if (DB.marks.length < lastMarkN) { seen.clear(); ready.clear(); queue = []; ffUsed = ff; if (isOpen) close(); }   // new mission
    lastMarkN = DB.marks.length;
    let changed = false;
    const liveIds = new Set();
    for (const mk of BUILDERS) {
      let sec = null; try { sec = mk(); } catch (e) { sec = null; }
      if (!sec) continue;
      liveIds.add(sec.id);
      if (!ready.has(sec.id)) { ready.set(sec.id, sec); changed = true; if (sec.id !== 'summary' && !sec.quiet && !seen.has(sec.id)) queue.push(sec.id); if (hostBtn && sec.id !== 'summary' && !sec.quiet) { hostBtn.classList.add('dbx-pulse'); setTimeout(() => hostBtn && hostBtn.classList.remove('dbx-pulse'), 4500); } }
      else ready.set(sec.id, sec);                         // keep the freshest builder
    }
    for (const id of [...ready.keys()]) if (!liveIds.has(id)) { ready.delete(id); queue = queue.filter((x) => x !== id); changed = true; if (openId === id) close(); }
    if (changed) { renderNav(); updateBadge(); }
    if (autoOpen && !ff && queue.length && !isOpen) show(queue[0]);
  }

  function init() { build(); FALLBACK_BTN(); setInterval(poll, 500); }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
  window.MissionDebrief = { _test: { set(db, st) { DB = db; STATUS = st; }, all() { const o = {}; for (const mk of BUILDERS) { const sec = mk(); if (sec) o[sec.id] = sec.html(); } return o; } }, open: (id) => (id ? show(id) : openFirst()), close, data: () => DB, export: exportJson, sections: () => [...ready.keys()] };
})();
