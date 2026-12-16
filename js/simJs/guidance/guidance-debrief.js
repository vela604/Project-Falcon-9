// ============================================================================
// guidance-debrief.js — MISSION DEBRIEF flight-data recorder
// ----------------------------------------------------------------------------
// Pure measurement. It never commands anything: it watches the same snapshots
// guidance already receives (raw, noise-free truth) and keeps a compact record:
//
//   bounds   — state at the START and END of every guidance phase
//              (track 'main' = stack/stage machine, 'rtls' = booster machine)
//   segs     — every engine burn: start/end state, duration, thrust-impulse dV
//              (∫ F/m dt), propellant used, throttle min/mean/max, peak Q / G
//   marks    — full state snapshot at each mission event (MECO, separation,
//              payload release, chute deploy, splashdown, deorbit ...)
//   contacts — first ground/sea contact of any body: PRE-impact kinematics
//              (last tick before contact), result flags, offset from the pad
//   cum      — per-body running counters (propellant, engine dV, RCS dV, burn
//              time) copied into every snapshot, so any interval's totals are
//              just end − start.
//
// It lives inside the guidance state, so it runs identically in the live
// guidance worker and in the fast-forward worker and is carried across a
// fast-forward by exportGuideState/importGuideState. Skin temperature is
// deliberately NOT recorded.
// ============================================================================
const GuideDebrief = (function () {
  'use strict';

  const G0 = 9.80665;
  const R2D = 180 / Math.PI;
  const TWO_PI = 2 * Math.PI;
  const BURN_MDOT_KGS = 1.0;      // cluster mass flow above which a burn STARTS (ignition)
  const BURN_OFF_MDOT = 0.01;     // ... and it ENDS only at full shutdown: the spool-down tail is part of the burn
  const BURN_END_HOLD_S = 0.4;    // must stay below threshold this long to close a burn
  const MAX_APSIS_MARKS = 8;
  const LAND_ROW_DT = 0.05;         // series step during the landing burn, up to engine-off
  const LAND_TAIL_S = 0.5;          // ... and this long after engine-off
  const SERIES_CAP = 6000;

  function create() {
    return {
      v: 1, rev: 0,
      liftoffT: null, lastT: null,
      meta: {},
      bodies: {},       // runtime per-body trackers (also exported so FF resumes mid-burn)
      curPhase: {},     // track -> phase name
      segs: [], marks: [], bounds: [], contacts: [], series: {},
    };
  }

  // ---------------------------------------------------------------- helpers
  const _num = (x, d) => (Number.isFinite(x) ? x : (d === undefined ? 0 : d));
  const _wrapPi = (a) => { a = a % TWO_PI; if (a > Math.PI) a -= TWO_PI; if (a < -Math.PI) a += TWO_PI; return a; };
  function _fuelSum(b) {
    const a = b && b.memberFuel;
    if (Array.isArray(a) && a.length) { let s = 0; for (let i = 0; i < a.length; i++) s += _num(a[i]); return s; }
    return _num(b && b.fuelMass);
  }
  const _ES = { tgt: 0, mdot: 0, thrust: 0, Fmax: 0, FmaxOn: 0, frac: 0, nOn: 0, nTot: 0, ve: 0 };   // scratch, reused: never retained by callers
  function _engSums(b) {
    const en = (b && b.engines) || [];
    let tgt = 0, mdot = 0, thrust = 0, Fmax = 0, FmaxOn = 0, nOn = 0, veSum = 0, veN = 0;
    for (let j = 0; j < en.length; j++) {
      const e = en[j]; if (!e) continue;
      const m = _num(e.massFlowRate), ve = _num(e.Ve);
      mdot += m; thrust += m * ve; Fmax += _num(e.Fmax);
      tgt += _num(e.targetMassFlowRate, m);      // commanded mass flow (what guidance asked for, not what the pump delivers yet)
      if (m > 0.5) { nOn++; FmaxOn += _num(e.Fmax); }
      if (ve > 0) { veSum += ve; veN++; }
    }
    _ES.tgt = tgt; _ES.mdot = mdot; _ES.thrust = thrust; _ES.Fmax = Fmax; _ES.FmaxOn = FmaxOn; _ES.frac = FmaxOn > 0 ? thrust / FmaxOn : 0; _ES.nOn = nOn; _ES.nTot = en.length; _ES.ve = veN ? veSum / veN : 0;
    return _ES;
  }
  function _role(b) {
    if (!b) return '?';
    if (b.payloadBody || /^payload-/.test(String(b.id || ''))) return 'payload';
    if (b.fairingHalf) return 'fairing';
    if (b.members && b.members[0] && b.members[0].stageRole) return b.members[0].stageRole;
    return b.isActive ? 'active' : '?';
  }
  function _qPa(b) {
    return Number.isFinite(b.Q_Pa) ? b.Q_Pa : (Number.isFinite(b._lastQ_Pa) ? b._lastQ_Pa : _num(b.q_Pa));
  }
  function _accelMag(b) {
    const ax = Number.isFinite(b.ax) ? b.ax : (Number.isFinite(b._lastAccelX) ? b._lastAccelX : _num(b.accelX));
    const ay = Number.isFinite(b.ay) ? b.ay : (Number.isFinite(b._lastAccelY) ? b._lastAccelY : _num(b.accelY));
    return Math.hypot(ax, ay);
  }
  function _round(x, p) { if (!Number.isFinite(x)) return null; const k = Math.pow(10, p); return Math.round(x * k) / k; }

  // True when every running engine is being commanded AND has finished spooling up: only then is the delivered
  // thrust a throttle setting. Spool-up / spool-down ramps must not show up as "minimum throttle".
  function _steady(b, trk) {
    const en = (b && b.engines) || [], lit = trk.lit || (trk.lit = []);
    let on = 0, ramp = false;
    for (let j = 0; j < en.length; j++) {
      const e = en[j]; if (!e) continue;
      const m = _num(e.massFlowRate), t = _num(e.targetMassFlowRate, m);
      if (m <= 0.5) { lit[j] = false; continue; }
      on++;
      if (t > 0 && m >= 0.999 * t) lit[j] = true;
      if (!(t > 0) || !lit[j]) ramp = true;
    }
    return on > 0 && !ramp;
  }

  // Some snapshot paths carry no usable engine Fmax. Fall back to the largest per-engine thrust ever seen on the body.
  function _applyRef(eng, trk) {
    if (!trk || !(eng.nOn > 0)) return;
    const pe = eng.thrust / eng.nOn;
    if (pe > (trk.perEng || 0)) trk.perEng = pe;
    if (!(eng.FmaxOn > 0) && trk.perEng > 0) { eng.FmaxOn = trk.perEng * eng.nOn; eng.frac = eng.thrust / eng.FmaxOn; }
  }

  // significant digits, not decimals: eccentricity spans 1 down to 1e-9
  function _sig(x, n) { return Number.isFinite(x) ? Number(x.toPrecision(n)) : null; }

  // ----------------------------------------------------------- orbit maths
  // Inertial state -> conic elements. Returns null for unbound/degenerate states.
  function orbitOf(rx, ry, vx, vy, GM, Re) {
    const r = Math.hypot(rx, ry), v2 = vx * vx + vy * vy;
    if (!(r > 0) || !(GM > 0)) return null;
    const E = 0.5 * v2 - GM / r;
    const h = rx * vy - ry * vx;
    if (!(E < 0)) return { bound: false, eps: E, h };
    const a = -GM / (2 * E);
    // eccentricity VECTOR: sqrt(1 + 2Eh^2/GM^2) cancels to noise below e ~ 1e-7 on near-circular orbits
    const rv = rx * vx + ry * vy, k = v2 - GM / r;
    const e = Math.hypot(k * rx - rv * vx, k * ry - rv * vy) / GM;
    const ra = a * (1 + e), rp = a * (1 - e);
    return {
      bound: true, a, e, ra, rp, eps: E, h,
      ha: ra - Re, hp: rp - Re,
      period: TWO_PI * Math.sqrt(a * a * a / GM),
    };
  }

  // Δv that a burn at apogee needs to (a) circularise there and (b) lift perigee to a target.
  function dvAtApogee(orb, GM, Re, targetPeriKm) {
    if (!orb || !orb.bound || !(orb.ra > 0)) return {};
    const vApo = Math.abs(orb.h) / orb.ra;
    const out = { dvCircApo: Math.sqrt(GM / orb.ra) - vApo };
    if (orb.rp > 0) out.dvCircPeri = Math.abs(Math.abs(orb.h) / orb.rp - Math.sqrt(GM / orb.rp));
    if (Number.isFinite(targetPeriKm)) {
      const rt = Re + targetPeriKm * 1000;
      if (rt > 0 && rt <= orb.ra) {
        const vNew = Math.sqrt(2 * GM * rt / (orb.ra * (orb.ra + rt)));
        out.dvToTargetPeri = vNew - vApo;
      }
    }
    return out;
  }

  // Where would this coast end at sea level (Keplerian, vacuum)? Earth-fixed.
  function impactOf(rx, ry, vx, vy, T, GM, Re, omegaE, phi0, Rs) {
    const o = orbitOf(rx, ry, vx, vy, GM, Re);
    if (!o || !o.bound || !(o.rp < Re) || !(o.e > 1e-9)) return null;
    const r = Math.hypot(rx, ry), p = o.h * o.h / GM;
    const vr = (rx * vx + ry * vy) / r;
    const cosNu = Math.max(-1, Math.min(1, (p / r - 1) / o.e));
    let nu = Math.acos(cosNu); if (vr < 0) nu = TWO_PI - nu;       // true anomaly now
    const cosI = Math.max(-1, Math.min(1, (p / Re - 1) / o.e));
    const nuI = TWO_PI - Math.acos(cosI);                           // descending crossing of r=Re
    let dNu = nuI - nu; while (dNu < 0) dNu += TWO_PI;
    const toM = (n) => {
      const E = 2 * Math.atan2(Math.sqrt(1 - o.e) * Math.sin(n / 2), Math.sqrt(1 + o.e) * Math.cos(n / 2));
      return E - o.e * Math.sin(E);
    };
    const n = Math.sqrt(GM / (o.a * o.a * o.a));
    let dM = toM(nuI) - toM(nu); while (dM < 0) dM += TWO_PI;
    const tof = dM / n;
    const sgn = o.h >= 0 ? 1 : -1;                                   // +h = counter-clockwise (math convention)
    const th0 = Math.atan2(ry, rx), thI = th0 + sgn * dNu;
    const phiI = Math.PI / 2 - thI;                                  // sim convention: phi = atan2(rx, ry)
    const phiEf = phiI - omegaE * (T + tof);
    return { tof, t: T + tof, phiEfDeg: phiEf * R2D, downrangeKm: Rs * _wrapPi(phiEf - phi0) / 1000 };
  }

  // -------------------------------------------------------------- snapshots
  // Full state of body b at this instant. `opts.mass` additionally pulls the
  // mass / AGL from derivation (a few calls per mission, not per tick).
  function snapState(D, b, idx, snap, ctx, opts) {
    const env = ctx.env || {};
    const Re = _num(env.EARTH_RADIUS, 6371000), GM = _num(env.GM_EARTH, 3.986004418e14);
    const wE = _num(env.EARTH_OMEGA), Rs = Re + _num(env.LAUNCH_SITE_ALTITUDE), phi0 = _num(env.LAUNCH_SITE_ANGLE_0);
    const T = _num(snap && snap.simTime);
    const rx = _num(b.rx), ry = _num(b.ry), vx = _num(b.vx), vy = _num(b.vy);
    const r = Math.hypot(rx, ry) || 1;
    const vr = (vx * rx + vy * ry) / r;
    const vtI = (vx * ry - vy * rx) / r;                 // east component, inertial
    const vtEf = vtI - wE * r;
    const localVert = Math.atan2(-rx, ry);
    const tilt = _wrapPi(_num(b.theta) - localVert) * R2D;
    const phiEf = Math.atan2(rx, ry) - wE * T;
    const trk = D.bodies[idx];
    const eng = _engSums(b);
    _applyRef(eng, trk);
    const fuel = _fuelSum(b);
    const orb = orbitOf(rx, ry, vx, vy, GM, Re);
    const s = {
      t: _round(T, 3),
      tPlus: D.liftoffT == null ? null : _round(T - D.liftoffT, 3),
      bodyIdx: idx, bodyId: b.id, role: _role(b),
      alt: _round(r - Re, 3),                              // above mean sea level
      altSite: _round(r - Rs, 3),                          // above launch-site ground
      vr: _round(vr, 4), vtEf: _round(vtEf, 4), vtI: _round(vtI, 4),
      vEf: _round(Math.hypot(vr, vtEf), 4), vI: _round(Math.hypot(vx, vy), 4),
      gamma: _round(Math.atan2(vr, vtEf) * R2D, 5),
      theta: _round(_num(b.theta) * R2D, 4), tilt: _round(tilt, 4), omega: _round(_num(b.omega) * R2D, 5),
      phiEfDeg: _round(phiEf * R2D, 5),
      downrangeKm: _round(Rs * _wrapPi(phiEf - phi0) / 1000, 3),
      q: _round(_qPa(b) / 1000, 3),
      g: _round((trk && trk.aP != null ? trk.aP : _accelMag(b)) / G0, 3),
      fuel: _round(fuel, 2), thrust: _round(eng.thrust, 0), mdot: _round(eng.mdot, 2),
      throttle: eng.FmaxOn > 0 ? _round(eng.frac, 4) : 0,       // fraction of the RUNNING engines' rated thrust
      enginesOn: eng.nOn, enginesTotal: eng.nTot,
      landed: !!b.landed, crashed: !!b.crashed, settled: !!b.settled,
    };
    if (Array.isArray(b.memberFuel)) s.fuelByMember = b.memberFuel.map((x) => _round(_num(x), 2));
    if (trk) s.cum = {
      fuelUsed: _round(trk.cum.fuelUsed, 2), dvThrust: _round(trk.cum.dvThrust, 4),
      dvRcs: _round(trk.cum.dvRcs, 4), burnT: _round(trk.cum.burnT, 3), rcsT: _round(trk.cum.rcsT, 3),
    };
    if (orb && orb.bound) {
      s.orbit = {
        ha: _round(orb.ha / 1000, 6), hp: _round(orb.hp / 1000, 6), e: _sig(orb.e, 10),
        a: _round(orb.a / 1000, 6), period: _round(orb.period, 3), eps: _round(orb.eps / 1e6, 4),
        h: _round(orb.h / 1e9, 6),
      };
      const dv = dvAtApogee(orb, GM, Re, ctx.targets ? ctx.targets.periKm : undefined);
      s.dv = {};
      for (const k in dv) s.dv[k] = _round(dv[k], 4);
      const imp = impactOf(rx, ry, vx, vy, T, GM, Re, wE, phi0, Rs);
      if (imp) s.impact = { tof: _round(imp.tof, 3), t: _round(imp.t, 3), phiEfDeg: _round(imp.phiEfDeg, 4), downrangeKm: _round(imp.downrangeKm, 3) };
    } else if (orb) {
      s.orbit = { bound: false };
    }
    if (opts && opts.mass && typeof ctx.derive === 'function') {
      try {
        const d = ctx.derive(snap, idx);
        if (d && d.massProps) {
          s.mass = _round(d.massProps.M, 2); s.dryMass = _round(d.massProps.dryMass, 2);
          if (Number.isFinite(d.altitudeAGL)) s.altAGL = _round(d.altitudeAGL, 3);
          if (eng.ve > 0 && s.mass > fuel && fuel > 0) {
            s.dvAvail = _round(eng.ve * Math.log(s.mass / (s.mass - fuel)), 4);   // Tsiolkovsky, all remaining propellant
          }
        }
      } catch (e) { /* mass is optional */ }
    }
    return s;
  }

  // Cheap kinematics kept every tick (the "last tick before contact" record).
  function kinLite(b, T, env, o) {
    const Re = _num(env.EARTH_RADIUS, 6371000), wE = _num(env.EARTH_OMEGA);
    const rx = _num(b.rx), ry = _num(b.ry), vx = _num(b.vx), vy = _num(b.vy);
    const r = Math.hypot(rx, ry) || 1;
    const vr = (vx * rx + vy * ry) / r, vtEf = (vx * ry - vy * rx) / r - wE * r;
    const tilt = _wrapPi(_num(b.theta) - Math.atan2(-rx, ry)) * R2D;
    o = o || {};
    o.t = T; o.alt = r - Re; o.vr = vr; o.vtEf = vtEf; o.vEf = Math.hypot(vr, vtEf); o.tilt = tilt;
    o.omega = _num(b.omega) * R2D; o.g = _accelMag(b) / G0; o.phi = Math.atan2(rx, ry) - wE * T;
    o.legs = b.legs ? _num(b.legs.progress) : null;
    return o;
  }

  // ------------------------------------------------------------ per-body state
  function newTracker(D, idx, b) {
    const t = {
      idx, id: b.id, role: _role(b), nMem: (b.members && b.members.length) || 0,
      fuelPrev: null, burning: false, belowT: null, endSnap: null, seg: null,
      touched: false, prev: null,
      cum: { fuelUsed: 0, dvThrust: 0, dvRcs: 0, burnT: 0, rcsT: 0 },
    };
    const pIdx = Number.isInteger(b._inheritPeaksFrom) ? b._inheritPeaksFrom : -1;   // child bodies inherit the parent's history
    if (pIdx >= 0 && D.bodies[pIdx]) t.cum = Object.assign({}, D.bodies[pIdx].cum);
    return t;
  }

  // ------------------------------------------------------------------- tick
  function tick(D, snap, ctx) {
    if (!snap || !Array.isArray(snap.bodies)) return;
    const T = snap.simTime;
    if (!Number.isFinite(T)) return;
    const env = ctx.env || {};
    let dt = D.lastT == null ? 0 : T - D.lastT;
    if (!(dt > 0) || dt > 5) dt = 0;                       // pause / rewind / FF hand-over: never integrate across it
    D.lastT = T;
    if (D.meta.kickMps == null && Number.isFinite(env.PAYLOAD_EJECT_KICK_MPS)) D.meta.kickMps = env.PAYLOAD_EJECT_KICK_MPS;
    if (!D.meta.payload && ctx.payloadInfo) D.meta.payload = Object.assign({}, ctx.payloadInfo);
    if (!D.meta.wind && snap.wind) D.meta.wind = { enabled: !!snap.wind.enabled, speed: _num(snap.wind.speed), directionDeg: _num(snap.wind.directionDeg) };

    D.diag = D.diag || { n: 0, errs: 0 };
    D.diag.n++; D.diag.lastT = _round(T, 3);
    for (let i = 0; i < snap.bodies.length; i++) {
      try { _tickBody(D, snap, ctx, env, T, dt, i); }
      catch (e) {                                        // one bad body must never stop the recorder for the others
        D.diag.errs++;
        if (!D.diag.err || D.diag.errs <= 3) D.diag.err = { t: _round(T, 2), body: i, msg: String(e && e.message), stack: String(e && e.stack).split('\n').slice(0, 4).join(' | ') };
      }
    }
    // keep the UI copy fresh while a burn is open or a release is pending (the view is only re-sent when rev changes)
    if (T >= (D.revNext || 0)) {
      let openSeg = false; for (let k = 0; k < D.segs.length; k++) if (D.segs[k].open) { openSeg = true; break; }
      const relPending = D.marks.some((m) => m.name === 'PAYLOAD_RELEASE') && !D.marks.some((m) => m.name === 'PAYLOAD_SEPARATED');
      if (openSeg || relPending) { D.rev++; D.revNext = T + 2; } else D.revNext = T + 5;
    }
  }

  function _tickBody(D, snap, ctx, env, T, dt, i) {
    {
      const b = snap.bodies[i];
      if (!b || !Number.isFinite(b.rx)) return;
      let trk = D.bodies[i];
      if (!trk) trk = D.bodies[i] = newTracker(D, i, b);
      trk.id = b.id; trk.role = _role(b);

      const fuelNow = _fuelSum(b);
      const nMem = (b.members && b.members.length) || 0;
      if (nMem !== trk.nMem) { trk.nMem = nMem; trk.fuelPrev = null; }      // separation removes a tank: not "burned"
      if (trk.fuelPrev != null && dt > 0) {
        const d = trk.fuelPrev - fuelNow;
        if (d > 0 && d < 5e5) trk.cum.fuelUsed += d;
      }
      trk.fuelPrev = fuelNow;

      const eng = _engSums(b);
      _applyRef(eng, trk);
      let aProper = _accelMag(b);
      if (aProper === 0 && dt > 0 && dt < 0.5 && trk.pvx != null && !b.landed && !b.crashed && nMem === trk.nMemPrev) {
        const r0 = Math.hypot(b.rx, b.ry) || 1, gg = _num(env.GM_EARTH, 3.986004418e14) / (r0 * r0);
        const fa = Math.hypot((b.vx - trk.pvx) / dt + gg * b.rx / r0, (b.vy - trk.pvy) / dt + gg * b.ry / r0);   // total accel minus gravity
        aProper = fa < 300 ? fa : 0;
      }
      trk.pvx = b.vx; trk.pvy = b.vy; trk.nMemPrev = nMem; trk.aP = aProper;
      const altMSL = Math.hypot(b.rx, b.ry) - _num(env.EARTH_RADIUS, 6371000);

      // ---- short history of full states (event marks that are detected late are stamped from here) ----
      if (!(T < (trk.ringNext || 0)) && (eng.mdot > BURN_MDOT_KGS || _qPa(b) > 300) && !b.landed && !b.crashed) {
        const R = trk.ring || (trk.ring = []);
        R.push(snapState(D, b, i, snap, ctx, { mass: true }));
        if (R.length > 28) R.shift();
        trk.ringNext = T + 0.25;
      }

      // ---- engine burn segments -------------------------------------------
      if (eng.mdot > BURN_OFF_MDOT) trk.belowT = null, trk.endSnap = null;      // engines still running (or relit)
      if (eng.mdot > BURN_MDOT_KGS) {
        if (!trk.burning) {
          trk.burning = true;
          trk.cutLite = null; trk.lit = [];
          const st = snapState(D, b, i, snap, ctx, { mass: true });
          trk.seg = {
            id: D.segs.length + 1, bodyIdx: i, bodyId: b.id, role: trk.role,
            phase: (ctx.phaseFor ? ctx.phaseFor(i, trk.role) : null),
            tStart: T, start: st, open: true,
            fuel0: fuelNow, M0: st.mass || null,
            dvThrust: 0, burnS: 0, thrustPeak: 0, thrustSum: 0, fracMin: null, fracMax: 0, fracSum: 0, fracT: 0,
            qPeak: 0, gPeak: 0, nOnMax: 0, cum0: Object.assign({}, trk.cum),
          };
          D.segs.push(trk.seg); D.rev++;
        }
      }
      if (trk.burning && trk.seg) {
        const sg = trk.seg;
        const steady = _steady(b, trk);
        if (dt > 0) {
          const M = Math.max(1, (sg.M0 || (_num(b.dryMass) + fuelNow)) - (sg.fuel0 - fuelNow));
          const dv = eng.thrust / M * dt;
          sg.dvThrust += dv; trk.cum.dvThrust += dv;
          sg.burnS += dt; trk.cum.burnT += dt;
          sg.thrustSum += eng.thrust * dt;
          if (steady && eng.FmaxOn > 0 && eng.mdot > BURN_MDOT_KGS) {
            const f = eng.frac;
            sg.fracMin = sg.fracMin == null ? f : Math.min(sg.fracMin, f);
            sg.fracMax = Math.max(sg.fracMax, f); sg.fracSum += f * dt; sg.fracT += dt;
          }
        }
        if (eng.thrust > sg.thrustPeak) sg.thrustPeak = eng.thrust;
        const q = _qPa(b);
        if (q > sg.qPeak) sg.qPeak = q;
        const Mnow = Math.max(1, (sg.M0 || (_num(b.dryMass) + fuelNow)) - (sg.fuel0 - fuelNow));
        const g = Math.max(aProper, eng.thrust / Mnow) / G0;       // sensed acceleration, cross-checked against thrust / mass
        if (g > sg.gPeak) { sg.gPeak = g; sg.gPeakT = T; sg.gPeakThr = eng.FmaxOn > 0 ? eng.frac : null; sg.gPeakM = Mnow; }
        if (eng.nOn > sg.nOnMax) sg.nOnMax = eng.nOn;
        // last tick with a live throttle command: what the engine was really doing when it was cut. The first tick
        // with zero commanded flow already belongs to the spool-down.
        if (eng.FmaxOn > 0 && eng.tgt > 0.001 && eng.mdot > BURN_MDOT_KGS) {
          const L = trk.cutLite || (trk.cutLite = {});
          L.t = T; L.thrust = eng.thrust; L.throttle = eng.frac; L.mdot = eng.mdot; L.nOn = eng.nOn; L.g = g; L.mass = Mnow; L.fuel = fuelNow;
          L.vr = (_num(b.vx) * _num(b.rx) + _num(b.vy) * _num(b.ry)) / (Math.hypot(b.rx, b.ry) || 1); L.altMSL = altMSL;
        }

        if (eng.mdot <= BURN_OFF_MDOT) {
          if (trk.belowT == null || !trk.endSnap) { trk.belowT = T; trk.endSnap = snapState(D, b, i, snap, ctx, { mass: true }); }
          else if (T - trk.belowT >= BURN_END_HOLD_S) {
            sg.open = false; sg.tEnd = trk.belowT; sg.end = trk.endSnap;
            if (trk.cutLite && trk.cutLite.t != null) {
              const L = trk.cutLite;
              sg.cut = { t: _round(L.t, 3), tPlus: D.liftoffT == null ? null : _round(L.t - D.liftoffT, 3), thrust: _round(L.thrust, 0), throttle: _round(L.throttle, 4), mdot: _round(L.mdot, 2), enginesOn: L.nOn,
                g: _round(L.g, 3), mass: _round(L.mass, 2), fuel: _round(L.fuel, 2), vr: _round(L.vr, 4), altMSL: _round(L.altMSL, 3), spoolDownS: _round(trk.belowT - L.t, 3) };
            }
            trk.cutLite = null;
            // the 0.4 s confirmation hold after shutdown is not burn time
            const holdTail = Math.min(sg.burnS, Math.max(0, T - trk.belowT)); sg.burnS -= holdTail; trk.cum.burnT -= holdTail;
            sg.fuelUsed = sg.fuel0 - (trk.endSnap.fuel != null ? trk.endSnap.fuel : fuelNow);
            sg.dvThrust = _round(sg.dvThrust, 4);
            sg.tStart = _round(sg.tStart, 3); sg.tEnd = _round(sg.tEnd, 3); sg.fuel0 = _round(sg.fuel0, 2); sg.M0 = _round(sg.M0, 2);
            sg.fuelUsed = _round(sg.fuelUsed, 2); sg.thrustPeak = _round(sg.thrustPeak, 0);
            sg.thrustMean = sg.burnS > 0 ? _round(sg.thrustSum / sg.burnS, 0) : 0;
            sg.fracMean = sg.fracT > 0 ? _round(sg.fracSum / sg.fracT, 4) : null;
            sg.fracMin = _round(sg.fracMin, 4); sg.fracMax = _round(sg.fracMax, 4);
            sg.qPeak = _round(sg.qPeak / 1000, 3); sg.gPeak = _round(sg.gPeak, 3); if (sg.gPeakT != null) { sg.gPeakT = _round(sg.gPeakT, 3); sg.gPeakThr = _round(sg.gPeakThr, 4); sg.gPeakM = _round(sg.gPeakM, 2); }
            sg.burnS = _round(sg.burnS, 3);
            delete sg.thrustSum; delete sg.fracSum; delete sg.fracT;
            if (/LANDING/i.test(String(sg.phase))) trk.tailUntil = trk.belowT + LAND_TAIL_S;
            trk.burning = false; trk.seg = null; trk.belowT = null; trk.endSnap = null;
            D.rev++;
          }
        }
      } else if (dt > 0 && altMSL > 100000 && !b.landed && !b.crashed && aProper > 0.003) {
        // main engines off, in vacuum: sensed acceleration is RCS (boost / trim / attitude pulses)
        const dv = aProper * dt;
        trk.cum.dvRcs += dv; trk.cum.rcsT += dt;
      }

      // ---- physical payload separation: the payload becomes its own body, kick already applied --------
      if ((b.payloadBody || /^payload-/.test(String(b.id || ''))) && !trk.sepDone) {
        trk.sepDone = true;
        try {
          const sIdx = Number.isInteger(ctx.stageIdx) ? ctx.stageIdx : 0, sb = snap.bodies[sIdx];
          const req = D.marks.slice().reverse().find((m) => m.name === 'PAYLOAD_RELEASE');
          const m = { name: 'PAYLOAD_SEPARATED', t: _round(T, 3), bodyIdx: i, bodyId: b.id, role: 'payload', state: snapState(D, b, i, snap, ctx, { mass: true }) };
          if (sb && sb !== b) {
            m.stageAfter = snapState(D, sb, sIdx, snap, ctx, { mass: true });
            m.sepSpeed = _round(Math.hypot(_num(b.vx) - _num(sb.vx), _num(b.vy) - _num(sb.vy)), 4);   // payload velocity relative to the stage
          }
          if (req) m.requestT = req.t;
          D.marks.push(m); D.rev++;
        } catch (e) { /* optional */ }
      }

      // ---- first contact (landing / splashdown / crash) ---------------------
      if (!trk.touched && (b.landed || b.crashed)) {
        trk.touched = true;
        const post = snapState(D, b, i, snap, ctx, { mass: true });
        const c = {
          t: _round(T, 3), tPlus: D.liftoffT == null ? null : _round(T - D.liftoffT, 3),
          bodyIdx: i, bodyId: b.id, role: trk.role,
          result: b.crashed ? 'crashed' : 'landed', settled: !!b.settled,
          pre: trk.prev ? {
            t: _round(trk.prev.t, 3), altMSL: _round(trk.prev.alt, 3),
            vVert: _round(trk.prev.vr, 4), vHoriz: _round(trk.prev.vtEf, 4), vEf: _round(trk.prev.vEf, 4),
            tilt: _round(trk.prev.tilt, 4), omega: _round(trk.prev.omega, 5), g: _round(trk.prev.g, 3),
            legs: trk.prev.legs == null ? null : _round(trk.prev.legs, 3),
          } : null,
          post,
        };
        try {
          const pad = ctx.pad ? ctx.pad() : null;
          if (pad && Number.isFinite(pad.angleEf)) {
            const Rs = _num(env.EARTH_RADIUS, 6371000) + _num(env.LAUNCH_SITE_ALTITUDE);
            const phiEf = Math.atan2(b.rx, b.ry) - _num(env.EARTH_OMEGA) * T;
            c.pad = { id: pad.id || null, name: pad.name || null, heightM: _num(pad.heightM), offsetM: _round(Rs * _wrapPi(phiEf - pad.angleEf), 3) };
          }
        } catch (e) { /* pad lookup is optional */ }
        D.contacts.push(c); D.rev++;
      }
      // ---- time series for the charts ----------------------------------------
      // Normally stops at first contact. The landing burn is the exception: it is sampled every LAND_ROW_DT
      // through touchdown and the whole spool-down, until thrust and mass flow are zero (+ LAND_TAIL_S).
      const landingBurn = !!(trk.burning && trk.seg && /LANDING/i.test(String(trk.seg.phase))) || T <= (trk.tailUntil || 0);
      if (!trk.touched) trk.prev = kinLite(b, T, env, trk.prev);      // stays frozen at contact: it is the "pre-contact" record
      if (!trk.touched || landingBurn) {
        const k = trk.touched ? (trk.post = kinLite(b, T, env, trk.post)) : trk.prev;
        if (landingBurn || !(T < (trk.sNext || 0))) {
          const Rs = _num(env.EARTH_RADIUS, 6371000) + _num(env.LAUNCH_SITE_ALTITUDE), ph0 = _num(env.LAUNCH_SITE_ANGLE_0);
          const S = D.series[i] || (D.series[i] = { dt: 2, rows: [] });
          const last = S.rows.length ? S.rows[S.rows.length - 1][0] : -Infinity;
          if (!landingBurn || T - last >= LAND_ROW_DT - 1e-6) {
            // [t s, alt m, speed m/s, downrange km, throttle 0..1, vertical speed m/s, thrust N, mass flow kg/s, tilt deg, horizontal speed m/s]
            S.rows.push([_round(T, 3), _round(k.alt, 3), _round(k.vEf, 4), _round(Rs * _wrapPi(k.phi - ph0) / 1000, 3), _round(eng.FmaxOn > 0 ? eng.frac : 0, 4), _round(k.vr, 4), _round(eng.thrust, 0), _round(eng.mdot, 2), _round(k.tilt, 4), _round(k.vtEf, 4)]);
            trk.sNext = T + ((k.alt < 8000 && k.vr < 0) ? Math.min(0.5, S.dt) : (eng.FmaxOn > 0 ? Math.min(1, S.dt) : S.dt));   // dense during burns and the final descent
            if (S.rows.length > SERIES_CAP) { S.rows = S.rows.filter((_, n) => n % 2 === 0); S.dt *= 2; }
          }
        }
      }
    }
  }

  // ------------------------------------------------------------------ marks
  function mark(D, name, t, extra, snap, ctx) {
    try {
      if (!snap || !Array.isArray(snap.bodies)) return;
      const T = Number.isFinite(t) ? t : _num(snap.simTime);
      if (name === 'LIFTOFF' && D.liftoffT == null) D.liftoffT = T;
      if (name === 'APOGEE_CROSS' || name === 'PERIGEE_CROSS') {
        let n = 0; for (let k = 0; k < D.marks.length; k++) if (D.marks[k].name === name) n++;
        if (n >= MAX_APSIS_MARKS) return;
      }
      const idx = extra && Number.isInteger(extra.bodyIdx) ? extra.bodyIdx : (ctx.stageIdx || 0);
      const targets = [idx];
      if (name === 'STAGE_SEPARATION' && Number.isInteger(ctx.boosterIdx) && ctx.boosterIdx >= 0 && ctx.boosterIdx !== idx) targets.push(ctx.boosterIdx);
      for (const ti of targets) {
        const b = snap.bodies[ti];
        if (!b || !Number.isFinite(b.rx)) continue;
        let st0 = null;
        if (Math.abs(_num(snap.simTime) - T) > 0.25) {
          const R = D.bodies[ti] && D.bodies[ti].ring;
          if (R && R.length) { let best = null; for (const x of R) if (!best || Math.abs(x.t - T) < Math.abs(best.t - T)) best = x; if (best && Math.abs(best.t - T) <= 0.3) st0 = best; }
        }
        const m = { name, t: _round(T, 3), bodyIdx: ti, bodyId: b.id, role: _role(b), state: st0 || snapState(D, b, ti, snap, ctx, { mass: true }) };
        if (Math.abs(_num(snap.simTime) - T) > 0.25) m.detectedAt = _round(_num(snap.simTime), 3);   // e.g. MAX_Q is announced after the peak
        if (extra) {
          if (Number.isFinite(extra.peakQ_kPa)) m.peakQ_kPa = _round(extra.peakQ_kPa, 3);
          if (extra.side) m.side = extra.side;
        }
        D.marks.push(m);
      }
      D.rev++;
    } catch (e) { /* recorder must never disturb guidance */ }
  }

  // ----------------------------------------------------------- phase bounds
  // Called by the driver whenever a track's phase name changes.
  function phaseChange(D, track, prev, next, t, bodyIdx, prevBodyIdx, snap, ctx) {
    try {
      if (!snap || !Array.isArray(snap.bodies)) return;
      const add = (kind, phase, idx) => {
        const b = snap.bodies[idx] || snap.bodies[0];
        if (!b || !Number.isFinite(b.rx)) return;
        D.bounds.push({ track, kind, phase, t: _round(t, 3), bodyIdx: idx, state: snapState(D, b, idx, snap, ctx, { mass: true }) });
      };
      if (prev) add('end', prev, Number.isInteger(prevBodyIdx) ? prevBodyIdx : bodyIdx);
      if (next) add('start', next, bodyIdx);
      D.curPhase[track] = next || null;
      D.rev++;
    } catch (e) { /* ignore */ }
  }

  // -------------------------------------------------------------- (de)serialise
  // The open burn segment is shared between D.segs and the body tracker. JSON would split it into two
  // copies (the resumed burn would then update the wrong one), so export stores only its id and
  // restoreState re-links it to the entry in D.segs.
  function exportState(D) {
    const bodies = {};
    for (const k in D.bodies) { const t = D.bodies[k]; bodies[k] = Object.assign({}, t, { seg: t.seg ? { id: t.seg.id } : null, ring: undefined }); }
    return JSON.parse(JSON.stringify(Object.assign({}, D, { bodies })));
  }
  function restoreState(data) {
    if (!data || typeof data !== 'object' || data.v !== 1) return create();
    const D = create();
    for (const k in D) if (data[k] !== undefined) D[k] = data[k];
    for (const k in D.bodies) {
      const t = D.bodies[k];
      if (t && t.seg) { const real = D.segs.find((sg) => sg.id === t.seg.id); t.seg = real || null; if (!real) t.burning = false; }
    }
    D.rev = (D.rev || 0) + 1;
    return D;
  }
  // What the UI gets: everything except the runtime trackers.
  function view(D) {
    return { v: D.v, rev: D.rev, liftoffT: D.liftoffT, meta: D.meta, segs: D.segs, marks: D.marks, bounds: D.bounds, contacts: D.contacts, series: D.series, curPhase: D.curPhase, diag: D.diag || null };
  }

  // ----------------------------------------------------------- orbit decay estimate
  // Piecewise-exponential atmosphere (Vallado, "Fundamentals of Astrodynamics", mean solar activity):
  // [base altitude km, density kg/m^3, scale height km]
  const ATM = [[0, 1.225, 7.249], [25, 3.899e-2, 6.349], [30, 1.774e-2, 6.682], [40, 3.972e-3, 7.554], [50, 1.057e-3, 8.382],
    [60, 3.206e-4, 7.714], [70, 8.770e-5, 6.549], [80, 1.905e-5, 5.799], [90, 3.396e-6, 5.382], [100, 5.297e-7, 5.877],
    [110, 9.661e-8, 7.263], [120, 2.438e-8, 9.473], [130, 8.484e-9, 12.636], [140, 3.845e-9, 16.149], [150, 2.070e-9, 22.523],
    [180, 5.464e-10, 29.740], [200, 2.789e-10, 37.105], [250, 7.248e-11, 45.546], [300, 2.418e-11, 53.628], [350, 9.158e-12, 53.298],
    [400, 3.725e-12, 58.515], [450, 1.585e-12, 60.828], [500, 6.967e-13, 63.822], [600, 1.454e-13, 71.835], [700, 3.614e-14, 88.667],
    [800, 1.170e-14, 124.64], [900, 5.245e-15, 181.05], [1000, 3.019e-15, 268.0]];
  function rhoAt(hKm) {
    if (hKm < 0) hKm = 0;
    let i = ATM.length - 1;
    while (i > 0 && ATM[i][0] > hKm) i--;
    return ATM[i][1] * Math.exp(-(hKm - ATM[i][0]) / ATM[i][2]);
  }

  // Orbit-averaged drag decay: per revolution the specific energy and angular momentum change by the
  // integrals of drag power / drag torque over the orbit (non-rotating atmosphere, constant ballistic
  // coefficient). Many revolutions are advanced per step while the change is small.
  //   in : { hp, ha }  perigee/apogee altitude [km]; B = Cd*A/m [m^2/kg]; densScale multiplies density
  //   out: { reentered, days, years, track:[[days, hpKm, haKm], ...] }  (capped at maxYears)
  function decayEstimate(o) {
    const GM = _num(o.GM, 3.986004418e14), Re = _num(o.Re, 6371000), B = o.B, scale = _num(o.densScale, 1);
    const maxDays = 365.25 * _num(o.maxYears, 100), reentryKm = _num(o.reentryKm, 100);
    if (!(B > 0) || !Number.isFinite(o.hp) || !Number.isFinite(o.ha)) return null;
    let rp = Re + o.hp * 1000, ra = Re + o.ha * 1000;
    if (rp > ra) { const t = rp; rp = ra; ra = t; }
    const a0 = 0.5 * (rp + ra), e0 = (ra - rp) / (ra + rp);
    // state: specific energy, angular momentum and e^2 (kept incrementally: for near-circular orbits e^2 is a tiny
    // difference of O(1) numbers, so recomputing it from eps and h loses all precision)
    let st = { eps: -GM / (2 * a0), h: Math.sqrt(GM * a0 * (1 - e0 * e0)), e2: e0 * e0 };
    const N = 40;
    const rates = (q) => {                                   // change PER REVOLUTION
      const a = -GM / (2 * q.eps), e = Math.sqrt(Math.max(0, q.e2)), n = Math.sqrt(GM / (a * a * a));
      let dE = 0, dH = 0;
      for (let k = 0; k < N; k++) {                          // midpoint rule over eccentric anomaly
        const E = (k + 0.5) / N * TWO_PI, cE = Math.cos(E);
        const r = a * (1 - e * cE), v2 = GM * (2 / r - 1 / a), v = Math.sqrt(Math.max(v2, 0));
        const rho = rhoAt((r - Re) / 1000) * scale, dt = (1 - e * cE) / n * (TWO_PI / N);
        dE -= 0.5 * rho * v2 * v * B * dt;                   // d(eps)/dt = -1/2 rho v^3 B
        dH -= 0.5 * rho * v * B * q.h * dt;                  // dh/dt     = -1/2 rho v B h
      }
      const dA = 2 * a * a / GM * dE;                        // da = (2a^2/mu) d(eps)
      const dE2 = -2 * q.h * dH / (GM * a) + q.h * q.h / (GM * a * a) * dA;   // d(e^2) from e^2 = 1 - h^2/(mu a)
      return { dE, dH, dE2, dA, T: TWO_PI / n };
    };
    let tDays = 0, a = a0, e = e0;
    const track = [[0, (a - Re) / 1000 - 0 + (rp - a) / 1000, (ra - Re) / 1000]];
    track[0][1] = (rp - Re) / 1000;
    for (let guard = 0; guard < 600000; guard++) {
      const hpKm = (a * (1 - e) - Re) / 1000, haKm = (a * (1 + e) - Re) / 1000;
      if (hpKm < reentryKm) return { reentered: true, days: tDays, years: tDays / 365.25, track: _thin(track, hpKm, haKm, tDays) };
      if (tDays > maxDays) return { reentered: false, days: tDays, years: tDays / 365.25, track: _thin(track, hpKm, haKm, tDays) };
      const f1 = rates(st);
      // revolutions per step: <0.1% energy change and <500 m semi-major axis (density varies on ~50 km scale)
      const rev = Math.max(1, Math.min(5000, Math.floor(0.001 * Math.abs(st.eps) / Math.max(Math.abs(f1.dE), 1e-30)), Math.floor(500 / Math.max(Math.abs(f1.dA), 1e-9))));
      const mid = { eps: st.eps + f1.dE * rev / 2, h: st.h + f1.dH * rev / 2, e2: st.e2 + f1.dE2 * rev / 2 };
      if (!(mid.eps < 0)) return { reentered: true, days: tDays, years: tDays / 365.25, track: _thin(track, 0, 0, tDays) };
      const f2 = rates(mid);                                 // RK2 (midpoint)
      st = { eps: st.eps + f2.dE * rev, h: st.h + f2.dH * rev, e2: Math.max(0, st.e2 + f2.dE2 * rev) };
      tDays += rev * f1.T / 86400;
      if (!(st.eps < 0)) return { reentered: true, days: tDays, years: tDays / 365.25, track: _thin(track, 0, 0, tDays) };
      a = -GM / (2 * st.eps); e = Math.sqrt(st.e2);
      if (track.length < 20000) track.push([tDays, (a * (1 - e) - Re) / 1000, (a * (1 + e) - Re) / 1000]);
    }
    return { reentered: false, days: tDays, years: tDays / 365.25, track: _thin(track, 0, 0, tDays) };
  }
  function _thin(track, hp, ha, t) {
    const out = [], m = 90, step = Math.max(1, Math.floor(track.length / m));
    for (let i = 0; i < track.length; i += step) out.push(track[i].map((x) => _round(x, 3)));
    out.push([_round(t, 3), _round(hp, 3), _round(ha, 3)]);
    return out;
  }
  // Tumbling-average cross-section of a cylindrical payload (mean projected area = surface / 4).
  function payloadArea(widthM, heightM) {
    if (!(widthM > 0) || !(heightM > 0)) return null;
    return (Math.PI * widthM * heightM + Math.PI * widthM * widthM / 2) / 4;
  }

  return { create, tick, mark, phaseChange, exportState, restoreState, view, orbitOf, dvAtApogee, impactOf, decayEstimate, payloadArea, rhoAt };
})();
if (typeof globalThis !== 'undefined') globalThis.GuideDebrief = GuideDebrief;
