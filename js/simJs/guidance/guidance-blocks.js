// ============================================================================
// guidance-blocks.js — Fundamental reusable guidance blocks.
//
// A "block" is a bounded, self-contained piece of guidance logic with its
// own state, its own constants schema, and a lifecycle interface. Blocks
// are the reusable units that mission-level guides compose together.
//
// Each block is INSTANCE-created (createInstance()), so the same block
// definition can be instantiated multiple times in parallel. All state is
// instance-local; the definition object is stateless.
//
// INTERFACE (every block instance must implement):
//   start(constants, bodyIdx, missionCtx)
//   tick(snapshot)
//   stop()
//   isDone()
//   getResult()
//   getStatus()
//   getBodyIdx()
//   getConstants()
//   setConstants(patch)
//
// Loaded BEFORE guidance.js in every context (worker + page).
// ============================================================================

// ============================================================================
// Gimbal angular-acceleration helpers. The gimbal is an accel-limited actuator:
// guidance commands an angular acceleration alpha (deg/s^2) and physics
// (applyActuatorRateLimitsForBody) integrates rate and angle. Limits are
// per-engine thruster-type properties (gimbalMaxDeg / gimbalRateDegS /
// gimbalAccelDegS2) read from the snapshot engine, not from env/CONFIG.
// Shared by every block that commands the gimbal; the same law is meant to be
// reused later for grid fins.
// ============================================================================
// ===== Verbose deploy-phase diagnostic gate =====
// false = silent except [DEPLOY-RESULT] (one line pair per deploy).
// true  = fires APEX / TORQUE-DIAG / TRIM-DIAG / STAGE-ORBIT / DEPLOY-FIRE
//         / DEPLOY-DIAG / SPAWN / PAY-ORBIT — reproduces the 26m->0.9m
//         investigation (LEOINSERTION-V3.md §5.8). Physics-side [PHYS-SPAWN]
//         log has its own flag in physics.js (DEBUG_PHYS_SPAWN).
const DEBUG_DEPLOY = false;
const DEBUG_RTLS = false;   // false = silence per-tick spam (FLIP/BB/DRIFT/ENTRY_BURN/PES diagnostic logs); true = verbose

// ---------------------------------------------------------------------------
// Automated Deorbit Window & Feasibility Check
// Checks if stage has enough fuel (60% margin) and hasn't passed the target.
function _gClamp(x, lo, hi) { return x < lo ? lo : (x > hi ? hi : x); }

// 2-tick Newtonian law (final rate vf = 0): alpha so that the gimbal reaches
// g_req with zero rate after 2 ticks, re-solved every tick (receding horizon),
// clamped to +-aMax, plus a braking guard so a SATURATED alpha cannot overshoot:
// when heading toward the target faster than sqrt(2*aMax*|gap|), cap the speed.
// NOTE: physics.js keeps a copy (_gimbalAlphaCmdPhys) for the slider-angle path;
// keep the two in sync.
function _gimbalAlphaCmd(g_req, g_N, v, dt, aMax) {
  const d = g_req - g_N;
  let a = _gClamp((d / dt - v) / dt, -aMax, aMax);
  const vcap = 0.9 * Math.sqrt(2 * aMax * Math.abs(d));
  const vnew = v + a * dt;
  if (Math.abs(vnew) > vcap && vnew * d > 0) {
    a = _gClamp((Math.sign(d) * vcap - v) / dt, -aMax, aMax);
  }
  return a;
}

// Predicted gimbal angle one tick ahead if the CURRENT command is left unchanged
// (mirrors the physics branch in applyActuatorRateLimitsForBody, incl. the
// slider-angle path and the angle/rate clamps).
function _gimbalNextAngle(e, dt) {
  const aMax = e.gimbalAccelDegS2, vMax = e.gimbalRateDegS, gLim = e.gimbalMaxDeg;
  const g = e.gimbalDeg || 0;
  let v = e.gimbalRateActDegS || 0;
  let a = 0;
  if (Number.isFinite(e.targetGimbalAccelDegS2)) a = e.targetGimbalAccelDegS2;
  else if (Number.isFinite(e.targetGimbalRateDegS)) a = (_gClamp(e.targetGimbalRateDegS, -vMax, vMax) - v) / dt;
  else if (Number.isFinite(e.targetGimbalDeg)) a = _gimbalAlphaCmd(_gClamp(e.targetGimbalDeg, -gLim, gLim), g, v, dt, aMax);
  a = _gClamp(a, -aMax, aMax);
  v = _gClamp(v + a * dt, -vMax, vMax);
  let gn = g + v * dt;
  if (gn > gLim) gn = gLim; else if (gn < -gLim) gn = -gLim;
  return gn;
}

// The one place that builds the gimbal command message (alpha, deg/s^2).
function _gimbalCmdMsg(g_req_deg, gimbal0, dt, target) {
  const alpha = _gimbalAlphaCmd(g_req_deg, gimbal0.gimbalDeg || 0, gimbal0.gimbalRateActDegS || 0,
    dt, gimbal0.gimbalAccelDegS2);
  return Guidance.cmdSetGimbalAccel(alpha, target);
}

const FUNDAMENTAL_BLOCKS = {
  // ==========================================================================
  // ASCENT — pad → MECO_SPOOL
  //
  // Runs the ascent attitude sub-machine (PRE_COAST → PUSH → COAST →
  // HOLD → COASTnAoADAMP), monitors the booster tank, and when the
  // booster's residual fuel (after shutdown spool-down) reaches
  // MECO_TARGET_BOOSTER_FUEL_KG: issues cmdSeparate() and ends.
  //
  // Body-locked to the launch stack (typically index 0).
  // ==========================================================================
  ascent: {
    name: "ascent",
    displayName: "Ascent",
    description:
      "Pad → MECO. Fires engines, runs the ascent attitude sub-machine, and issues the separation command when the booster's residual fuel reaches the MECO fuel target.",
    defaultConstants: {
      INITIAL_COAST_S: 4.9,
  PUSH_T_S: 4.82,
  PUSH_MAX_GIMBAL_DEG: 0.64,
  PUSH_EAST_SIGN: -1,
      // HOLD attitude law (the only one): stage-burn style PD on AoA angle + AoA rate
      // (tau = -I*(KP*aoa + KD*omegaAoA + KI*int(aoa))), no bias, applied for both HOLD and COASTnAoADAMP phases.
      HOLD_PD_KP: 1.0,
      HOLD_PD_KD: 2.0,
      // Integral gain on AoA (fixed constant, not tuned). Removes the PD static AoA offset (grows with q). KI < KP*KD.
      HOLD_PD_KI: 0.3,
      // Seconds. >0 low-passes the commanded gimbal in aoa_pd HOLD (removes the 1-tick limit cycle). 0 = old deadbeat command.
      GIMBAL_CMD_TAU_S: 0.1,
      THROTTLE_FRAC: 1.0,
      THROTTLE_ALT_LOW_KM: 8,
      THROTTLE_ALT_HIGH_KM: 13,
      THROTTLE_FRAC_LOW: 0.7,
        GIMBAL_TARGET: "center",
    // MECO is fuel-triggered (the only trigger): fire MECO when the
    // booster's tank will have exactly MECO_TARGET_BOOSTER_FUEL_KG left
    // AFTER the shutdown spool-down burns through its residual flow.
    // Residual booster tank fuel (kg) desired at the end of spool-down.
    MECO_TARGET_BOOSTER_FUEL_KG: 52612,
  },
  importantFields: [],
    createInstance: function() {
      // ---- Instance state ----
      let _constants = null;
      let _bodyIdx = null;
      let _missionCtx = null;
      let _done = false;
      let _result = null;

      // Sub-machine state — mirrors the module-level _hState in guidance.js
      // (V2 keeps its own copy; this is the block-local copy).
      const _sub = {
        init: false,
        ticks: 0,
        phase: "PRE_COAST",
        phaseStart: 0,
        currentDeltaDeg: 0,
        lastLockedDeltaDeg: 0,
        lastThrottleSent: undefined,
        lastQ: null,
        lastDQ: 0,
        lastElapsed: 0,
        lastAltKm: 0,
        lastAoANowDeg: 0,
        lastAoANextDeg: 0,
        lastOmegaAoANow: 0,
        lastOmegaAoANext: 0,
        lastAlphaAoANow: 0,
        lastAlphaAoANext: 0,
        lastTauDesired: 0,
        lastTauDrag: 0,
        lastTauTarget: 0,
        lastTauDQ: 0,
        lastGRate: 0,
        lastGRadN: 0,
        lastGReqDeg: 0,
      };

      // MECO monitoring state
      let _mecoTriggered = false;
      let _lastApogeeKm = Infinity;
      let _mecoSimTime = null;
      let _apogeeAtMeco_km = null;
      let _tiltAtMeco_deg = null;
      // Debug-only captures (mirror V2's init block)
      let _initStackMass = null;
      let _initComH = null;
      let _initI = null;
      let _initFuelMass = null;
      let _captured = false;
      let _primed = false;

      // ---- Helpers ----
      function _send(cmd) {
        if (!cmd) return;
        if (cmd.targetBodyIdx === undefined) cmd.targetBodyIdx = _bodyIdx;
        Guidance.send(cmd);
      }

      function _wrapPi(x) {
        while (x > Math.PI) x -= 2 * Math.PI;
        while (x < -Math.PI) x += 2 * Math.PI;
        return x;
      }

      // ---- Sub-machine tick — verbatim from guidance.js's _hTick ----
      function _tickSubMachine(snapshot) {
        _sub.ticks++;
        const idx = _bodyIdx;
        const body = snapshot.bodies[idx];
        if (!body) return;

        const dNow = Derivation.derive(snapshot, idx);
        if (!dNow || !dNow.massProps) return;

        const env = Derivation.getEnv();
        const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
        const M = dNow.massProps.M;
        if (!(M > 0)) return;

        const simT = snapshot.simTime;
        const altKm = dNow.altitudeAGL / 1000;
        _sub.lastAltKm = altKm;
        const cfg = _constants;

        if (!_sub.init) {
          _sub.init = true;
          _sub.phase = "PRE_COAST";
          _sub.phaseStart = simT;
        }

        const cosTc = Math.cos(dNow.theta),
          sinTc = Math.sin(dNow.theta);
        const thrustIxC = dNow.thrustBodyX * cosTc - dNow.thrustBodyY * sinTc;
        const thrustIyC = dNow.thrustBodyX * sinTc + dNow.thrustBodyY * cosTc;
        const aIxC = dNow.gVecX + (thrustIxC + dNow.dragVecX) / M;
        const aIyC = dNow.gVecY + (thrustIyC + dNow.dragVecY) / M;
        const rx_n = dNow.rx + dNow.vx * dt;
        const ry_n = dNow.ry + dNow.vy * dt;
        const vx_n = dNow.vx + aIxC * dt;
        const vy_n = dNow.vy + aIyC * dt;
        const alpha_body = dNow.alphaAng;
        const omega_n = dNow.omega + alpha_body * dt;
        const theta_n =
          dNow.theta + dNow.omega * dt + 0.5 * alpha_body * dt * dt;
        const sloshNow = body.slosh || { offset: 0, velocity: 0 };
        const sloshX_n = (sloshNow.offset || 0) + (sloshNow.velocity || 0) * dt;
        const sloshV_n = sloshNow.velocity || 0;

        const engines = body.engines || [];
        const gimbalTarget = cfg.GIMBAL_TARGET || "all";
        const gimbals = engines.filter(
          (e) => e.gimbal && (gimbalTarget !== "center" || e.isCenter),
        );
        if (!gimbals.length) return;

        const g_N = gimbals[0].gimbalDeg || 0;
        const g_N1 = _gimbalNextAngle(gimbals[0], dt);

        const dNext = Derivation.deriveForState(
          snapshot,
          idx,
          {
            rx: rx_n,
            ry: ry_n,
            vx: vx_n,
            vy: vy_n,
            theta: theta_n,
            omega: omega_n,
            slosh: { offset: sloshX_n, velocity: sloshV_n },
          },
          g_N1,
          cfg.GIMBAL_TARGET,
        );
        if (!dNext || !dNext.massProps) return;

        const tau_drag_next = dNext.torqueDrag;
        _sub.lastTauDrag = tau_drag_next;
        const I_next = dNext.massProps.I;

        function bodyFrameKinematics(d, M_d) {
          const cosT = Math.cos(d.theta);
          const sinT = Math.sin(d.theta);
          const thrustIx = d.thrustBodyX * cosT - d.thrustBodyY * sinT;
          const thrustIy = d.thrustBodyX * sinT + d.thrustBodyY * cosT;
          const aIx = d.gVecX + (thrustIx + d.dragVecX) / M_d;
          const aIy = d.gVecY + (thrustIy + d.dragVecY) / M_d;
          const u = d.relVx * cosT + d.relVy * sinT;
          const v = -d.relVx * sinT + d.relVy * cosT;
          const ax = aIx * cosT + aIy * sinT;
          const ay = -aIx * sinT + aIy * cosT;
          return { u, v, ax, ay };
        }

        const kC = bodyFrameKinematics(dNow, M);
        const r2C = kC.u * kC.u + kC.v * kC.v;
        const PC = kC.v * kC.ax - kC.u * kC.ay;
        const QC = kC.u * kC.ax + kC.v * kC.ay;
        const omegaAoANow = r2C > 1e-6 ? dNow.omega + PC / r2C : 0;
        const alphaAoANow =
          r2C > 1e-6 ? dNow.alphaAng - (2 * PC * QC) / (r2C * r2C) : 0;

        const kN = bodyFrameKinematics(dNext, dNext.massProps.M);
        const r2N = kN.u * kN.u + kN.v * kN.v;
        const PN = kN.v * kN.ax - kN.u * kN.ay;
        const QN = kN.u * kN.ax + kN.v * kN.ay;
        const omegaAoANext = r2N > 1e-6 ? dNext.omega + PN / r2N : 0;
        const alphaAoANext =
          r2N > 1e-6 ? dNext.alphaAng - (2 * PN * QN) / (r2N * r2N) : 0;

        _sub.lastAoANowDeg = dNow.alphaDeg;
        _sub.lastAoANextDeg = dNext.alphaDeg;
        _sub.lastOmegaAoANow = omegaAoANow;
        _sub.lastOmegaAoANext = omegaAoANext;
        _sub.lastAlphaAoANow = alphaAoANow;
        _sub.lastAlphaAoANext = alphaAoANext;

        const Q_now = dNow.Q;
        const dQ = _sub.lastQ !== null ? (Q_now - _sub.lastQ) / dt : 0;
        _sub.lastQ = Q_now;
        _sub.lastDQ = dQ;

        const elapsed = simT - _sub.phaseStart;

        if (_sub.phase === "PRE_COAST") {
          if (elapsed >= cfg.INITIAL_COAST_S) {
            _sub.phase = "PUSH";
            _sub.phaseStart = simT;

            const g_max_rad =
              ((Number.isFinite(cfg.PUSH_MAX_GIMBAL_DEG)
                ? cfg.PUSH_MAX_GIMBAL_DEG
                : 0) *
                Math.PI) /
              180;
            let A_gp = 0,
              B_gp = 0;
            gimbals.forEach((e) => {
              const F = (e.massFlowRate || 0) * (e.Ve || 0);
              A_gp += ((e.x || 0) - dNext.massProps.comX) * F;
              B_gp += F;
            });
            B_gp *= dNext.massProps.comY;
            const tau_peak =
              A_gp * Math.cos(g_max_rad) + B_gp * Math.sin(g_max_rad);
            const Tp = cfg.PUSH_T_S;
            const deltaRad =
              I_next > 0 ? (tau_peak * Tp * Tp) / (2 * Math.PI * I_next) : 0;
            _sub.currentDeltaDeg = (deltaRad * 180) / Math.PI;
            _sub.lastLockedDeltaDeg = _sub.currentDeltaDeg;
          }
        } else if (_sub.phase === "PUSH") {
          if (elapsed >= cfg.PUSH_T_S) {
            _sub.phase = "COAST";
            _sub.phaseStart = simT;
          }
        } else if (_sub.phase === "COAST") {
          if (dNow.alphaDeg >= 0) {
            _sub.phase = "HOLD";
            _sub.phaseStart = simT;
          }
        } else if (_sub.phase === "HOLD") {
          if (dNow.alphaDeg < 0) {
            _sub.phase = "COASTnAoADAMP";
            _sub.phaseStart = simT;
          }
        }
        _sub.lastElapsed = elapsed;

        let tau_desired = 0;
        if (_sub.phase === "PUSH") {
          const T = cfg.PUSH_T_S;
          const dTheta_rad = (_sub.currentDeltaDeg * Math.PI) / 180;
          const A_ang = (2 * Math.PI * dTheta_rad) / (T * T);
          const omega_ang = (2 * Math.PI) / T;
          const tRel = Math.max(0, Math.min(T, elapsed));
          tau_desired =
            cfg.PUSH_EAST_SIGN * I_next * A_ang * Math.sin(omega_ang * tRel);
          _sub.lastTauDQ = 0;
          _sub.aoaInt = 0;
        } else if (_sub.phase === "COAST" || _sub.phase === "PRE_COAST") {
          tau_desired = 0;
          _sub.aoaInt = 0;
          _sub.lastTauDQ = 0;
        } else {
          // Same PD-on-AoA as STAGE_BURN: uses AoA's own rate (omega + P/r^2), no accel term,
          // so no dependence of tau_desired on the gimbal being solved (no 1-tick sign-flip loop).
          const aoaRadPD = (Number.isFinite(dNext.alphaDeg) ? dNext.alphaDeg : 0) * Math.PI / 180;
          // PID: conditional integration (|aoa| < 0.05 deg) + clamp; reset outside HOLD/COASTnAoADAMP.
          const _kiH = Number.isFinite(cfg.HOLD_PD_KI) ? cfg.HOLD_PD_KI : 0.3;
          if (!Number.isFinite(_sub.aoaInt)) _sub.aoaInt = 0;
          if (Math.abs(aoaRadPD) < 0.05 * Math.PI / 180) {
            _sub.aoaInt = Math.max(-0.005, Math.min(0.005, _sub.aoaInt + aoaRadPD * dt));
          }
          tau_desired = -I_next * (cfg.HOLD_PD_KP * aoaRadPD + cfg.HOLD_PD_KD * omegaAoANext + _kiH * _sub.aoaInt);
          _sub.lastTauDQ = 0;
        }
        _sub.lastTauDesired = tau_desired;

        const tau_target = tau_desired - tau_drag_next;
        _sub.lastTauTarget = tau_target;

        const comX = dNext.massProps.comX;
        const comY = dNext.massProps.comY;
        let A_g = 0,
          B_g = 0;
        gimbals.forEach((e) => {
          const F = (e.massFlowRate || 0) * (e.Ve || 0);
          A_g += ((e.x || 0) - comX) * F;
          B_g += F;
        });
        B_g *= comY;

        const R_amp = Math.hypot(A_g, B_g);
        let g_req_rad = 0;
        if (R_amp > 1) {
          const ratio = Math.max(-1, Math.min(1, tau_target / R_amp));
          const phi = Math.atan2(A_g, B_g);
          const w1 = _wrapPi(Math.asin(ratio) - phi);
          const w2 = _wrapPi(Math.PI - Math.asin(ratio) - phi);
          g_req_rad = Math.abs(w1) <= Math.abs(w2) ? w1 : w2;
        }
        let g_req_deg = (g_req_rad * 180) / Math.PI;
        const MAX_ANG = gimbals[0].gimbalMaxDeg;
        if (Math.abs(g_req_deg) > MAX_ANG)
          g_req_deg = Math.sign(g_req_deg) * MAX_ANG;

        // Command shaping (ascent HOLD, aoa_pd only): the target gimbal is low-passed with a PHYSICAL time
        // constant GIMBAL_CMD_TAU_S (seconds, dt-independent). A deadbeat command (reach g_req in ONE tick) on a
        // target that depends on the stale next-gimbal guess g_N1 is marginal at low airspeed and limit-cycles at
        // Nyquist; per-tick loop gain here is ~dt/tau, so the residual jitter vanishes as dt -> 0.
        let g_cmd_deg = g_req_deg;
        const _tauC = cfg.GIMBAL_CMD_TAU_S;
        if (Number.isFinite(_tauC) && _tauC > 0 &&
            (_sub.phase === "HOLD" || _sub.phase === "COASTnAoADAMP")) {
          if (!Number.isFinite(_sub.gCmdFilt)) _sub.gCmdFilt = g_N;   // seed from measured gimbal on entry
          _sub.gCmdFilt += (1 - Math.exp(-dt / _tauC)) * (g_req_deg - _sub.gCmdFilt);
          g_cmd_deg = _sub.gCmdFilt;
        } else {
          _sub.gCmdFilt = NaN;
        }
        const R_req = (g_cmd_deg - g_N) / dt;
        const MAX_RATE = gimbals[0].gimbalRateDegS;
        const R_cmd = Math.max(-MAX_RATE, Math.min(MAX_RATE, R_req));

        _sub.lastGRate = R_cmd;
        _sub.lastGRadN = g_N;
        _sub.lastGReqDeg = g_req_deg;

        _send(_gimbalCmdMsg(g_cmd_deg, gimbals[0], dt, cfg.GIMBAL_TARGET));

        let refMax = 0;
        engines.forEach((e) => {
          if (Number.isFinite(e.maxMassFlowRate) && e.maxMassFlowRate > refMax)
            refMax = e.maxMassFlowRate;
        });

        let thrFrac =
          Number.isFinite(cfg.THROTTLE_FRAC) && cfg.THROTTLE_FRAC > 0
            ? Math.min(1, cfg.THROTTLE_FRAC)
            : 1.0;

        const thrLow = Number.isFinite(cfg.THROTTLE_ALT_LOW_KM)
          ? cfg.THROTTLE_ALT_LOW_KM
          : Infinity;
        const thrHigh = Number.isFinite(cfg.THROTTLE_ALT_HIGH_KM)
          ? cfg.THROTTLE_ALT_HIGH_KM
          : -Infinity;
        if (altKm >= thrLow && altKm < thrHigh) {
          const lowFrac = Number.isFinite(cfg.THROTTLE_FRAC_LOW)
            ? cfg.THROTTLE_FRAC_LOW
            : thrFrac;
          thrFrac = Math.max(0, Math.min(1, lowFrac));
        }

        const targetFlow = refMax * thrFrac;
        if (
          _sub.lastThrottleSent === undefined ||
          Math.abs(targetFlow - _sub.lastThrottleSent) > 0.5
        ) {
          _send(Guidance.cmdSetAllThrottle(targetFlow));
          _sub.lastThrottleSent = targetFlow;
        }
      }

      // ---- MECO check — mirrors V2's ASCENT case MECO trigger ----
      function _checkMeco(snapshot) {
  const idx = _bodyIdx;
  const body = snapshot.bodies[idx];
  if (!body) return;
  
  const env = Derivation.getEnv();
  if (!env) return;
  
  const simT = snapshot.simTime;
  
  // Always compute apogee — diagnostic only (recorded in the MECO
  // result payload and status); it no longer gates the trigger.
  const r_m = Math.hypot(body.rx, body.ry);
  const ux_m = body.rx / r_m,
    uy_m = body.ry / r_m;
  const ex_m = body.ry / r_m,
    ey_m = -body.rx / r_m;
  const vr_m = body.vx * ux_m + body.vy * uy_m;
  const vt_m = body.vx * ex_m + body.vy * ey_m;
  const GM_m = env.GM_EARTH;
  const E_m = 0.5 * (vr_m * vr_m + vt_m * vt_m) - GM_m / r_m;
  let apogeeKm = Infinity;
  if (E_m < 0) {
    const a_m = -GM_m / (2 * E_m);
    const h_m = r_m * vt_m;
    const e_m = Math.sqrt(
      Math.max(0, 1 + (2 * E_m * h_m * h_m) / (GM_m * GM_m)),
    );
    apogeeKm = (a_m * (1 + e_m) - env.EARTH_RADIUS) / 1000;
  }
  _lastApogeeKm = apogeeKm;
  
  let shouldFire = false;
  let boosterFuelNow = null;
  
  {
    // Fuel-based trigger (sole trigger): fire MECO the first tick where the current
    // booster tank fuel minus the fuel that will still burn during
    // the shutdown spool-down reaches MECO_TARGET_BOOSTER_FUEL_KG.
    //
    // Spool-down burn model (matches applyActuatorRateLimitsForBody's
    // shutdown branch — a linear ramp from current mdot to zero over
    // shutdownDurationS seconds scaled by mdot/maxMFR):
    //   t_spool  = mdot_now * shutdownS / maxMFR
    //   burn     = mdot_now * t_spool / 2
    const engs = body.engines || [];
// Spool-down burn = integral of the mass-flow ramp from current
// value to zero. Each engine ramps independently at its own
// rate (maxMassFlowRate / shutdownDurationS), so compute
// per-engine and sum. All engines typically share the same
// thruster type → same rate → same t_spool for each; but the
// per-engine sum handles heterogeneous clusters too.
let spoolBurn = 0;
let mdot_now = 0;
engs.forEach((e) => {
  const mf = e.massFlowRate || 0;
  const mM = e.maxMassFlowRate || 0;
  mdot_now += mf;
  if (mf > 0 && mM > 0) {
    const sd = (Number.isFinite(e.shutdownDurationS) && e.shutdownDurationS > 0) ?
      e.shutdownDurationS : 1.2;
    const t = (mf * sd) / mM;
    spoolBurn += (mf * t) / 2;
  }
});
    
    boosterFuelNow = (Array.isArray(body.memberFuel) &&
        Number.isFinite(body.memberFuel[0])) ?
      body.memberFuel[0] : 0;
    
    const residual = boosterFuelNow - spoolBurn;
const target = Number.isFinite(_constants.MECO_TARGET_BOOSTER_FUEL_KG) ?
  _constants.MECO_TARGET_BOOSTER_FUEL_KG : 0;
// Fire when the projected post-shutdown residual (current fuel
// minus the shutdown spool integral) reaches the target. The
// spool integral already accounts for the full shutdown burn
// including the tick the command propagates, so no separate
// one-tick compensation is needed.
//

const dt = env.DT;

if (residual <= target) shouldFire = true;
  }
  
  if (shouldFire) {
    _mecoTriggered = true;
    if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('MECO', undefined, { bodyIdx: _bodyIdx });
    _mecoSimTime = simT;
    _apogeeAtMeco_km = Number.isFinite(apogeeKm) ? apogeeKm : null;
    const localVert = Math.atan2(-body.rx, body.ry);
    _tiltAtMeco_deg = ((body.theta - localVert) * 180) / Math.PI;
    
    _send(Guidance.cmdSeparate());
    
    _done = true;
    _result = {
      mecoSimTime: _mecoSimTime,
      separationCommandedSimTime: _mecoSimTime,
      apogeeAtMeco_km: _apogeeAtMeco_km,
      tiltAtMeco_deg: _tiltAtMeco_deg,
      bodyIdx: _bodyIdx,
      initStackMass: _initStackMass,
      initFuelMass: _initFuelMass,
      boosterFuelAtMeco: boosterFuelNow,
    };
  }
}

      // ---- Public instance ----
      return {
        start(constants, bodyIdx, missionCtx) {
          if (!constants) throw new Error("ascent.start: constants required");
          if (!Number.isInteger(bodyIdx))
            throw new Error("ascent.start: bodyIdx required");
          _constants = JSON.parse(JSON.stringify(constants));
          _bodyIdx = bodyIdx;
          _missionCtx = missionCtx || {};
          _done = false;
          _result = null;
          _mecoTriggered = false;
          _lastApogeeKm = Infinity;
          _mecoSimTime = null;
          _apogeeAtMeco_km = null;
          _tiltAtMeco_deg = null;
          _captured = false;
          _primed = false;

          // Reset sub-machine state
          _sub.init = false;
          _sub.ticks = 0;
          _sub.phase = "PRE_COAST";
          _sub.phaseStart = 0;
          _sub.currentDeltaDeg = 0;
          _sub.lastLockedDeltaDeg = 0;
          _sub.lastThrottleSent = undefined;
          _sub.lastQ = null;
          _sub.lastDQ = 0;
          _sub.lastElapsed = 0;
          _sub.lastAltKm = 0;
          _sub.lastAoANowDeg = 0;
          _sub.lastAoANextDeg = 0;
          _sub.lastOmegaAoANow = 0;
          _sub.lastOmegaAoANext = 0;
          _sub.lastAlphaAoANow = 0;
          _sub.lastAlphaAoANext = 0;
          _sub.lastTauDesired = 0;
          _sub.lastTauDrag = 0;
          _sub.lastTauTarget = 0;
          _sub.lastTauDQ = 0;
          _sub.lastGRate = 0;
          _sub.lastGRadN = 0;
          _sub.lastGReqDeg = 0;

          // NOTE: cmdSetAllThrottle(Infinity) is NOT sent here. In V2 the
          // equivalent spool-up command fires on the FIRST tick (inside
          // _leoTickV2's init block, which calls _hTick.start()), i.e.
          // AFTER the first physicsStep. Sending it in start() would put
          // it before the first physicsStep, shifting the whole ascent by
          // one tick — enough to make MECO fire ~10 ticks early over 134s.
          _primed = false;
        },

        tick(snapshot) {
          if (_done) return;
          if (!snapshot || !snapshot.bodies || !snapshot.bodies[_bodyIdx])
            return;

          // First-tick spool-up — this is the exact point where V2's
          // _hTick.start() fires (from inside _leoTickV2's init block),
          // i.e. after the first physicsStep. Must match that timing.
          if (!_primed) {
            _primed = true;
            _send(Guidance.cmdSetAllThrottle(Infinity));
          }

          // One-time debug capture — mirrors V2's init block
          if (!_captured) {
            _captured = true;
            try {
              const initD = Derivation.derive(snapshot, _bodyIdx);
              if (initD && initD.massProps) {
                _initStackMass = initD.massProps.M;
                _initComH = initD.massProps.comY;
                _initI = initD.massProps.I;
              }
              const b = snapshot.bodies[_bodyIdx];
              _initFuelMass = b.fuelMass;
            } catch (e) {
              /* ignore */
            }
          }

          _tickSubMachine(snapshot);
          if (!_mecoTriggered) _checkMeco(snapshot);
        },

        stop() {
          _send(Guidance.cmdSetAllThrottle(0));
          _send(Guidance.cmdSetGimbalRate(0));
          _sub.init = false;
          _done = false;
          _primed = false;
        },

        isDone() {
          return _done;
        },

        getResult() {
          return _result ? Object.assign({}, _result) : null;
        },

        getStatus() {
          return {
            phase: _done ? "DONE" : "ASCENT",
            ascentPhase: _sub.phase,
            ticks: _sub.ticks,
            elapsed: _sub.lastElapsed,
            lockedDeltaDeg: _sub.currentDeltaDeg,
            altKm: _sub.lastAltKm,
            aoaDeg: _sub.lastAoANowDeg,
            aoaNextDeg: _sub.lastAoANextDeg,
            omegaAoANow: _sub.lastOmegaAoANow,
            omegaAoANext: _sub.lastOmegaAoANext,
            alphaAoANow: _sub.lastAlphaAoANow,
            alphaAoANext: _sub.lastAlphaAoANext,
            dQ: _sub.lastDQ,
            tauDQ: _sub.lastTauDQ,
            tauDesired: _sub.lastTauDesired,
            tauDrag: _sub.lastTauDrag,
            tauTarget: _sub.lastTauTarget,
            gRate: _sub.lastGRate,
            gRadN: _sub.lastGRadN,
            gReqDeg: _sub.lastGReqDeg,
            mecoTriggered: _mecoTriggered,
            mecoSimTime: _mecoSimTime,
            apogeeKm: _lastApogeeKm,
          };
        },

        getBodyIdx() {
          return _bodyIdx;
        },
        getState() {
  return {
    bodyIdx: _bodyIdx,
    constants: _constants ? JSON.parse(JSON.stringify(_constants)) : null,
    missionCtx: _missionCtx ? JSON.parse(JSON.stringify(_missionCtx)) : null,
    done: _done,
    result: _result ? JSON.parse(JSON.stringify(_result)) : null,
    sub: JSON.parse(JSON.stringify(_sub)),
    mecoTriggered: _mecoTriggered,
    lastApogeeKm: Number.isFinite(_lastApogeeKm) ? _lastApogeeKm : null,
    mecoSimTime: _mecoSimTime,
    apogeeAtMeco_km: _apogeeAtMeco_km,
    tiltAtMeco_deg: _tiltAtMeco_deg,
    initStackMass: _initStackMass,
    initComH: _initComH,
    initI: _initI,
    initFuelMass: _initFuelMass,
    captured: _captured,
    primed: _primed,
  };
},
setState(s) {
  if (!s) return;
  _bodyIdx = Number.isInteger(s.bodyIdx) ? s.bodyIdx : null;
  _constants = s.constants ? JSON.parse(JSON.stringify(s.constants)) : null;
  _missionCtx = s.missionCtx ? JSON.parse(JSON.stringify(s.missionCtx)) : {};
  _done = !!s.done;
  _result = s.result ? JSON.parse(JSON.stringify(s.result)) : null;
  if (s.sub) Object.assign(_sub, s.sub);
  _mecoTriggered = !!s.mecoTriggered;
  _lastApogeeKm = s.lastApogeeKm != null ? s.lastApogeeKm : Infinity;
  _mecoSimTime = s.mecoSimTime;
  _apogeeAtMeco_km = s.apogeeAtMeco_km;
  _tiltAtMeco_deg = s.tiltAtMeco_deg;
  _initStackMass = s.initStackMass;
  _initComH = s.initComH;
  _initI = s.initI;
  _initFuelMass = s.initFuelMass;
  _captured = !!s.captured;
  _primed = !!s.primed;
},
        getConstants() {
          return _constants ? JSON.parse(JSON.stringify(_constants)) : null;
        },
        setConstants(patch) {
          if (_constants && patch) Object.assign(_constants, patch);
        },
      };
    },
  },

  // ==========================================================================
  // INSERTION — post-separation stage → payload deployed
  //
  // Runs the upper-stage burn, coasts, circularizes, releases the payload,
  // and ends once the released payload body has spawned and physically
  // cleared the stage. Multi-payload-aware via missionCtx.expectedPayloadCount
  // (defaults to 1).
  //
  // Body-locked to the stage index (mission code resolves it after split).
  // ==========================================================================
  insertion: {
    name: "insertion",
    displayName: "Orbital Insertion",
    description:
      "Post-separation stage → target orbit → payload release. Ends once every expected payload body has spawned and cleared the stage.",
    defaultConstants: {
    GIMBAL_TARGET: "all",
  STAGE_BURN_CUTOFF_MARGIN_MPS: 0.0,
// STAGE_BURN AoA PID gains. AoA entering STAGE_BURN is ~1° from
  // gravity-gradient drift during the 10m axial wait. The target is seeded
  // with the current AoA and ramped straight to the bias (no zeroing phase).
  STAGE_BURN_AOA_KP: 4.0,
  STAGE_BURN_AOA_KD: 4.0,
  // Integral gain (1/s^3 on AoA) + bias ramp rate. Fixed constants, NOT in the
  // tunable key list (not part of retuning). KI < KP*KD for stability.
  STAGE_BURN_AOA_KI: 1.0,
  STAGE_BURN_AOA_BIAS_RATE_DEG_S: 0.5,
  // Target AoA offset from velocity during STAGE_BURN (deg). Zero =
  // nose perfectly aligned (fastest tilt evolution). Small positive
  // or negative value introduces a perpendicular thrust component
  // that changes the natural tilt growth rate.
  STAGE_BURN_AOA_BIAS_DEG: 1.200,
    COAST_TARGET_TILT_DEG: -90,
      COAST_ROTATE_TOL_DEG: 0.5,
      COAST_ROTATE_OMEGA_TOL: 0.02,
      COAST_ROTATE_TIMEOUT_S: 240,
      COAST_WAIT_BEFORE_APOGEE_S: 90,
      CIRC_TRIGGER_LEAD_S: 8.9875,
      CIRC_DECAY_FRAC: 0.05,
      // Rotate phases (ROTATE / ROTATE_2 / CIRCULARIZE / DONE) keep the same
      // gains — tuning there is fine and shouldn't be touched.
      CIRC_ATT_KP: 0.5,
      CIRC_ATT_KD: 4.0,
      // Hold phases (COAST_HOLD, COAST_HOLD_2) use tighter PID:
      //   - Higher KP/KD: faster transient (τ = KD/KP ≈ 1 s, ~3τ settle in 5 s peak budget)
      //   - KI: eliminates the steady-state error a PD leaves behind when the target
      //     apside direction drifts at ~0.066°/s. Kick direction = attitude at deploy,
      //     so any residual here becomes apo/peri ecc in the payload orbit.
      // Data-driven: TORQUE-DIAG showed tau_desired ~ -16 N·m at
      // attErr=0.055 deg — because KP+KD+KI sum ≈ 0. KP wanted +0.0051,
      // KD gave -0.0020 (over-rotation), KI gave -0.0031 (integral wound
      // wrong from earlier transient). Net nearly zero -> slow convergence.
      // Fix: KP 5->15 dominates; KI 2->0 (redundant with omegaTgt FF,
      // which already handles moving-target steady-state; integral was
      // actively fighting due to windup).
      COAST_HOLD_ATT_KP: 15.0,
      COAST_HOLD_ATT_KD: 5.0,
      COAST_HOLD_ATT_KI: 0.0,
      COAST_BURN_MULTIPLIER: 4.0,
      // Target orbit is now defined by two apsides. The insertion block
      // internally derives: apogee = max(apside1, apside2),
      // perigee = min(apside1, apside2). Equal values → circular orbit
      // (identical to the old single-altitude behaviour).
      //   Circular target:    APSIDE1 = APSIDE2 = 320
      //   Elliptical target:  APSIDE1 = 320, APSIDE2 = 250  (apo=320, peri=250)
      TARGET_APSIDE1_ALT_KM: 320,
      TARGET_APSIDE2_ALT_KM: 320,
      // Minimum distance from stage to a released payload body for it to
      // count as "cleared". Small enough to fire quickly after release,
      // large enough to skip transient spawn-overlap frames.
      PAYLOAD_CLEAR_DIST_M: 20,
      // Fail-safe: if payload never confirms (spawn stuck, marker missing),
      // insertion ends after this many seconds anyway so the mission can
      // continue.
      PAYLOAD_CONFIRM_TIMEOUT_S: 120,
      // COAST_HOLD_2 axial trim: drive apogee dv gap (= v_circ(rapo) - v_apo)
      // to the eject kick. Net-force RCS only, no floor duty.
      COAST_HOLD_2_TRIM_TOL_MPS: 0.0001,
      COAST_HOLD_2_TRIM_FAR_MPS: 0.01,
      // Velocity offset pre-accounted at the target apside. 0 = no post-
      // insertion dv (booster delivery / no payload). The MISSION sets this
      // to the payload eject kick (~3 m/s) when a payload will be released
      // right after insertion, so the stage ends at target_circ - kick and
      // the payload ends at target_circ.
      TARGET_BIAS_MPS: 0,
    },
    importantFields: [],
    createInstance: function () {
      // ---- Instance state ----
      let _constants = null;
      let _bodyIdx = null;
      let _missionCtx = null;
      let _done = false;
      let _result = null;

      // Derived target apogee/perigee (km ASL). Computed once in start()
      // from TARGET_APSIDE1_ALT_KM / TARGET_APSIDE2_ALT_KM (higher = apogee,
      // lower = perigee). Self-healing: if only one apside is set, it is
      // mirrored to the other (auto circular).
      let _targetApoKm = 320;
      let _targetPeriKm = 320;

      // Sub-machine state — mirrors V2's _leoStateV2 slice relevant to
      // STAGE_BURN..COAST_HOLD_2 + DONE payload-monitor.
      const _st = {
    init: false,
    ticks: 0,
    phase: "STAGE_BURN",
    phaseStart: 0,
    // STAGE_BURN
    stageBurnSpooled: false,
    stageBurnAoaSeeded: false,
    sbBiasEff: NaN,
    sbAoaInt: 0,
    lastApogeeKm: 0,
    lastPerigeeKm: null,
        // RCS_BOOST
        _prevApogeeErr: null,
        // COAST_ROTATE / COAST_WAIT / COAST_HOLD / CIRCULARIZE
        coastTargetThetaInertial: null,
        coastRotateStartTilt: null,
        coastRotateMid: null,
        coastTBurnPractical: 0,
        coastVOrbital: 0,
        _prevVr: null,
        coastRotateSecondPass: false,
        coastRotateEndDeltaV: null,
        coastRotateEndTRem: null,
        // CIRCULARIZE
        circCurrentV: 0,
        circTargetV: 0,
        circErr: 0,
        circAchieved: false,
        // COAST_ROTATE_2 / COAST_HOLD_2
        coast2TargetThetaInertial: null,
        coast2RotateStartTilt: null,
        coast2RotateMid: null,
        _prevVr2: null,
        coast2TargetApside: 'apo',
        // Hold-phase attitude PID integrators + arming flags.
        // Integrators reset once per HOLD entry (armed=false → armed=true on
        // first PID tick); no windup during ROTATE transit.
        hold1ThetaInt: 0,
        hold1IntArmed: false,
        hold2ThetaInt: 0,
        hold2IntArmed: false,
        hold2LastRcsTorque: 0,
        hold2PrevThetaApoLive: null,
        hold2PrevT: null,
        hold2OmegaTgt: 0,
          // DONE
  deployCommandSimTime: null,
    payloadCleared: false,
    // Cached during tick — startupS + CIRC_TRIGGER_LEAD_S. Read by
    // the direction HUD to display how much earlier the circ burn
    // starts relative to apogee.
    lastCircTriggerLeadS: 0,
  };

      // Payload-monitor state
      let _payloadBodyCountAtDeploy = 0;
      let _deployCmdTick = -1;

      function _send(cmd) {
        if (!cmd) return;
        if (cmd.targetBodyIdx === undefined) cmd.targetBodyIdx = _bodyIdx;
        Guidance.send(cmd);
      }

      function _wrapPi(x) {
        while (x > Math.PI) x -= 2 * Math.PI;
        while (x < -Math.PI) x += 2 * Math.PI;
        return x;
      }

      // ---- Local copy of _hTimeToApogee (guidance.js keeps its own
      // private; blocks stay self-contained) ----
      function _timeToApogee(r, vr, vt, GM) {
        if (!(r > 0)) return Infinity;
        const E = 0.5 * (vr * vr + vt * vt) - GM / r;
        if (E >= 0) return Infinity;
        const a = -GM / (2 * E);
        const h = r * vt;
        const eSq = 1 + (2 * E * h * h) / (GM * GM);
        const e = Math.sqrt(Math.max(0, eSq));
        if (e < 1e-9) return Math.PI * Math.sqrt((a * a * a) / GM);
        const cosE = (1 - r / a) / e;
        const sinE = (r * vr) / (e * Math.sqrt(GM * a));
        let E_an = Math.atan2(sinE, cosE);
        if (E_an < 0) E_an += 2 * Math.PI;
        const M = E_an - e * Math.sin(E_an);
        const n = Math.sqrt(GM / (a * a * a));
        if (M < Math.PI) return (Math.PI - M) / n;
        return (3 * Math.PI - M) / n;
      }

      // Time to NEXT perigee (parallel to _timeToApogee). Perigee at M=0
      // (and M=2π), so t_peri = (2π - M)/n.
      function _timeToPerigee(r, vr, vt, GM) {
        if (!(r > 0)) return Infinity;
        const E = 0.5 * (vr * vr + vt * vt) - GM / r;
        if (E >= 0) return Infinity;
        const a = -GM / (2 * E);
        const h = r * vt;
        const eSq = 1 + (2 * E * h * h) / (GM * GM);
        const e = Math.sqrt(Math.max(0, eSq));
        if (e < 1e-9) return Math.PI * Math.sqrt((a * a * a) / GM);
        const cosE = (1 - r / a) / e;
        const sinE = (r * vr) / (e * Math.sqrt(GM * a));
        let E_an = Math.atan2(sinE, cosE);
        if (E_an < 0) E_an += 2 * Math.PI;
        const M = E_an - e * Math.sin(E_an);
        const n = Math.sqrt(GM / (a * a * a));
        return (2 * Math.PI - M) / n;
      }

      // ---- Payload monitor ----
      // Counts payload bodies spawned AFTER the deploy command tick, and
      // checks each is physically clear of the stage.
      function _countClearedPayloads(snapshot) {
        let cleared = 0;
        for (let i = 0; i < snapshot.bodies.length; i++) {
          if (i === _bodyIdx) continue;
          const b = snapshot.bodies[i];
          if (!b || !b.payloadBody) continue;
          const stage = snapshot.bodies[_bodyIdx];
          if (!stage) continue;
          const dx = b.rx - stage.rx;
          const dy = b.ry - stage.ry;
          const d = Math.hypot(dx, dy);
          if (d >= _constants.PAYLOAD_CLEAR_DIST_M) cleared++;
        }
        return cleared;
      }

      // Merge two {pod:{up,dn,lat}} RCS duty maps (simple sum + clamp).
      function _mergeRcsDuties(a, b) {
        if (!a && !b) return null;
        const out = {};
        const pods = new Set();
        if (a) Object.keys(a).forEach(function (p) { pods.add(p); });
        if (b) Object.keys(b).forEach(function (p) { pods.add(p); });
        pods.forEach(function (pod) {
          const da = (a && a[pod]) || { up: 0, dn: 0, lat: 0 };
          const db = (b && b[pod]) || { up: 0, dn: 0, lat: 0 };
          const up = Math.min(1, (da.up || 0) + (db.up || 0));
          const dn = Math.min(1, (da.dn || 0) + (db.dn || 0));
          const lat = Math.min(1, (da.lat || 0) + (db.lat || 0));
          if (up > 0 || dn > 0 || lat > 0) out[pod] = { up: up, dn: dn, lat: lat };
        });
        return Object.keys(out).length ? out : null;
      }

      // ---- Main tick ----
      function _tick(snapshot) {
        _st.ticks++;
        const idx = _bodyIdx;
        const body = snapshot.bodies[idx];
        if (!body) return;
        const simT = snapshot.simTime;

        if (!_st.init) {
          _st.init = true;
          _st.phase = "STAGE_BURN";
          _st.phaseStart = simT;
        }

        // ---- Derive current + next-tick state (mirrors V2) ----
        const d = Derivation.derive(snapshot, idx);
        if (!d || !d.massProps) return;
        const env = Derivation.getEnv();
        const dt = env.DT;
        const M_d = d.massProps.M;

        let dNext = null;
        if (M_d > 0) {
          const cosT = Math.cos(d.theta),
            sinT = Math.sin(d.theta);
          const thrustIx = d.thrustBodyX * cosT - d.thrustBodyY * sinT;
          const thrustIy = d.thrustBodyX * sinT + d.thrustBodyY * cosT;
          const aIx = d.gVecX + (thrustIx + d.dragVecX) / M_d;
          const aIy = d.gVecY + (thrustIy + d.dragVecY) / M_d;
          const sloshNow = body.slosh || { offset: 0, velocity: 0 };
          dNext = Derivation.deriveForState(snapshot, idx, {
            rx: d.rx + d.vx * dt,
            ry: d.ry + d.vy * dt,
            vx: d.vx + aIx * dt,
            vy: d.vy + aIy * dt,
            theta: d.theta + d.omega * dt + 0.5 * d.alphaAng * dt * dt,
            omega: d.omega + d.alphaAng * dt,
            slosh: {
              offset: (sloshNow.offset || 0) + (sloshNow.velocity || 0) * dt,
              velocity: sloshNow.velocity || 0,
            },
          });
        }

        const cfg = _constants;

        switch (_st.phase) {
          // ==========================================================
          case "STAGE_BURN": {
            if (!dNext || !dNext.massProps) break;
            const gimbals = (body.engines || []).filter((e) => e.gimbal);
            if (!gimbals.length) {
              _st.phase = "DONE";
              _st.phaseStart = simT;
              break;
            }

            _send(Guidance.cmdSetAllThrottle(Infinity));

            const I_next = dNext.massProps.I;

// ---- Spool wait ----
// Hold gimbal rate at 0 and skip attitude control until every engine
// has reached >= 99% of its own max mass flow rate. Running attitude
// control during engine startup transient just fights spool noise.
if (!_st.stageBurnSpooled) {
  let allFull = true;
  const engsForSpool = body.engines || [];
  for (let ei = 0; ei < engsForSpool.length; ei++) {
    const e = engsForSpool[ei];
    const maxF = Number.isFinite(e.maxMassFlowRate) ? e.maxMassFlowRate : 0;
    const cur = Number.isFinite(e.massFlowRate) ? e.massFlowRate : 0;
    if (maxF > 0 && cur < maxF * 0.99) { allFull = false; break; }
  }
  if (!allFull) {
    _send(Guidance.cmdSetGimbalRate(0));
    break;
  }
  _st.stageBurnSpooled = true;
}

// ---- Attitude torque ----
// PID on AoA. AoA entering STAGE_BURN is ~1° from gravity-gradient drift
// during the 10m axial wait. On the first control tick the bias target is
// seeded with the current AoA (zero error => no torque spike) and then
// ramped straight to STAGE_BURN_AOA_BIAS_DEG.
let tau_desired = null;
const aoaDegNow = Number.isFinite(dNext.alphaDeg) ? dNext.alphaDeg : 0;
// PID integrator (conditional integration + clamp).
const SB_KI = Number.isFinite(cfg.STAGE_BURN_AOA_KI) ? cfg.STAGE_BURN_AOA_KI : 1.0;
const SB_BIAS_RATE = Number.isFinite(cfg.STAGE_BURN_AOA_BIAS_RATE_DEG_S) ? cfg.STAGE_BURN_AOA_BIAS_RATE_DEG_S : 0.5;
const SB_I_GATE_RAD = 0.05 * Math.PI / 180;
const SB_INT_MAX = 0.005; // rad*s  => max KI*int = 5e-3 rad/s^2 at KI=1
if (!Number.isFinite(_st.sbAoaInt)) _st.sbAoaInt = 0;
// Seed on first tick (see above); afterwards ramp toward the bias at SB_BIAS_RATE.
if (!_st.stageBurnAoaSeeded) {
  _st.stageBurnAoaSeeded = true;
  _st.sbBiasEff = aoaDegNow;
  _st.sbAoaInt = 0;
}

if (tau_desired === null) {
  {
  // PID-on-AoA, running continuously for the
  // whole STAGE_BURN (single control law — no fixed-tilt lock mode).
  // Using AoA's own rate (ω_body + P/r²)
  // rather than raw ω_body, so the controller sees the true attitude
  // error against the velocity vector.
  //
  // AOA_BIAS_DEG shifts the target AoA away from zero. Nonzero bias
  // means the nose is held slightly off-aligned with the velocity
  // vector, giving thrust a small perpendicular component that
  // slows (or accelerates, depending on sign) the natural gravity-
  // turn tilt evolution during the burn.
  const cosT2 = Math.cos(dNext.theta);
  const sinT2 = Math.sin(dNext.theta);
  const u2 = dNext.relVx * cosT2 + dNext.relVy * sinT2;
  const v2 = -dNext.relVx * sinT2 + dNext.relVy * cosT2;
  const tIx2 = dNext.thrustBodyX * cosT2 - dNext.thrustBodyY * sinT2;
  const tIy2 = dNext.thrustBodyX * sinT2 + dNext.thrustBodyY * cosT2;
  const Md2 = dNext.massProps.M;
  const aIx2 = dNext.gVecX + (tIx2 + dNext.dragVecX) / Md2;
  const aIy2 = dNext.gVecY + (tIy2 + dNext.dragVecY) / Md2;
  const ax2 = aIx2 * cosT2 + aIy2 * sinT2;
  const ay2 = -aIx2 * sinT2 + aIy2 * cosT2;
  const rr2 = u2 * u2 + v2 * v2;
  const P2 = v2 * ax2 - u2 * ay2;
  const omegaAoA2 = (rr2 > 1e-6) ? (dNext.omega + P2 / rr2) : dNext.omega;
  const aoaRad2 = aoaDegNow * Math.PI / 180;
  // Bias is ramped (rate-limited) from 0 to its target so the target never steps.
  const biasTgt = Number.isFinite(cfg.STAGE_BURN_AOA_BIAS_DEG) ? cfg.STAGE_BURN_AOA_BIAS_DEG : 0;
  if (!Number.isFinite(_st.sbBiasEff)) _st.sbBiasEff = 0;
  const _biasStepMax = SB_BIAS_RATE * dt;
  _st.sbBiasEff += Math.max(-_biasStepMax, Math.min(_biasStepMax, biasTgt - _st.sbBiasEff));
  const biasRad2 = _st.sbBiasEff * Math.PI / 180;
  const aoaErr2 = aoaRad2 - biasRad2;
  if (Math.abs(aoaErr2) < SB_I_GATE_RAD) {
    _st.sbAoaInt = Math.max(-SB_INT_MAX, Math.min(SB_INT_MAX, _st.sbAoaInt + aoaErr2 * dt));
  }
  const kp2 = cfg.STAGE_BURN_AOA_KP;
  const kd2 = cfg.STAGE_BURN_AOA_KD;
  tau_desired = -I_next * (kp2 * aoaErr2 + kd2 * omegaAoA2 + SB_KI * _st.sbAoaInt);
}
}
const tau_target = tau_desired - dNext.torqueEnvironmental;

            const g_N = gimbals[0].gimbalDeg || 0;
            const comX1 = dNext.massProps.comX;
            const comY1 = dNext.massProps.comY;
            let A_g = 0,
              B_g = 0;
            gimbals.forEach((e) => {
              const F = (e.massFlowRate || 0) * (e.Ve || 0);
              A_g += ((e.x || 0) - comX1) * F;
              B_g += F;
            });
            B_g *= comY1;
            const R_amp = Math.hypot(A_g, B_g);
            let g_req_rad = 0;
            if (R_amp > 1) {
              const ratio = Math.max(-1, Math.min(1, tau_target / R_amp));
              const phi = Math.atan2(A_g, B_g);
              const w1 = _wrapPi(Math.asin(ratio) - phi);
              const w2 = _wrapPi(Math.PI - Math.asin(ratio) - phi);
              g_req_rad = Math.abs(w1) <= Math.abs(w2) ? w1 : w2;
            }
            let g_req_deg = (g_req_rad * 180) / Math.PI;
            const _gMax = gimbals[0].gimbalMaxDeg;
            if (Math.abs(g_req_deg) > _gMax) {
              g_req_deg = Math.sign(g_req_deg) * _gMax;
            }
            _send(_gimbalCmdMsg(g_req_deg, gimbals[0], dt));

            const r_ap = Math.hypot(body.rx, body.ry);
            const ux_ap = body.rx / r_ap,
              uy_ap = body.ry / r_ap;
            const ex_ap = body.ry / r_ap,
              ey_ap = -body.rx / r_ap;
            const vr_ap = body.vx * ux_ap + body.vy * uy_ap;
            const vt_ap = body.vx * ex_ap + body.vy * ey_ap;
            const GM_ap = env.GM_EARTH;
            const R_ap = env.EARTH_RADIUS;
            const E_ap = 0.5 * (vr_ap * vr_ap + vt_ap * vt_ap) - GM_ap / r_ap;
            let apogeeKm = Infinity;
            if (E_ap < 0) {
              const a_ap = -GM_ap / (2 * E_ap);
              const h_ap = r_ap * vt_ap;
              const e_ap = Math.sqrt(
                Math.max(0, 1 + (2 * E_ap * h_ap * h_ap) / (GM_ap * GM_ap)),
              );
              apogeeKm = (a_ap * (1 + e_ap) - R_ap) / 1000;
            }
            _st.lastApogeeKm = apogeeKm;

            const h_sb = r_ap * vt_ap;
            const p_sb = (h_sb * h_sb) / GM_ap;
            const e_sb = Math.sqrt(
              Math.max(0, 1 + (2 * E_ap * h_sb * h_sb) / (GM_ap * GM_ap)),
            );
            const perigeeKm_sb = (p_sb / (1 + e_sb) - R_ap) / 1000;
            _st.lastPerigeeKm = perigeeKm_sb;

            const spoolS = body.engines[0].shutdownDurationS;
            let mdot_now_sb = 0,
              maxMFR_sb = 0;
            (body.engines || []).forEach((e) => {
              mdot_now_sb += e.massFlowRate || 0;
              if (
                Number.isFinite(e.maxMassFlowRate) &&
                e.maxMassFlowRate > maxMFR_sb
              ) {
                maxMFR_sb = e.maxMassFlowRate;
              }
            });
            const t_spool_actual =
              maxMFR_sb > 0 && mdot_now_sb > 0
                ? (mdot_now_sb * spoolS) / maxMFR_sb
                : spoolS;
            const a_avg_sb =
              ((mdot_now_sb / 2) * body.engines[0].Ve) /
              Math.max(1, dNext.massProps.M);
            const dv_spool_sb = a_avg_sb * t_spool_actual;
            const dv_with_margin =
              dv_spool_sb + cfg.STAGE_BURN_CUTOFF_MARGIN_MPS;

            let apogeePredicted_margin = apogeeKm;
            if (dv_with_margin > 0) {
              const gimbalRad = ((gimbals[0].gimbalDeg || 0) * Math.PI) / 180;
              const thetaThrust = body.theta - gimbalRad;
              const thrustDirX = -Math.sin(thetaThrust);
              const thrustDirY = Math.cos(thetaThrust);
              const vx_pred = body.vx + thrustDirX * dv_with_margin;
              const vy_pred = body.vy + thrustDirY * dv_with_margin;
              const v2_pred = vx_pred * vx_pred + vy_pred * vy_pred;
              const E_pred = 0.5 * v2_pred - GM_ap / r_ap;
              if (E_pred < 0) {
                const a_pred = -GM_ap / (2 * E_pred);
                const h_pred = body.rx * vy_pred - body.ry * vx_pred;
                const e_pred = Math.sqrt(
                  Math.max(
                    0,
                    1 + (2 * E_pred * h_pred * h_pred) / (GM_ap * GM_ap),
                  ),
                );
                apogeePredicted_margin = (a_pred * (1 + e_pred) - R_ap) / 1000;
              }
            }

            if (
              apogeeKm >= _targetPeriKm ||
              apogeePredicted_margin >= _targetPeriKm
            ) {
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _st.phase = "RCS_BOOST";
              _st.phaseStart = simT;
              break;
            }
            break;
          }

          // ==========================================================
          case "RCS_BOOST": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));

            const r_b = Math.hypot(body.rx, body.ry);
            const ux_b = body.rx / r_b,
              uy_b = body.ry / r_b;
            const ex_b = body.ry / r_b,
              ey_b = -body.rx / r_b;
            const vr_b = body.vx * ux_b + body.vy * uy_b;
            const vt_b = body.vx * ex_b + body.vy * ey_b;
            const GM_b = env.GM_EARTH;
            const R_b = env.EARTH_RADIUS;
            const E_b = 0.5 * (vr_b * vr_b + vt_b * vt_b) - GM_b / r_b;
            let apogeeKm_b = Infinity;
            if (E_b < 0) {
              const a_b = -GM_b / (2 * E_b);
              const h_b = r_b * vt_b;
              const e_b = Math.sqrt(
                Math.max(0, 1 + (2 * E_b * h_b * h_b) / (GM_b * GM_b)),
              );
              apogeeKm_b = (a_b * (1 + e_b) - R_b) / 1000;
            }
            _st.lastApogeeKm = apogeeKm_b;

            const h_b2 = r_b * vt_b;
            const p_b = (h_b2 * h_b2) / GM_b;
            const e_b2 = Math.sqrt(
              Math.max(0, 1 + (2 * E_b * h_b2 * h_b2) / (GM_b * GM_b)),
            );
            _st.lastPerigeeKm = (p_b / (1 + e_b2) - R_b) / 1000;

            const engineStillFiring = (body.engines || []).some(
              (e) => (e.massFlowRate || 0) > 1,
            );
            if (engineStillFiring) {
              _send(Guidance.cmdRcsDuty(null, idx));
              break;
            }

            const errKm = apogeeKm_b - _targetPeriKm;
            const prevErr = _st._prevApogeeErr;
            _st._prevApogeeErr = errKm;

            const crossed =
              prevErr !== null &&
              prevErr !== undefined &&
              ((prevErr < 0 && errKm >= 0) || (prevErr > 0 && errKm <= 0));

            if (crossed) {
              _send(Guidance.cmdRcsDuty(null, idx));

              const r_c = r_b,
                vr_c = vr_b,
                vt_c = vt_b;
              const GM_c = GM_b,
                R_c = R_b,
                E_c = E_b;
              const a_c = E_c < 0 ? -GM_c / (2 * E_c) : r_c;
              const h_c = r_b * vt_c;
              const e_c = e_b2;
              const r_apo = a_c > 0 ? a_c * (1 + e_c) : r_c;
              const v_apo = r_apo > 0 ? Math.abs(h_c) / r_apo : 0;
              // Target velocity at apogee for the ELLIPTICAL orbit whose
              // apogee is at _targetApoKm and perigee at _targetPeriKm.
              // vis-viva: v_a = sqrt(GM·(2/r_a − 1/a)), a = (r_a + r_p)/2.
              // Reduces to sqrt(GM/r) when apo==peri (circular target).
              const r_a_tgt = R_c + _targetApoKm * 1000;
              const r_p_tgt = R_c + _targetPeriKm * 1000;
              const a_tgt = (r_a_tgt + r_p_tgt) / 2;
              // PERI-TARGET STRATEGY: burn at near-side (r ≈ target_peri),
              // prograde, raises far side to target_apo. Velocity target
              // = v at PERI position of target orbit (vis-viva 2/r_p - 1/a).
              const v_orb = Math.sqrt(GM_c * (2 / r_p_tgt - 1 / a_tgt));
              const dv_needed = Math.max(0, v_orb - v_apo);

              const v2_c = body.vx * body.vx + body.vy * body.vy;
              const rv_c = body.rx * body.vx + body.ry * body.vy;
              const ex_ecc =
                ((v2_c - GM_c / r_c) * body.rx - rv_c * body.vx) / GM_c;
              const ey_ecc =
                ((v2_c - GM_c / r_c) * body.ry - rv_c * body.vy) / GM_c;
              const e_mag = Math.hypot(ex_ecc, ey_ecc);
              let thetaApo;
              if (e_mag > 1e-6) {
                const phiApo = Math.atan2(-ex_ecc, -ey_ecc);
                const rx_apo = r_apo * Math.sin(phiApo);
                const ry_apo = r_apo * Math.cos(phiApo);
                const sDir = vt_c >= 0 ? 1 : -1;
                thetaApo = Math.atan2(-sDir * ry_apo, -sDir * rx_apo);
              } else {
                thetaApo = Math.atan2(-body.vx, body.vy);
              }
              _st.coastTargetThetaInertial = thetaApo;

              const m_now = dNext.massProps.M;
              const ve_engine = body.engines[0].Ve;
              const m_final = m_now / Math.exp(dv_needed / ve_engine);
              const fuel_needed = Math.max(0, m_now - m_final);
              const refMax_c = body.engines[0].maxMassFlowRate;
              const t_burn_ideal = refMax_c > 0 ? fuel_needed / refMax_c : 0;
              _st.coastTBurnPractical =
                t_burn_ideal * cfg.COAST_BURN_MULTIPLIER;
              _st.coastVOrbital = v_orb;

              _st.phase = "COAST_ROTATE";
              _st.phaseStart = simT;
              _st.coastRotateStartTilt = null;
              _st.coastRotateMid = null;
              break;
            }

            const direction = errKm > 0 ? "dn" : "up";
            const duties = GuideRCS.postSeparationAxialDuty(
              snapshot,
              idx,
              direction,
            );
            if (duties) _send(Guidance.cmdRcsDuty(duties, idx));
            else _send(Guidance.cmdRcsDuty(null, idx));
            break;
          }

          // ==========================================================
          case "COAST_ROTATE": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));

            const elapsed = simT - _st.phaseStart;
            if (elapsed >= cfg.COAST_ROTATE_TIMEOUT_S) {
              _send(Guidance.cmdRcsDuty(null, idx));
              if (_st.coastRotateSecondPass) {
                _st.phase = "COAST_HOLD";
                _st.phaseStart = simT;
              } else {
                _st.phase = "COAST_WAIT";
                _st.phaseStart = simT;
                _st.coastRotateSecondPass = true;
              }
              break;
            }

            const targetThetaRad = _st.coastTargetThetaInertial;
            if (targetThetaRad === null || targetThetaRad === undefined) {
              _send(Guidance.cmdRcsDuty(null, idx));
              if (_st.coastRotateSecondPass) {
                _st.phase = "COAST_HOLD";
                _st.phaseStart = simT;
              } else {
                _st.phase = "COAST_WAIT";
                _st.phaseStart = simT;
                _st.coastRotateSecondPass = true;
              }
              break;
            }

            const thetaErr = _wrapPi(body.theta - targetThetaRad);
            const omegaRel = body.omega;

            if (
              Math.abs(thetaErr) < (cfg.COAST_ROTATE_TOL_DEG * Math.PI) / 180 &&
              Math.abs(omegaRel) < cfg.COAST_ROTATE_OMEGA_TOL
            ) {
              _send(Guidance.cmdRcsDuty(null, idx));
              if (!_st.coastRotateSecondPass) {
                const r_cap = Math.hypot(body.rx, body.ry) || 1;
                const ux_cap = body.rx / r_cap,
                  uy_cap = body.ry / r_cap;
                const ex_cap = body.ry / r_cap,
                  ey_cap = -body.rx / r_cap;
                const vr_cap = body.vx * ux_cap + body.vy * uy_cap;
                const vt_cap = body.vx * ex_cap + body.vy * ey_cap;
                const GM_cap = env.GM_EARTH;
                _st.coastRotateEndTRem = _timeToApogee(
                  r_cap,
                  vr_cap,
                  vt_cap,
                  GM_cap,
                );
                const E_cap =
                  0.5 * (vr_cap * vr_cap + vt_cap * vt_cap) - GM_cap / r_cap;
                if (E_cap < 0) {
                  const a_cap = -GM_cap / (2 * E_cap);
                  const h_cap = r_cap * vt_cap;
                  const eSq_cap =
                    1 + (2 * E_cap * h_cap * h_cap) / (GM_cap * GM_cap);
                  const e_cap = Math.sqrt(Math.max(0, eSq_cap));
                  const rApo_cap = a_cap * (1 + e_cap);
                  const vApo_cap = Math.abs(h_cap) / rApo_cap;
                  // Elliptical target velocity at apogee (circular when
                  // apo==peri). Same vis-viva form as RCS_BOOST above.
                  const r_a_tgt_cap = env.EARTH_RADIUS + _targetApoKm * 1000;
                  const r_p_tgt_cap = env.EARTH_RADIUS + _targetPeriKm * 1000;
                  const a_tgt_cap = (r_a_tgt_cap + r_p_tgt_cap) / 2;
                  // PERI-TARGET STRATEGY: v at PERI position of target orbit.
                  const vOrb_cap = Math.sqrt(GM_cap * (2 / r_p_tgt_cap - 1 / a_tgt_cap));
                  _st.coastRotateEndDeltaV = Math.max(0, vOrb_cap - vApo_cap);
                } else {
                  _st.coastRotateEndDeltaV = null;
                }
              }
              if (_st.coastRotateSecondPass) {
                _st.phase = "COAST_HOLD";
                _st.phaseStart = simT;
              } else {
                _st.phase = "COAST_WAIT";
                _st.phaseStart = simT;
                _st.coastRotateSecondPass = true;
              }
              break;
            }

            const I_next = dNext && dNext.massProps ? dNext.massProps.I : 0;
            if (!(I_next > 0)) {
              _send(Guidance.cmdRcsDuty(null, idx));
              break;
            }
            const tau_desired =
              -I_next *
              (cfg.CIRC_ATT_KP * thetaErr + cfg.CIRC_ATT_KD * omegaRel);

            const result = GuideRCS.targetTorqueRcsNoNetForce(
              snapshot,
              tau_desired,
              idx,
            );
            if (result && result.fires.length)
              _send(Guidance.cmdRcsDuty(result.duties, idx));
            else _send(Guidance.cmdRcsDuty(null, idx));
            break;
          }

          // ==========================================================
          case "COAST_WAIT": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));
            _send(Guidance.cmdRcsDuty(null, idx));

            const r_c = Math.hypot(body.rx, body.ry);
            const ux_c = body.rx / r_c,
              uy_c = body.ry / r_c;
            const ex_c = body.ry / r_c,
              ey_c = -body.rx / r_c;
            const vr_c = body.vx * ux_c + body.vy * uy_c;
            const vt_c = body.vx * ex_c + body.vy * ey_c;
            const t_rem = _timeToApogee(r_c, vr_c, vt_c, env.GM_EARTH);

            if (t_rem <= cfg.COAST_WAIT_BEFORE_APOGEE_S) {
              _st.phase = "COAST_ROTATE";
              _st.phaseStart = simT;
              _st.coastRotateStartTilt = null;
              _st.coastRotateMid = null;
              break;
            }
            break;
          }

          // ==========================================================
          case "COAST_HOLD": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));

            const r_c = Math.hypot(body.rx, body.ry);
            const ux_c = body.rx / r_c,
              uy_c = body.ry / r_c;
            const ex_c = body.ry / r_c,
              ey_c = -body.rx / r_c;
            const vr_c = body.vx * ux_c + body.vy * uy_c;
            const vt_c = body.vx * ex_c + body.vy * ey_c;
            const t_rem = _timeToApogee(r_c, vr_c, vt_c, env.GM_EARTH);

            const prevVr = _st._prevVr;
            _st._prevVr = vr_c;
            const apogeePeak =
              prevVr !== null &&
              prevVr !== undefined &&
              prevVr > 0 &&
              vr_c <= 0;

            const startupS = body.engines[0].startupDurationS;
            const triggerWindowS = startupS + cfg.CIRC_TRIGGER_LEAD_S;

            if (t_rem <= triggerWindowS || apogeePeak) {
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.phase = "CIRCULARIZE";
              _st.phaseStart = simT;
              break;
            }

            if (
              dNext &&
              dNext.massProps &&
              _st.coastTargetThetaInertial !== null
            ) {
              const I_next = dNext.massProps.I;
              const thetaErr = _wrapPi(
                body.theta - _st.coastTargetThetaInertial,
              );
              // PID on inertial theta. Integrator eliminates the steady-state
              // lag that PD leaves when the target drifts (apside direction
              // rotates ~0.066 deg/s). Arming flag ensures a fresh integral
              // each HOLD entry — no windup from ROTATE transit.
              if (!_st.hold1IntArmed) { _st.hold1ThetaInt = 0; _st.hold1IntArmed = true; }
              const kiH1 = Number.isFinite(cfg.COAST_HOLD_ATT_KI) ? cfg.COAST_HOLD_ATT_KI : 2.0;
              const kpH1 = Number.isFinite(cfg.COAST_HOLD_ATT_KP) ? cfg.COAST_HOLD_ATT_KP : 5.0;
              const kdH1 = Number.isFinite(cfg.COAST_HOLD_ATT_KD) ? cfg.COAST_HOLD_ATT_KD : 5.0;
              if (Math.abs(thetaErr) < 0.5 * Math.PI / 180) {
                _st.hold1ThetaInt = Math.max(-0.005, Math.min(0.005, _st.hold1ThetaInt + thetaErr * dt));
              }
              const tau_desired =
                -I_next *
                (kpH1 * thetaErr + kdH1 * body.omega + kiH1 * _st.hold1ThetaInt);
              const result = GuideRCS.targetTorqueRcsNoNetForce(
                snapshot,
                tau_desired,
                idx,
              );
              if (result && result.fires.length)
                _send(Guidance.cmdRcsDuty(result.duties, idx));
              else _send(Guidance.cmdRcsDuty(null, idx));
            }
            break;
          }

          // ==========================================================
          case "CIRCULARIZE": {
            if (!dNext || !dNext.massProps) break;
            const gimbals = (body.engines || []).filter((e) => e.gimbal);

            const r_c = Math.hypot(body.rx, body.ry);
            const speed = Math.hypot(body.vx, body.vy);
            const v_orb_target = _st.coastVOrbital;
            const v_err = v_orb_target - speed;

            _st.circCurrentV = speed;
            _st.circTargetV = v_orb_target;
            _st.circErr = v_err;

            const spoolS = body.engines[0].shutdownDurationS;
            let mdot_now = 0,
              maxMFR = 0;
            (body.engines || []).forEach((e) => {
              mdot_now += e.massFlowRate || 0;
              if (
                Number.isFinite(e.maxMassFlowRate) &&
                e.maxMassFlowRate > maxMFR
              )
                maxMFR = e.maxMassFlowRate;
            });
            const t_spool_actual =
              maxMFR > 0 && mdot_now > 0
                ? (mdot_now * spoolS) / maxMFR
                : spoolS;
            const dv_spool =
              ((mdot_now / 2) * body.engines[0].Ve * t_spool_actual) /
              Math.max(1, dNext.massProps.M);

            const ejectionKick = env.PAYLOAD_EJECT_KICK_MPS || 0;
            const cutoffThreshold = dv_spool + ejectionKick;

            if (v_err <= cutoffThreshold) {
              _st.circAchieved = true;
              if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('ORBIT_ACHIEVED', undefined, { bodyIdx: _bodyIdx });
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _st.phase = "COAST_ROTATE_2";
              _st.phaseStart = simT;
              _st.coast2TargetThetaInertial = null;
              _st.coast2RotateStartTilt = null;
              _st.coast2RotateMid = null;
              _st._prevVr2 = null;
              break;
            }

            const decayWindow = cfg.CIRC_DECAY_FRAC * v_orb_target;
            let thrFrac = 1.0;
            if (v_err <= decayWindow && decayWindow > 0) {
              thrFrac = Math.max(0.4, 0.4 + 0.6 * (v_err / decayWindow));
            }
            let refMax = 0;
            (body.engines || []).forEach((e) => {
              if (
                Number.isFinite(e.maxMassFlowRate) &&
                e.maxMassFlowRate > refMax
              )
                refMax = e.maxMassFlowRate;
            });
            _send(Guidance.cmdSetAllThrottle(refMax * thrFrac));

            if (gimbals.length && _st.coastTargetThetaInertial !== null) {
              const I_next = dNext.massProps.I;
              const thetaErr = _wrapPi(
                body.theta - _st.coastTargetThetaInertial,
              );
              const tau_desired =
                -I_next *
                (cfg.CIRC_ATT_KP * thetaErr + cfg.CIRC_ATT_KD * body.omega);
              const g_N = gimbals[0].gimbalDeg || 0;
              const comX1 = dNext.massProps.comX;
              const comY1 = dNext.massProps.comY;
              let A_g = 0,
                B_g = 0;
              gimbals.forEach((e) => {
                const F = (e.massFlowRate || 0) * (e.Ve || 0);
                A_g += ((e.x || 0) - comX1) * F;
                B_g += F;
              });
              B_g *= comY1;
              const R_amp = Math.hypot(A_g, B_g);
              let g_req_rad = 0;
              if (R_amp > 1) {
                const ratio = Math.max(-1, Math.min(1, tau_desired / R_amp));
                const phi = Math.atan2(A_g, B_g);
                const w1 = _wrapPi(Math.asin(ratio) - phi);
                const w2 = _wrapPi(Math.PI - Math.asin(ratio) - phi);
                g_req_rad = Math.abs(w1) <= Math.abs(w2) ? w1 : w2;
              }
              let g_req_deg = (g_req_rad * 180) / Math.PI;
              const _gMax = gimbals[0].gimbalMaxDeg;
              if (Math.abs(g_req_deg) > _gMax) {
                g_req_deg = Math.sign(g_req_deg) * _gMax;
              }
              _send(_gimbalCmdMsg(g_req_deg, gimbals[0], dt));
            }
            break;
          }

          // ==========================================================
          case "COAST_ROTATE_2": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));

            let stillFiring = false;
            (body.engines || []).forEach((e) => {
              if ((e.massFlowRate || 0) > 1) stillFiring = true;
            });
            if (stillFiring) {
              _send(Guidance.cmdRcsDuty(null, idx));
              break;
            }

            const elapsed = simT - _st.phaseStart;
            if (elapsed >= cfg.COAST_ROTATE_TIMEOUT_S) {
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.phase = "COAST_HOLD_2";
              _st.phaseStart = simT;
              _st._prevVr2 = null;
              break;
            }

            if (_st.coast2TargetThetaInertial === null) {
              const GM_c = env.GM_EARTH;
              const r_c = Math.hypot(body.rx, body.ry);
              const v2_c = body.vx * body.vx + body.vy * body.vy;
              const rv_c = body.rx * body.vx + body.ry * body.vy;
              const ex_ecc =
                ((v2_c - GM_c / r_c) * body.rx - rv_c * body.vx) / GM_c;
              const ey_ecc =
                ((v2_c - GM_c / r_c) * body.ry - rv_c * body.vy) / GM_c;
              const e_mag = Math.hypot(ex_ecc, ey_ecc);
              // PICK NEARER APSIDE: compute t to apo + t to peri from current
              // post-burn state, pick the smaller. Attitude target, trim, and
              // deploy trigger all follow the chosen apside.
              const ux_c0 = body.rx / r_c, uy_c0 = body.ry / r_c;
              const vr_c0 = body.vx * ux_c0 + body.vy * uy_c0;
              const vt_c0 =
                body.vx * (body.ry / r_c) + body.vy * (-body.rx / r_c);
              const t_apo = _timeToApogee(r_c, vr_c0, vt_c0, GM_c);
              const t_peri = _timeToPerigee(r_c, vr_c0, vt_c0, GM_c);
              const pickPeri = (t_peri < t_apo);
              _st.coast2TargetApside = pickPeri ? 'peri' : 'apo';
              console.log('[insertion] COAST_ROTATE_2: t_apo=' +
                t_apo.toFixed(1) + 's, t_peri=' + t_peri.toFixed(1) +
                's -> picking ' + _st.coast2TargetApside);
              let thetaTarget;
              if (e_mag > 1e-6) {
                const E_c = 0.5 * v2_c - GM_c / r_c;
                const a_c = E_c < 0 ? -GM_c / (2 * E_c) : r_c;
                const sDir = vt_c0 >= 0 ? 1 : -1;
                let rx_aps, ry_aps;
                if (pickPeri) {
                  const phiPeri = Math.atan2(ex_ecc, ey_ecc);
                  const r_peri = a_c * (1 - e_mag);
                  rx_aps = r_peri * Math.sin(phiPeri);
                  ry_aps = r_peri * Math.cos(phiPeri);
                } else {
                  const phiApo = Math.atan2(-ex_ecc, -ey_ecc);
                  const r_apo = a_c * (1 + e_mag);
                  rx_aps = r_apo * Math.sin(phiApo);
                  ry_aps = r_apo * Math.cos(phiApo);
                }
                thetaTarget = Math.atan2(-sDir * ry_aps, -sDir * rx_aps);
              } else {
                const speed_c = Math.hypot(body.vx, body.vy);
                thetaTarget =
                  speed_c > 1 ? Math.atan2(-body.vx, body.vy) : body.theta;
              }
              _st.coast2TargetThetaInertial = thetaTarget;
            }

            const targetThetaRad = _st.coast2TargetThetaInertial;

            if (_st.coast2RotateStartTilt === null) {
              _st.coast2RotateStartTilt = body.theta;
              _st.coast2RotateMid = _wrapPi(targetThetaRad - body.theta);
            }
            const startThetaRad = _st.coast2RotateStartTilt;
            const deltaTotalRad = _st.coast2RotateMid;

            const thetaErr = _wrapPi(body.theta - targetThetaRad);
            const omegaRel = body.omega;

            if (
              Math.abs(thetaErr) < (cfg.COAST_ROTATE_TOL_DEG * Math.PI) / 180 &&
              Math.abs(omegaRel) < cfg.COAST_ROTATE_OMEGA_TOL
            ) {
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.phase = "COAST_HOLD_2";
              _st.phaseStart = simT;
              _st._prevVr2 = null;
              break;
            }

            const dirSign = Math.sign(deltaTotalRad) || 1;
            const currentDeltaRad = body.theta - startThetaRad;
            const midDeltaRad = deltaTotalRad / 2;
            const crossed =
              dirSign > 0
                ? currentDeltaRad >= midDeltaRad
                : currentDeltaRad <= midDeltaRad;
            const phaseSign = crossed ? -1 : 1;
            const tauCmd = phaseSign * dirSign * 1e9;

            const result = GuideRCS.targetTorqueRcsNoNetForce(
              snapshot,
              tauCmd,
              idx,
            );
            if (result && result.fires.length)
              _send(Guidance.cmdRcsDuty(result.duties, idx));
            else _send(Guidance.cmdRcsDuty(null, idx));
            break;
          }

          // ==========================================================
          case "COAST_HOLD_2": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));

            const GM_c = env.GM_EARTH;
            const r_c = Math.hypot(body.rx, body.ry);
            const ux_c = body.rx / r_c, uy_c = body.ry / r_c;
            const ex_c = body.ry / r_c, ey_c = -body.rx / r_c;
            const vr_c = body.vx * ux_c + body.vy * uy_c;
            const vt_c = body.vx * ex_c + body.vy * ey_c;

            // Live apogee velocity direction — re-derived each tick from the
            // current orbit. (COAST_ROTATE_2 still uses the snapped value.)
            const v2_c = body.vx * body.vx + body.vy * body.vy;
            const rv_c = body.rx * body.vx + body.ry * body.vy;
            const ex_ecc = ((v2_c - GM_c / r_c) * body.rx - rv_c * body.vx) / GM_c;
            const ey_ecc = ((v2_c - GM_c / r_c) * body.ry - rv_c * body.vy) / GM_c;
            const e_mag = Math.hypot(ex_ecc, ey_ecc);
            const E_c = 0.5 * v2_c - GM_c / r_c;
            const a_c = E_c < 0 ? -GM_c / (2 * E_c) : r_c;
            const h_live = r_c * vt_c;
            // Elliptical target velocity at the CHOSEN apside (circular when
            // apo==peri). COAST_ROTATE_2 already picked nearer apside and
            // stored it in _st.coast2TargetApside; trim + attitude + deploy
            // trigger all key off it.
            const r_a_tgt_live = env.EARTH_RADIUS + _targetApoKm * 1000;
            const r_p_tgt_live = env.EARTH_RADIUS + _targetPeriKm * 1000;
            const a_tgt_live = (r_a_tgt_live + r_p_tgt_live) / 2;
            let r_live_at_apside, v_live_at_apside, v_target_at_apside;
            if (_st.coast2TargetApside === 'peri') {
              r_live_at_apside = a_c * (1 - e_mag);
              v_live_at_apside = r_live_at_apside > 0 ? Math.abs(h_live) / r_live_at_apside : 0;
              v_target_at_apside = Math.sqrt(GM_c * (2 / r_p_tgt_live - 1 / a_tgt_live));
            } else {
              r_live_at_apside = a_c * (1 + e_mag);
              v_live_at_apside = r_live_at_apside > 0 ? Math.abs(h_live) / r_live_at_apside : 0;
              v_target_at_apside = Math.sqrt(GM_c * (2 / r_a_tgt_live - 1 / a_tgt_live));
            }
            const gap = v_target_at_apside - v_live_at_apside;
            const targetGap = Number.isFinite(cfg.TARGET_BIAS_MPS)
              ? cfg.TARGET_BIAS_MPS
              : (Number.isFinite(env.PAYLOAD_EJECT_KICK_MPS) ? env.PAYLOAD_EJECT_KICK_MPS : 0);
            const dvError = gap - targetGap;
            _st.coastHold2GapMps = gap;
            _st.coastHold2DvErrorMps = dvError;
            _st.coastHold2VcircAtApo = v_target_at_apside;
            _st.coastHold2VapoLive = v_live_at_apside;

            // Attitude target = velocity direction (prograde).
            //
            // Previously used the eccentricity-vector direction when
            // e_mag > 1e-6. Problem: at e_mag just above 1e-6 (typical
            // near-apex, near-circular), the ecc vector is numerically
            // ill-conditioned — direction is essentially noise (can be
            // 0.1-1 deg off from the true apside direction). Targeting
            // that noisy direction produced a misleading APEX attErr of
            // 0.006 deg while the TRUE tracking error against prograde
            // was 0.11 deg (visible in DEPLOY-DIAG). Velocity direction
            // is always well-defined and matches the physics spawn kick
            // direction exactly (physics.js: ux = vx/|v|, uy = vy/|v|).
            const speed_c = Math.hypot(body.vx, body.vy);
            const thetaApoLive = speed_c > 1 ? Math.atan2(-body.vx, body.vy) : body.theta;
            _st.coast2TargetThetaLive = thetaApoLive;

            // OMEGA FEEDFORWARD — target rotation rate, ANALYTIC formula
            // valid for ANY Kepler orbit (circle, ellipse, everything).
            //
            // thetaApoLive = atan2(-vx, vy) (velocity direction). Its rate:
            //   dtheta/dt = (vx*ay - vy*ax) / v^2       (chain rule)
            // For ballistic: ax = -GM*rx/r^3, ay = -GM*ry/r^3
            //   = -GM*(rx*vy - ry*vx) / (r^3 * v^2)
            //   = -GM*h / (r^3 * v^2)                   (h = specific ang. mom.)
            //
            // Sanity (circular): h = r*v, v^2 = GM/r -> |omega| = v/r. Correct.
            // Ellipse: same formula, h from actual r x v. No eccentricity
            // assumption. Works everywhere.
            //
            // WHY NOT finite-diff: prev-tick thetaApoLive - current, divided
            // by dt, gives lagged rate + numerical noise. That residual was
            // the 0.0555 deg attErr (matches 0.078-0.0555 = 22.5 deg-per-
            // cent of original PD lag; slow drift not oscillation confirms
            // systematic lag, not noise).
            let _omegaTgt = 0;
            {
              const _rO = Math.hypot(body.rx, body.ry);
              const _vO = Math.hypot(body.vx, body.vy);
              if (_rO > 1 && _vO > 0.01 && env && Number.isFinite(env.GM_EARTH)) {
                // h = rx*vy - ry*vx  (specific angular momentum, sim convention)
                const _hO = body.rx * body.vy - body.ry * body.vx;
                // d(atan2(-vx,vy))/dt = +mu*h/(r^3*v^2). Note the POSITIVE sign:
                // derived from d(theta)/dt = (vx*ay - vy*ax)/v^2 with ballistic
                // ax,ay = -mu*r/r^3. Sanity (circular): h=r*v, v^2=mu/r -> |omega|=v/r.
                // An earlier version had -mu*h/... — sign reversed, so feedforward
                // pushed the wrong way (0.078 -> 0.1018 deg, worse than no feedforward).
                _omegaTgt = env.GM_EARTH * _hO / (_rO * _rO * _rO * _vO * _vO);
                // Glitch guard — reasonable LEO range
                if (Math.abs(_omegaTgt) > 0.05) _omegaTgt = 0;
              }
            }
            _st.hold2PrevThetaApoLive = thetaApoLive;
            _st.hold2PrevT = simT;
            _st.hold2OmegaTgt = _omegaTgt;

            // Apogee-peak FIRST — unconditional eject (trim state irrelevant).
            const prevVr = _st._prevVr2;
            _st._prevVr2 = vr_c;
            const apogeePeak =
              prevVr !== null &&
              prevVr !== undefined &&
              prevVr > 0 &&
              vr_c <= 0;
            const perigeePeak =
              prevVr !== null &&
              prevVr !== undefined &&
              prevVr < 0 &&
              vr_c >= 0;

            // PAYLOAD-APEX DETECTION — fire at the PAYLOAD's own apside, not stage's.
            //
            // Physics spawns the payload at stage base + totalH (nose tip). The
            // payload's radial direction differs from the stage's by theta ~ L/r,
            // where L = payload spawn offset from stage CoM ~ stage.height. So
            // the stage-frame prograde kick (3 m/s) gains a radial component
            // in the payload frame:
            //   vr_pay = vr_stage + (L/r)*(V_stage + KICK)
            // At stage apex (vr_stage=0): vr_pay = +(L/r)*(V+KICK) — the payload
            // is still CLIMBING. Its own apex is (L/r)*(V+KICK)/g seconds
            // after the stage apex (~2s for a 320 km target). Firing at the
            // stage apex spawns the payload while it's still climbing → ecc
            // ~1.9e-6, split ~26m — SYSTEMATIC (matches DEPLOY-DIAG exactly).
            //
            // Fire 1 tick before payload-apex prediction crosses zero -> spawn
            // lands at payload apex (vr_pay ~ 0) -> true circular payload orbit.
            //
            // Fallback: if env.PAYLOAD_DEPLOY_OFFSET_M is missing (=0), vr_pay
            // degenerates to vr_stage -> payload apex == stage apex -> old
            // behavior. Acceptable degradation.
            // L = sum of current body.members' heights. This EXACTLY matches
            // physics.js releasePayloadOnActiveBody's spawn offset:
            //   payloadRx = active.rx + totalH * upX
            //   totalH = active.members.reduce((s,m) => s + m.height, 0)
            // Same source, same tick, no env dependency, no stageRole lookup.
            // Robust across stage-role detection failures, worker scope issues,
            // and future physics.js spawn-formula changes (as long as it stays
            // "base + sum of member heights", which is the current design).
            const _L = (body.members && body.members.length) ?
              body.members.reduce((s, m) => s + (Number.isFinite(m.height) ? m.height : 0), 0) : 0;
            const _KICK = (env && Number.isFinite(env.PAYLOAD_EJECT_KICK_MPS))
              ? env.PAYLOAD_EJECT_KICK_MPS : 0;
            const _V_s = Math.hypot(body.vx, body.vy);
            const _geom = (_L > 0 && r_c > 1) ? (_L / r_c) * (_V_s + _KICK) : 0;
            const vr_pay = vr_c + _geom;

            // dvr/dt from the last 2 ticks. Coasting at 320km: no thrust/drag,
            // so dvr/dt ~ -g (radial gravity). Per tick: -g*dt ~ -0.111 m/s.
            // (Payload vr drifts by the same dvrdt — L, V_s, r_c are essentially
            // constant over one tick.)
            const dvrdt = (prevVr !== null && prevVr !== undefined && dt > 0)
              ? (vr_c - prevVr) / dt : 0;
            const vrNext = vr_pay + dvrdt * dt;
            const apogeePeakNextTick = (vr_pay > 0) && (vrNext <= 0);
            const perigeePeakNextTick = (vr_pay < 0) && (vrNext >= 0);

            // Prefer the predicted (fire at N-1, spawn AT apside) path over the
            // confirmed (fire at apex, spawn 1 tick late) fallback. Old detection
            // is kept so a noisy dvr/dt or unusual tick ordering can't strand
            // us without a deploy trigger.
            // Payload apex only — stage apex is ~2s earlier and would fire too
            // early, defeating the whole point of the payload-frame prediction.
            const deployPeak = (_st.coast2TargetApside === 'peri')
              ? perigeePeakNextTick
              : apogeePeakNextTick;

            // [DEBUG] APEX tick log — only when near apex.
            if (Math.abs(vr_pay) < 0.3) {
              const _attErrDeg = _wrapPi(body.theta - thetaApoLive) * (180 / Math.PI);
              if (DEBUG_DEPLOY) console.log('[APEX-t' + simT.toFixed(4) + ']' +
                ' attErr=' + _attErrDeg.toFixed(4) + 'deg' +
                ' vr=' + vr_c.toFixed(5) +
                ' vr_pay=' + vr_pay.toFixed(5) +
                ' geom=' + _geom.toFixed(5) +
                ' L=' + _L.toFixed(2) +
                ' nMembers=' + (body.members ? body.members.length : 0) +
                ' dvrdt=' + (Number.isFinite(dvrdt) ? dvrdt.toFixed(3) : 'NaN') +
                ' vrNext=' + (Number.isFinite(vrNext) ? vrNext.toFixed(5) : 'NaN') +
                ' predNext=' + apogeePeakNextTick +
                ' oldPeak=' + apogeePeak +
                ' deployPeak=' + deployPeak +
                ' apside=' + _st.coast2TargetApside);
            }

            if (deployPeak) {
              if (DEBUG_DEPLOY) console.log('[DEPLOY-FIRE-t' + simT.toFixed(4) + ']' +
                ' vr=' + vr_c.toFixed(5) +
                ' prevVr=' + (prevVr !== null && prevVr !== undefined ? prevVr.toFixed(5) : 'null') +
                ' predNext=' + apogeePeakNextTick +
                ' oldPeak=' + apogeePeak +
                ' fireReason=' + (apogeePeakNextTick ? 'PREDICTED' : 'OLD'));
              // [STAGE-ORBIT] complete stage orbital state at fire tick
              try {
                const _rS = Math.hypot(body.rx, body.ry);
                const _rSx = body.rx / _rS, _rSy = body.ry / _rS;
                const _vrS = body.vx * _rSx + body.vy * _rSy;
                const _vtS = -body.vx * _rSy + body.vy * _rSx;
                const _vS = Math.hypot(body.vx, body.vy);
                const _vcS = Math.sqrt(env.GM_EARTH / _rS);
                const _v2S = body.vx * body.vx + body.vy * body.vy;
                const _rvS = body.rx * body.vx + body.ry * body.vy;
                const _exS = ((_v2S - env.GM_EARTH / _rS) * body.rx - _rvS * body.vx) / env.GM_EARTH;
                const _eyS = ((_v2S - env.GM_EARTH / _rS) * body.ry - _rvS * body.vy) / env.GM_EARTH;
                const _eS = Math.sqrt(_exS * _exS + _eyS * _eyS);
                if (DEBUG_DEPLOY) console.log('[STAGE-ORBIT] r=' + _rS.toFixed(2) +
                  ' vr=' + _vrS.toFixed(6) +
                  ' vt=' + _vtS.toFixed(4) +
                  ' speed=' + _vS.toFixed(4) +
                  ' v_circ=' + _vcS.toFixed(4) +
                  ' ecc_vec=' + _eS.toExponential(3));
              } catch (e) {}
              // DEPLOY DIAGNOSTIC: log stage state at deploy tick
              try {
                var _spd = Math.hypot(body.vx, body.vy);
                var _vd = Math.atan2(-body.vx, body.vy);
                var _ae = _wrapPi(body.theta - _vd) * 180 / Math.PI;
                var _kick = env.PAYLOAD_EJECT_KICK_MPS || 0;
                var _radKick = _kick * Math.sin(_ae * Math.PI / 180);
                var _proKick = _kick * Math.cos(_ae * Math.PI / 180);
                var _eccFromAtt = Math.abs(_radKick) / _spd;
                var _apexM = (6371000 + _targetPeriKm * 1000) * _eccFromAtt;
                if (DEBUG_DEPLOY) console.log("[DEPLOY-DIAG] attErr_deg=" + _ae.toFixed(4) + " speed=" + _spd.toFixed(4) + " kick=" + _kick.toFixed(3) + " prograde=" + _proKick.toFixed(4) + " radial=" + _radKick.toFixed(5) + " apexDevM=" + _apexM.toFixed(2));
                _st._stageVx = body.vx;
                _st._stageVy = body.vy;
                _st._stageSpeed = _spd;
              } catch (e) { console.log("[DEPLOY-DIAG] err", e); }
              _send(Guidance.cmdRcsDuty(null, idx));
              // Insertion block no longer releases the payload — that is a
              // MISSION-level decision now. We just mark the target-apside
              // crossing and let the DONE phase zero actuators and exit.
              _st.deployCommandSimTime = simT;
              _st.phase = "DONE";
              _st.phaseStart = simT;
              break;
            }

            // Attitude hold — torque-only RCS toward LIVE apogee direction.
            // PID (not PD): integrator eliminates steady-state lag; the apside
            // direction drifts ~0.066 deg/s, and PD would leave a persistent
            // ~0.05-0.1 deg offset = kick misalignment = payload ecc.
            let attDuties = null;
            let attTorqueAchieved = 0;
            if (dNext && dNext.massProps) {
              const I_next = dNext.massProps.I;
              if (!_st.hold2IntArmed) {
                _st.hold2ThetaInt = 0;
                _st.hold2IntArmed = true;
                _st.hold2LastRcsTorque = 0;
              }
              // PLAIN PD on CURRENT actual state (no 1-tick prediction of body).
              //
              // Earlier version predicted body's N+1 state via:
              //   alphaPred = alphaEnv + tauRcsLastTick/I
              //   thetaPred = theta + omega*dt + 0.5*alphaPred*dt^2
              //   omegaPred = omega + alphaPred*dt
              // User observed this destabilizes: the "imagined" next-tick state
              // (built from the last-commanded RCS torque) fights the actual
              // controller output. When RCS quantization causes the actual
              // applied torque to differ from the last-commanded one (likely at
              // bang-bang boundaries), the predicted state becomes wrong, KD
              // amplifies the error, RCS fires harder, system chases a ghost.
              //
              // Reverting to plain PD on actual state. Analytic omega_target
              // feedforward (_omegaTgt) is KEPT — it's a TARGET rotation rate
              // (physics-correct, ellipse-safe), not a predicted body state.
              const thetaErr = _wrapPi(body.theta - thetaApoLive);
              const kiH2 = Number.isFinite(cfg.COAST_HOLD_ATT_KI) ? cfg.COAST_HOLD_ATT_KI : 0.0;
              const kpH2 = Number.isFinite(cfg.COAST_HOLD_ATT_KP) ? cfg.COAST_HOLD_ATT_KP : 15.0;
              const kdH2 = Number.isFinite(cfg.COAST_HOLD_ATT_KD) ? cfg.COAST_HOLD_ATT_KD : 5.0;
              if (Math.abs(thetaErr) < 0.5 * Math.PI / 180) {
                _st.hold2ThetaInt = Math.max(-0.005, Math.min(0.005, _st.hold2ThetaInt + thetaErr * dt));
              }
              // Rate RELATIVE to rotating target (feedforward on target only).
              const omegaRel = body.omega - _omegaTgt;
              const tau_desired =
                -I_next * (kpH2 * thetaErr + kdH2 * omegaRel + kiH2 * _st.hold2ThetaInt);
              const result = GuideRCS.targetTorqueRcsNoNetForce(snapshot, tau_desired, idx);
              if (result && result.fires.length) {
                attDuties = result.duties;
                attTorqueAchieved = Number.isFinite(result.torqueAchieved) ? result.torqueAchieved : 0;
              }
              // [TORQUE-DIAG] — is RCS saturated? Is KI working?
              if (Math.abs(vr_pay) < 0.3) {
                const _tauAch = Number.isFinite(attTorqueAchieved) ? attTorqueAchieved : 0;
                const _sat = (result && result.saturated) ? 1 : 0;
                if (DEBUG_DEPLOY) console.log('[TORQUE-DIAG-t' + simT.toFixed(4) + ']' +
                  ' attErr=' + (thetaErr*180/Math.PI).toFixed(4) + 'deg' +
                  ' tauDes=' + tau_desired.toFixed(0) +
                  ' tauAch=' + _tauAch.toFixed(0) +
                  ' sat=' + _sat +
                  ' KPterm=' + (kpH2 * thetaErr).toFixed(6) +
                  ' KDterm=' + (kdH2 * omegaRel).toFixed(6) +
                  ' KIterm=' + (kiH2 * _st.hold2ThetaInt).toFixed(6));
              }
            }

            // Axial trim — net-force RCS only. Drive gap to eject kick.
            // dvError > 0 -> too slow -> prograde ("up").
            // dvError < 0 -> too fast -> retrograde ("dn").
            // [TRIM-DIAG] — log axial trim state near fire tick
            if (Math.abs(vr_pay) < 0.3) {
              const _dutyPrev = Math.min(1, Math.abs(dvError) / Math.max(Number.isFinite(cfg.COAST_HOLD_2_TRIM_FAR_MPS) ? cfg.COAST_HOLD_2_TRIM_FAR_MPS : 0.01, 1e-6));
              const _tolPrev = Number.isFinite(cfg.COAST_HOLD_2_TRIM_TOL_MPS) ? cfg.COAST_HOLD_2_TRIM_TOL_MPS : 0.0001;
              if (DEBUG_DEPLOY) console.log('[TRIM-DIAG-t' + simT.toFixed(4) + ']' +
                ' dvErr=' + dvError.toFixed(6) +
                ' duty=' + _dutyPrev.toFixed(5) +
                ' fires=' + (Math.abs(dvError) > _tolPrev && _dutyPrev >= 0.005));
            }
            let axialDuties = null;
            const TRIM_TOL = Number.isFinite(cfg.COAST_HOLD_2_TRIM_TOL_MPS)
              ? cfg.COAST_HOLD_2_TRIM_TOL_MPS : 0.00001;
            const TRIM_FAR = Number.isFinite(cfg.COAST_HOLD_2_TRIM_FAR_MPS)
              ? cfg.COAST_HOLD_2_TRIM_FAR_MPS : 0.0;
            // Lowered from 0.02 to 0.005 (0.5% min duty) — allows trim to
            // fire near convergence, where dvError is small and duty is tiny.
            // At 0.02, trim stopped firing once duty dropped below 2%, leaving
            // a residual of ~0.0014 m/s (the 4.7m apo-peri split).
            const DEADBAND_DUTY = 0.005;
            if (Math.abs(dvError) > TRIM_TOL) {
              const direction = dvError > 0 ? "up" : "dn";
              const duty = Math.min(1, Math.abs(dvError) / Math.max(TRIM_FAR, 1e-6));
              if (duty >= DEADBAND_DUTY) {
                const raw = GuideRCS.postSeparationAxialDuty(snapshot, idx, direction);
                if (raw) {
                  axialDuties = {};
                  Object.keys(raw).forEach(function (pod) {
                    const d = raw[pod];
                    if (!d) return;
                    axialDuties[pod] = {
                      up: (d.up || 0) * duty,
                      dn: (d.dn || 0) * duty,
                      lat: (d.lat || 0) * duty,
                    };
                  });
                }
              }
            }

            const merged = _mergeRcsDuties(attDuties, axialDuties);
            if (merged) _send(Guidance.cmdRcsDuty(merged, idx));
            else _send(Guidance.cmdRcsDuty(null, idx));
            _st.hold2LastRcsTorque = attTorqueAchieved;
            break;
          }

          // ==========================================================
          // DONE — payload monitor + attitude hold.
          // Mission-level code handles the dwell + suicide dispatch.
          // ==========================================================
          // DONE — insertion complete. Zero actuators and exit immediately.
          // Payload release, clearance monitoring, dwell, and suicide
          // dispatch all live at mission level now.
          case "DONE": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));
            _send(Guidance.cmdRcsDuty(null, idx));
            if (DEBUG_DEPLOY) {
              console.log('[INSERTION-DONE-t' + simT.toFixed(4) + ']' +
                ' apside=' + _st.coast2TargetApside +
                ' finalApo=' + (Number.isFinite(_st.lastApogeeKm) ? _st.lastApogeeKm.toFixed(2) : '?') +
                ' finalPeri=' + (Number.isFinite(_st.lastPerigeeKm) ? _st.lastPerigeeKm.toFixed(2) : '?'));
            }
            _done = true;
            _result = {
              stageBodyIdx: _bodyIdx,
              deployCommandSimTime: _st.deployCommandSimTime,
              coast2TargetApside: _st.coast2TargetApside,
              coast2TargetThetaInertial: _st.coast2TargetThetaInertial,
              finalApogeeKm: _st.lastApogeeKm,
              finalPerigeeKm: _st.lastPerigeeKm,
            };
            break;
          }
          default:
            break;
        }
      }

      return {
        start(constants, bodyIdx, missionCtx) {
          if (!constants)
            throw new Error("insertion.start: constants required");
          if (!Number.isInteger(bodyIdx))
            throw new Error("insertion.start: bodyIdx required");
          _constants = JSON.parse(JSON.stringify(constants));
          _bodyIdx = bodyIdx;
          _missionCtx = missionCtx || {};
          _done = false;
          _result = null;

          // Self-healing apside derivation (no legacy fallback):
          //   - Both set      → use as-is
          //   - Only apside1  → mirror to apside2 (auto circular)
          //   - Only apside2  → mirror to apside1 (auto circular)
          //   - Neither set   → 320/320 (sane default)
          // apo = max(apside1, apside2), peri = min(apside1, apside2) — so
          // user order never matters.
          const _ap1Raw = Number.isFinite(constants.TARGET_APSIDE1_ALT_KM)
            ? constants.TARGET_APSIDE1_ALT_KM
            : (Number.isFinite(constants.TARGET_APSIDE2_ALT_KM)
                ? constants.TARGET_APSIDE2_ALT_KM : 320);
          const _ap2Raw = Number.isFinite(constants.TARGET_APSIDE2_ALT_KM)
            ? constants.TARGET_APSIDE2_ALT_KM
            : _ap1Raw;
          _targetApoKm = Math.max(_ap1Raw, _ap2Raw);
          _targetPeriKm = Math.min(_ap1Raw, _ap2Raw);

          _st.init = false;
          _st.ticks = 0;
          _st.phase = "STAGE_BURN";
          _st.phaseStart = 0;
_st.stageBurnSpooled = false;
_st.stageBurnAoaSeeded = false;
_st.sbBiasEff = NaN;
_st.sbAoaInt = 0;
_st.lastApogeeKm = 0;
          _st.lastPerigeeKm = null;
          _st._prevApogeeErr = null;
          _st.coastTargetThetaInertial = null;
          _st.coastRotateStartTilt = null;
          _st.coastRotateMid = null;
          _st.coastTBurnPractical = 0;
          _st.coastVOrbital = 0;
          _st._prevVr = null;
          _st.coastRotateSecondPass = false;
          _st.coastRotateEndDeltaV = null;
          _st.coastRotateEndTRem = null;
          _st.circCurrentV = 0;
          _st.circTargetV = 0;
          _st.circErr = 0;
          _st.circAchieved = false;
          _st.coast2TargetThetaInertial = null;
          _st.coast2RotateStartTilt = null;
          _st.coast2RotateMid = null;
          _st._prevVr2 = null;
          _st.coast2TargetApside = 'apo';
          _st.hold1ThetaInt = 0;
          _st.hold1IntArmed = false;
          _st.hold2ThetaInt = 0;
          _st.hold2IntArmed = false;
          _st.hold2LastRcsTorque = 0;
          _st.hold2PrevThetaApoLive = null;
          _st.hold2PrevT = null;
          _st.hold2OmegaTgt = 0;
          _st.deployCommandSimTime = null;
          _st.payloadCleared = false;
          _st._spawnLogged = false;
          _st.coast2TargetThetaLive = null;
          _st.coastHold2GapMps = null;
          _st.coastHold2DvErrorMps = null;
          _st.coastHold2VcircAtApo = null;
          _st.coastHold2VapoLive = null;

          _payloadBodyCountAtDeploy = 0;
          _deployCmdTick = -1;
        },

        tick(snapshot) {
          if (_done) return;
          if (!snapshot || !snapshot.bodies || !snapshot.bodies[_bodyIdx])
            return;
          _tick(snapshot);
        },

        stop() {
          _send(Guidance.cmdSetAllThrottle(0));
          _send(Guidance.cmdSetGimbalRate(0));
          _send(Guidance.cmdRcsDuty(null));
          _st.init = false;
          _done = false;
        },

        isDone() {
          return _done;
        },
        getResult() {
          return _result ? Object.assign({}, _result) : null;
        },
        getStatus() {
          //sehran
    // Compute circ-burn trigger lead exactly ONCE per instance, then
    // freeze. Value = stage engine's startupDurationS (from its
    // thruster type spec) + mission CIRC_TRIGGER_LEAD_S. Both are
    // constants; per-tick recompute would give the same answer every
    // time, so we cache after the first successful compute.
    if (_st._circLeadCached === undefined) {
      let startupS = 0;
      try {
        const sd = (typeof Derivation !== 'undefined' && Derivation.getStackData) ?
          Derivation.getStackData() : null;
        if (sd && Array.isArray(sd.members)) {
          for (let i = 0; i < sd.members.length; i++) {
            const m = sd.members[i];
            if (!m || m.stageRole !== 'stage') continue;
            const g = m.engineThrusters &&
              (m.engineThrusters.gimbal || m.engineThrusters.fixed);
            if (!g || !g.thrusterTypeId) continue;
            const t = Derivation.getTypeById(g.thrusterTypeId);
            if (!t || !Array.isArray(t.parameterSchema)) continue;
            const ent = t.parameterSchema.find(p => p.key === 'startupDurationS');
            if (ent && Number.isFinite(ent.value)) { startupS = ent.value; break; }
          }
        }
      } catch (e) {}
      const userLead = (_constants && Number.isFinite(_constants.CIRC_TRIGGER_LEAD_S)) ?
        _constants.CIRC_TRIGGER_LEAD_S : 0;
      _st._circLeadCached = startupS + userLead;
    }
    return {
      phase: _st.phase,
      ticks: _st.ticks,
      apogeeKm: _st.lastApogeeKm,
      perigeeKm: _st.lastPerigeeKm,
      coastTBurnPractical: _st.coastTBurnPractical,
      coastVOrbital: _st.coastVOrbital,
      circTriggerLeadS: _st._circLeadCached,
            coastTargetThetaDeg:
              _st.coastTargetThetaInertial != null
                ? (_st.coastTargetThetaInertial * 180) / Math.PI
                : null,
            coast2TargetThetaDeg:
              _st.coast2TargetThetaInertial != null
                ? (_st.coast2TargetThetaInertial * 180) / Math.PI
                : null,
            circCurrentV: _st.circCurrentV,
            circTargetV: _st.circTargetV,
            circErr: _st.circErr,
            circAchieved: _st.circAchieved,
            coastHold2TargetThetaLiveDeg:
              _st.coast2TargetThetaLive != null
                ? (_st.coast2TargetThetaLive * 180) / Math.PI
                : null,
            coastHold2GapMps: _st.coastHold2GapMps,
            coastHold2DvErrorMps: _st.coastHold2DvErrorMps,
            coastHold2VcircAtApo: _st.coastHold2VcircAtApo,
            coastHold2VapoLive: _st.coastHold2VapoLive,
            coastDeltaV: _st.coastRotateEndDeltaV,
            coastTRem: _st.coastRotateEndTRem,
            deployCommandSimTime: _st.deployCommandSimTime,
            payloadCleared: _st.payloadCleared,
          };
        },
        getBodyIdx() {
          return _bodyIdx;
        },

        getState() {
  return {
    bodyIdx: _bodyIdx,
    constants: _constants ? JSON.parse(JSON.stringify(_constants)) : null,
    missionCtx: _missionCtx ? JSON.parse(JSON.stringify(_missionCtx)) : null,
    done: _done,
    result: _result ? JSON.parse(JSON.stringify(_result)) : null,
    st: JSON.parse(JSON.stringify(_st)),
    payloadBodyCountAtDeploy: _payloadBodyCountAtDeploy,
    deployCmdTick: _deployCmdTick,
  };
},
setState(s) {
  if (!s) return;
  _bodyIdx = Number.isInteger(s.bodyIdx) ? s.bodyIdx : null;
  _constants = s.constants ? JSON.parse(JSON.stringify(s.constants)) : null;
  _missionCtx = s.missionCtx ? JSON.parse(JSON.stringify(s.missionCtx)) : {};
  _done = !!s.done;
  _result = s.result ? JSON.parse(JSON.stringify(s.result)) : null;
  if (s.st) Object.assign(_st, s.st);
  _payloadBodyCountAtDeploy = s.payloadBodyCountAtDeploy || 0;
  _deployCmdTick = Number.isInteger(s.deployCmdTick) ? s.deployCmdTick : -1;
  // Recompute derived target apsides from restored constants (start() is
  // not called during state restore — without this, _targetApoKm/PeriKm
  // would stay at their 320/320 defaults even if the config was different).
  // Self-healing: mirror single apside to the other (auto circular).
  if (_constants) {
    const _ap1 = Number.isFinite(_constants.TARGET_APSIDE1_ALT_KM)
      ? _constants.TARGET_APSIDE1_ALT_KM
      : (Number.isFinite(_constants.TARGET_APSIDE2_ALT_KM)
          ? _constants.TARGET_APSIDE2_ALT_KM : 320);
    const _ap2 = Number.isFinite(_constants.TARGET_APSIDE2_ALT_KM)
      ? _constants.TARGET_APSIDE2_ALT_KM
      : _ap1;
    _targetApoKm = Math.max(_ap1, _ap2);
    _targetPeriKm = Math.min(_ap1, _ap2);
  }
},
        
        getConstants() {
          return _constants ? JSON.parse(JSON.stringify(_constants)) : null;
        },
        setConstants(patch) {
          if (_constants && patch) Object.assign(_constants, patch);
        },
      };
    },
  },

  // ==========================================================================
  // SUICIDE — generic deorbit block.
  //
  // Given any body and a target resting area, aligns the body to retrograde,
  // runs the deorbit burn to a coarse impact-angle cutoff, then holds
  // attitude and RCS-trims the impact point. Ends when trim converges (or
  // the trim timeout elapses) with all engines off.
  //
  // missionCtx.restingArea (optional): { midWestDeg, westStartDeg, westEndDeg }.
  // Falls back to env's REMOTE_AREA_* values (V2 identical).
  // ==========================================================================
  suicide: {
    name: "suicide",
    displayName: "Suicide Burn (Deorbit)",
    description:
      "Aligns any body to retrograde, runs a suicide burn to a resting area, RCS-trims the impact. Generic — usable on any body that needs a controlled deorbit.",
    defaultConstants: {
      SUICIDE_ROTATE_TOL_DEG: 1.0,
      SUICIDE_ROTATE_OMEGA_TOL: 0.02,
      SUICIDE_ROTATE_TIMEOUT_S: 120,
      SUICIDE_ATT_KP: 0.5,
      SUICIDE_ATT_KD: 4.0,
      SUICIDE_PREDICT_DT_S: 1, // Reduced from 2 to 1 for exact surface crossing resolution
      SUICIDE_PREDICT_HORIZON_S: 4000,
      SUICIDE_BURN_MAX_S: 600,
      SUICIDE_BURN_COARSE_MARGIN_DEG: 0.5,
      SUICIDE_TRIM_TOL_DEG: 0.1,
      SUICIDE_TRIM_TOL_M: 200,
      SUICIDE_TRIM_FAR_M: 55597, // = legacy 0.5 deg; gain unchanged, deadband does the fine work
      SUICIDE_TRIM_FAR_DEG: 0.5,
      // Lowered from 0.15 — at small errors (just above TOL), 15% duty
// accumulates meaningful Δv over the long remaining fall time and
// causes overshoot. 0.03 is close to RCS noise floor but still
// enough to nudge.
SUICIDE_TRIM_MIN_DUTY: 0.03,
      SUICIDE_TRIM_MAX_S: 120,
      // Absolute Earth-fixed angle (degrees) of the desired impact point.
      // null / out-of-range => fall back to _missionCtx.restingArea or
      // env.REMOTE_AREA_MID_WEST_DEG. Mission code overrides this per-mission
      // by passing the value in the config clone at suicideBlock.start().
      TARGET_IMPACT_EF_DEG: null,
    },
    importantFields: [],
    createInstance: function () {
      let _constants = null;
      let _bodyIdx = null;
      let _missionCtx = null;
      let _done = false;
      let _result = null;

      const _st = {
        init: false,
        ticks: 0,
        phase: "SUICIDE_ROTATE",
        phaseStart: 0,
        suicideBurnStartT: 0,
        suicideImpactEf: null,
        suicideDlambda: null,
            suicideTrimDone: false,
    suicideTrimStartT: 0,
  };

      function _send(cmd) {
        if (!cmd) return;
        if (cmd.targetBodyIdx === undefined) cmd.targetBodyIdx = _bodyIdx;
        Guidance.send(cmd);
      }

      function _wrapPi(x) {
        while (x > Math.PI) x -= 2 * Math.PI;
        while (x < -Math.PI) x += 2 * Math.PI;
        return x;
      }

      // ---- Leapfrog ballistic impact prediction — verbatim from V2 ----
      function _predictImpact(
        rx,
        ry,
        vx,
        vy,
        simTimeNow,
        dtPred,
        maxT,
        GM,
        R,
        omegaE,
      ) {
        let px = rx,
          py = ry,
          pvx = vx,
          pvy = vy,
          t = 0;
        while (t < maxT) {
          const r = Math.hypot(px, py);
          if (r <= R) {
            const phiInertial = Math.atan2(px, py);
            const phiEf = phiInertial - omegaE * (simTimeNow + t);
            return { phiEf, tImpact: t, rImpact: r };
          }
          const r3 = r * r * r;
          const ax = (-GM * px) / r3,
            ay = (-GM * py) / r3;
          const vxh = pvx + 0.5 * ax * dtPred;
          const vyh = pvy + 0.5 * ay * dtPred;
          const nx = px + vxh * dtPred;
const ny = py + vyh * dtPred;
const nr = Math.hypot(nx, ny);
if (nr <= R) {
  const f = (r - R) / Math.max(1e-9, r - nr);
  const ix = px + (nx - px) * f;
  const iy = py + (ny - py) * f;
  const ti = t + f * dtPred;
  const phiEf = Math.atan2(ix, iy) - omegaE * (simTimeNow + ti);
  return { phiEf, tImpact: ti, rImpact: R };
}
const nr3 = nr * nr * nr;
          pvx = vxh + 0.5 * ((-GM * nx) / nr3) * dtPred;
          pvy = vyh + 0.5 * ((-GM * ny) / nr3) * dtPred;
          px = nx;
          py = ny;
          t += dtPred;
        }
        return null;
      }

      function _tick(snapshot) {
  _st.ticks++;
  const idx = _bodyIdx;
  const body = snapshot.bodies[idx];
  if (!body) return;
  const simT = snapshot.simTime;
  
// Cache circ-burn trigger lead exactly ONCE per instance.
//
// Fires the first tick where body.engines and _constants are both
// populated. After that, the value is never recomputed — it's a
// pure function of two constants (thruster type's startupDurationS
// and the mission's CIRC_TRIGGER_LEAD_S), so caching it for the
// life of this insertion block instance is exactly equivalent to
// recomputing it, without the per-tick cost.
//
// Retry loop: on the split tick, engine arrays can still be empty
// (rebuildEnginesForBody runs after members change). Waiting a
// few ticks for them to populate is what the earlier single-shot
// version missed.
if (_st.lastCircTriggerLeadS === 0 &&
  body.engines && body.engines.length &&
  _constants) {
  const s0 = body.engines[0].startupDurationS;
  const userLead = _constants.CIRC_TRIGGER_LEAD_S;
  const total = (Number.isFinite(s0) ? s0 : 0) +
    (Number.isFinite(userLead) ? userLead : 0);
  if (total > 0) {
    _st.lastCircTriggerLeadS = total;
  }
}
  
  if (!_st.init) {
          _st.init = true;
          _st.phase = "SUICIDE_ROTATE";
          _st.phaseStart = simT;
        }

        const d = Derivation.derive(snapshot, idx);
        if (!d || !d.massProps) return;
        const env = Derivation.getEnv();
        const dt = env.DT;
        const M_d = d.massProps.M;

        let dNext = null;
        if (M_d > 0) {
          const cosT = Math.cos(d.theta),
            sinT = Math.sin(d.theta);
          const thrustIx = d.thrustBodyX * cosT - d.thrustBodyY * sinT;
          const thrustIy = d.thrustBodyX * sinT + d.thrustBodyY * cosT;
          const aIx = d.gVecX + (thrustIx + d.dragVecX) / M_d;
          const aIy = d.gVecY + (thrustIy + d.dragVecY) / M_d;
          const sloshNow = body.slosh || { offset: 0, velocity: 0 };
          dNext = Derivation.deriveForState(snapshot, idx, {
            rx: d.rx + d.vx * dt,
            ry: d.ry + d.vy * dt,
            vx: d.vx + aIx * dt,
            vy: d.vy + aIy * dt,
            theta: d.theta + d.omega * dt + 0.5 * d.alphaAng * dt * dt,
            omega: d.omega + d.alphaAng * dt,
            slosh: {
              offset: (sloshNow.offset || 0) + (sloshNow.velocity || 0) * dt,
              velocity: sloshNow.velocity || 0,
            },
          });
        }

        const cfg = _constants;
        const restingArea = (_missionCtx && _missionCtx.restingArea) || null;
        let midWestDeg;
        // Target impact selection. Priority:
        //   1. cfg.TARGET_IMPACT_EF_DEG (mission-supplied, absolute Earth-fixed deg)
        //   2. _missionCtx.restingArea.midWestDeg (legacy, "degrees west of launch")
        //   3. env.REMOTE_AREA_MID_WEST_DEG (fallback default)
        // Both 1 and 2 convert to the "west of launch meridian" form the rest of
        // this case uses via lambdaMidEf = launch_angle - midWestRad.
        if (Number.isFinite(cfg.TARGET_IMPACT_EF_DEG) && Math.abs(cfg.TARGET_IMPACT_EF_DEG) <= 360) {
          const launchDeg = ((env.LAUNCH_SITE_ANGLE_0 || 0) * 180) / Math.PI;
          midWestDeg = launchDeg - cfg.TARGET_IMPACT_EF_DEG;
        } else {
          midWestDeg =
            restingArea && Number.isFinite(restingArea.midWestDeg)
              ? restingArea.midWestDeg
              : env.REMOTE_AREA_MID_WEST_DEG || 0;
        }

        switch (_st.phase) {
          // ==========================================================
          case "SUICIDE_ROTATE": {
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));

            const elapsed = simT - _st.phaseStart;
            if (elapsed >= cfg.SUICIDE_ROTATE_TIMEOUT_S) {
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.phase = "SUICIDE_BURN";
              _st.phaseStart = simT;
              _st.suicideBurnStartT = simT;
              break;
            }

            const speed = Math.hypot(body.vx, body.vy);
            if (speed < 1) {
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.phase = "SUICIDE_BURN";
              _st.phaseStart = simT;
              _st.suicideBurnStartT = simT;
              break;
            }
            const ux_v = body.vx / speed;
            const uy_v = body.vy / speed;
            const targetThetaRad = Math.atan2(ux_v, -uy_v);

            const thetaErr = _wrapPi(body.theta - targetThetaRad);
            const omegaRel = body.omega;
            if (
              Math.abs(thetaErr) <
                (cfg.SUICIDE_ROTATE_TOL_DEG * Math.PI) / 180 &&
              Math.abs(omegaRel) < cfg.SUICIDE_ROTATE_OMEGA_TOL
            ) {

              _send(Guidance.cmdRcsDuty(null, idx));
              _st.phase = "SUICIDE_BURN";
              _st.phaseStart = simT;
              _st.suicideBurnStartT = simT;
              break;
            }

            const I_next = dNext && dNext.massProps ? dNext.massProps.I : 0;
            if (!(I_next > 0)) {
              _send(Guidance.cmdRcsDuty(null, idx));
              break;
            }
            const tau_desired =
              -I_next *
              (cfg.SUICIDE_ATT_KP * thetaErr + cfg.SUICIDE_ATT_KD * omegaRel);

            const result = GuideRCS.targetTorqueRcsNoNetForce(
              snapshot,
              tau_desired,
              idx,
            );
            if (result && result.fires.length)
              _send(Guidance.cmdRcsDuty(result.duties, idx));
            else _send(Guidance.cmdRcsDuty(null, idx));
            break;
          }

          // ==========================================================
          case "SUICIDE_BURN": {

            const burnS = simT - _st.suicideBurnStartT;
            if (burnS >= cfg.SUICIDE_BURN_MAX_S) {
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.phase = "SUICIDE_COAST";
              _st.phaseStart = simT;
              break;
            }

            const spoolS = body.engines[0].shutdownDurationS;
            let mdot_now_sb = 0,
              maxMFR_sb = 0;
            (body.engines || []).forEach((e) => {
              mdot_now_sb += e.massFlowRate || 0;
              if (
                Number.isFinite(e.maxMassFlowRate) &&
                e.maxMassFlowRate > maxMFR_sb
              ) {
                maxMFR_sb = e.maxMassFlowRate;
              }
            });
            const t_spool_sb =
              maxMFR_sb > 0 && mdot_now_sb > 0
                ? (mdot_now_sb * spoolS) / maxMFR_sb
                : spoolS;
            const dv_spool_sb =
              ((mdot_now_sb / 2) * body.engines[0].Ve * t_spool_sb) /
              Math.max(1, dNext.massProps.M);

            const ux_nose = -Math.sin(body.theta);
            const uy_nose = Math.cos(body.theta);
            const impact = _predictImpact(
              body.rx,
              body.ry,
              body.vx + ux_nose * dv_spool_sb,
              body.vy + uy_nose * dv_spool_sb,
              simT,
              cfg.SUICIDE_PREDICT_DT_S,
              cfg.SUICIDE_PREDICT_HORIZON_S,
              env.GM_EARTH,
              env.EARTH_RADIUS,
              env.EARTH_OMEGA,
            );

            if (impact) {
  const lambdaMidEf =
    (env.LAUNCH_SITE_ANGLE_0 || 0) - (midWestDeg * Math.PI) / 180;
  const lambdaCoarseEf =
    lambdaMidEf -
    (cfg.SUICIDE_BURN_COARSE_MARGIN_DEG * Math.PI) / 180;
  let dLambda = impact.phiEf - lambdaCoarseEf;
  // Wrap to [-π, π] for the same reason as the coast case:
  // the raw difference can be ±2π off when impact and target
  // straddle the ±180° meridian. Without this, cutoff fires
  // wildly early (at impact ≈ +166° instead of near the target).
  while (dLambda > Math.PI) dLambda -= 2 * Math.PI;
  while (dLambda < -Math.PI) dLambda += 2 * Math.PI;
  _st.suicideImpactEf = impact.phiEf;
  _st.suicideDlambda = dLambda;
  
  if (dLambda <= 0) {
    
                _send(Guidance.cmdSetAllThrottle(0));
                _send(Guidance.cmdSetGimbalRate(0));
                _send(Guidance.cmdRcsDuty(null, idx));
                _st.phase = "SUICIDE_COAST";
                _st.phaseStart = simT;
                break;
              }
            }

            _send(Guidance.cmdSetAllThrottle(0.001));

            const gimbals = (body.engines || []).filter((e) => e.gimbal);
            if (gimbals.length && dNext && dNext.massProps) {
              const speed = Math.hypot(body.vx, body.vy);
              if (speed > 1) {
                const ux_v = body.vx / speed;
                const uy_v = body.vy / speed;
                const targetThetaRad = Math.atan2(ux_v, -uy_v);
                const I_next = dNext.massProps.I;
                const thetaErr = _wrapPi(body.theta - targetThetaRad);
                const tau_desired =
                  -I_next *
                  (cfg.SUICIDE_ATT_KP * thetaErr +
                    cfg.SUICIDE_ATT_KD * body.omega);
                const g_N = gimbals[0].gimbalDeg || 0;
                const comX1 = dNext.massProps.comX;
                const comY1 = dNext.massProps.comY;
                let A_g = 0,
                  B_g = 0;
                gimbals.forEach((e) => {
                  const F = (e.massFlowRate || 0) * (e.Ve || 0);
                  A_g += ((e.x || 0) - comX1) * F;
                  B_g += F;
                });
                B_g *= comY1;
                const R_amp = Math.hypot(A_g, B_g);
                let g_req_rad = 0;
                if (R_amp > 1) {
                  const ratio = Math.max(-1, Math.min(1, tau_desired / R_amp));
                  const phi = Math.atan2(A_g, B_g);
                  const w1 = _wrapPi(Math.asin(ratio) - phi);
                  const w2 = _wrapPi(Math.PI - Math.asin(ratio) - phi);
                  g_req_rad = Math.abs(w1) <= Math.abs(w2) ? w1 : w2;
                }
                let g_req_deg = (g_req_rad * 180) / Math.PI;
                const _gMax = gimbals[0].gimbalMaxDeg;
                if (Math.abs(g_req_deg) > _gMax) {
                  g_req_deg = Math.sign(g_req_deg) * _gMax;
                }
                _send(_gimbalCmdMsg(g_req_deg, gimbals[0], dt));
              }
            }
            break;
          }

          // ==========================================================
          case "SUICIDE_COAST": {
  _send(Guidance.cmdSetAllThrottle(0));
  _send(Guidance.cmdSetGimbalRate(0));
  
  if (_st.suicideTrimDone) {
    _send(Guidance.cmdRcsDuty(null, idx));
    break;
  }
  
  if (_st.suicideTrimStartT === 0) _st.suicideTrimStartT = simT;
  if (simT - _st.suicideTrimStartT > cfg.SUICIDE_TRIM_MAX_S) {
    console.log('[suicide] trim TIMEOUT after ' + cfg.SUICIDE_TRIM_MAX_S
      + 's, residual err=' + (_st.suicideDlambda != null
        ? (_st.suicideDlambda * env.EARTH_RADIUS).toFixed(0) + 'm' : 'n/a'));
    _st.suicideTrimDone = true;
    _send(Guidance.cmdRcsDuty(null, idx));
    _done = true;
    _result = {
      bodyIdx: _bodyIdx,
      trimConverged: false,
      trimTimedOut: true,
      suicideImpactEfDeg: _st.suicideImpactEf != null ?
        (_st.suicideImpactEf * 180) / Math.PI : null,
      suicideDlambdaDeg: _st.suicideDlambda != null ?
        (_st.suicideDlambda * 180) / Math.PI : null,
    };
    break;
  }
  
  const lambdaMidEf =
    (env.LAUNCH_SITE_ANGLE_0 || 0) - (midWestDeg * Math.PI) / 180;
  
  const impact = _predictImpact(
    body.rx, body.ry, body.vx, body.vy, simT,
    cfg.SUICIDE_PREDICT_DT_S, cfg.SUICIDE_PREDICT_HORIZON_S,
    env.GM_EARTH, env.EARTH_RADIUS, env.EARTH_OMEGA);
  
  if (!impact) {
    _send(Guidance.cmdRcsDuty(null, idx));
    break;
  }
  
  let E_rad = impact.phiEf - lambdaMidEf;
  while (E_rad > Math.PI) E_rad -= 2 * Math.PI;
  while (E_rad < -Math.PI) E_rad += 2 * Math.PI;
  _st.suicideImpactEf = impact.phiEf;
  _st.suicideDlambda = E_rad;
  const E_deg = E_rad * 180 / Math.PI;
  // Downrange error in metres. 1 deg of Earth-fixed angle = R * pi/180.
  const _M_PER_DEG = (Math.PI / 180) * env.EARTH_RADIUS;
  const E_m = E_rad * env.EARTH_RADIUS;
  // Prefer metre constants; else convert the legacy degree ones (exact unit
  // conversion, so old presets keep their current behaviour).
  const TRIM_TOL_M = Number.isFinite(cfg.SUICIDE_TRIM_TOL_M)
    ? cfg.SUICIDE_TRIM_TOL_M
    : cfg.SUICIDE_TRIM_TOL_DEG * _M_PER_DEG;
  const TRIM_FAR_M = Number.isFinite(cfg.SUICIDE_TRIM_FAR_M)
    ? cfg.SUICIDE_TRIM_FAR_M
    : cfg.SUICIDE_TRIM_FAR_DEG * _M_PER_DEG;
  if (!_st._trimEntryLogged) {
    _st._trimEntryLogged = true;
    console.log('[suicide] COAST trim start err=' + E_m.toFixed(0) + 'm'
      + ' tol=' + TRIM_TOL_M.toFixed(0) + 'm far=' + TRIM_FAR_M.toFixed(0) + 'm'
      + ' maxS=' + cfg.SUICIDE_TRIM_MAX_S
      + ' tau=' + (Number.isFinite(cfg.SUICIDE_TRIM_LEAD_S) ? cfg.SUICIDE_TRIM_LEAD_S : 10));
  }
  
  // Converged → RCS off, done.
  if (Math.abs(E_m) < TRIM_TOL_M) {
    console.log('[suicide] trim CONVERGED err=' + E_m.toFixed(1) + 'm'
      + ' after ' + (simT - _st.suicideTrimStartT).toFixed(1) + 's');
    _st.suicideTrimDone = true;
    _send(Guidance.cmdRcsDuty(null, idx));
    _done = true;
    _result = {
      bodyIdx: _bodyIdx,
      trimConverged: true,
      trimTimedOut: false,
      suicideImpactEfDeg: impact.phiEf * 180 / Math.PI,
      suicideDlambdaDeg: E_deg,
      suicideErrorM: E_m,
    };
    break;
  }
  
  // ---- Lead-compensated proportional trim ----
  // dE/dt from last tick. Lead error predicts τ seconds ahead.
  // When E is closing rapidly (dE has opposite sign to E),
  // E_lead is smaller than E and can cross zero BEFORE E does,
  // so firing stops before overshoot. τ tunes how far we look
  // ahead.
  const prevE = _st._prevTrimE_rad;
  _st._prevTrimE_rad = E_rad;
  const _dEraw = (Number.isFinite(prevE) && dt > 0) ? (E_rad - prevE) / dt : 0;
  // A single 12.5 ms tick amplifies predictor jitter 80x; times tau=10 that is
  // 800x into the lead term, flipping firing direction every few ticks.
  // EMA over ~0.5 s cuts that noise gain ~40x.
  const _aTrim = dt > 0 ? Math.min(1, dt / 0.5) : 1;
  _st._trimDEma = Number.isFinite(_st._trimDEma)
    ? _st._trimDEma + _aTrim * (_dEraw - _st._trimDEma)
    : _dEraw;
  const dE = _st._trimDEma;
  const tau = Number.isFinite(cfg.SUICIDE_TRIM_LEAD_S) ?
    cfg.SUICIDE_TRIM_LEAD_S : 10;
  const E_lead_deg = (E_rad + tau * dE) * 180 / Math.PI;
  const E_lead_m = (E_rad + tau * dE) * env.EARTH_RADIUS;
  
  // Direction from the LEAD error's sign (not raw E). When lead
  // crosses zero, direction flips too — firing reverses to
  // catch any residual drift.
  const direction = E_lead_deg > 0 ? "up" : "dn";
  
  // Proportional duty on lead error. NO floor — duty freely
  // goes to zero as E_lead → 0. That's the fix for overshoot:
  // previously MIN_DUTY forced 3% firing at tiny errors, which
  // accumulated into a huge overshoot over the remaining fall.
  const FAR = TRIM_FAR_M;
  let duty = Math.min(1, Math.abs(E_lead_m) / Math.max(FAR, 1e-6));
  
  // Deadband is a chatter guard, NOT a floor — it means "don't
  // fire at all when lead error is negligible", not "fire at
  // least this much".
  const DEADBAND_DUTY = Math.min(0.5, (TRIM_TOL_M / 2) / Math.max(TRIM_FAR_M, 1e-6));
  if (duty < DEADBAND_DUTY) {
    _send(Guidance.cmdRcsDuty(null, idx));
    break;
  }
  
  if (_st._trimLogT === undefined || simT - _st._trimLogT >= 2) {
    _st._trimLogT = simT;
    console.log('[suicide] trim t=' + simT.toFixed(1)
      + ' err=' + E_m.toFixed(0) + 'm lead=' + E_lead_m.toFixed(0) + 'm'
      + ' dir=' + direction + ' duty=' + duty.toFixed(4)
      + ' elapsed=' + (simT - _st.suicideTrimStartT).toFixed(0) + 's');
  }
  const duties = GuideRCS.postSeparationAxialDuty(snapshot, idx, direction);
  if (!duties) {
    _send(Guidance.cmdRcsDuty(null, idx));
    break;
  }
  Object.keys(duties).forEach((podId) => {
    const dd = duties[podId];
    if (!dd) return;
    dd.up *= duty;
    dd.dn *= duty;
    dd.lat *= duty;
  });
  _send(Guidance.cmdRcsDuty(duties, idx));
  break;
}

          default:
            break;
        }
      }

      return {
        start(constants, bodyIdx, missionCtx) {
          if (!constants) throw new Error("suicide.start: constants required");
          if (!Number.isInteger(bodyIdx))
            throw new Error("suicide.start: bodyIdx required");
          _constants = JSON.parse(JSON.stringify(constants));
          _bodyIdx = bodyIdx;
          _missionCtx = missionCtx || {};
          _done = false;
          _result = null;

          _st.init = false;
          _st.ticks = 0;
          _st.phase = "SUICIDE_ROTATE";
          _st.phaseStart = 0;
          _st.suicideBurnStartT = 0;
          _st.suicideImpactEf = null;
          _st.suicideDlambda = null;
              _st.suicideTrimDone = false;
  _st.suicideTrimStartT = 0;
          _st._trimEntryLogged = false;
          _st._trimLogT = undefined;
          _st._trimDEma = undefined;
          _st._prevTrimE_rad = undefined;
  },

        tick(snapshot) {
          if (_done) return;
          if (!snapshot || !snapshot.bodies || !snapshot.bodies[_bodyIdx])
            return;
          _tick(snapshot);
        },

        stop() {
          _send(Guidance.cmdSetAllThrottle(0));
          _send(Guidance.cmdSetGimbalRate(0));
          _send(Guidance.cmdRcsDuty(null));
          _st.init = false;
          _done = false;
        },

        isDone() {
          return _done;
        },
        getResult() {
          return _result ? Object.assign({}, _result) : null;
        },
        getStatus() {
          return {
            phase: _st.phase,
            ticks: _st.ticks,
            suicideImpactEfDeg:
              _st.suicideImpactEf != null
                ? (_st.suicideImpactEf * 180) / Math.PI
                : null,
            suicideDlambdaDeg:
              _st.suicideDlambda != null
                ? (_st.suicideDlambda * 180) / Math.PI
                : null,
            suicideTrimDone: !!_st.suicideTrimDone,
          };
        },

        // Read-only deorbit window preview. Reuses this instance's _predictImpact
        // so there is exactly ONE impact predictor in the codebase. Never started,
        // never ticked -> sends no commands, burns no fuel.
        previewWindow(snapshot, bodyIdx, cfg, simT, targetEfRad, dvRetro) {
          const b = snapshot && snapshot.bodies && snapshot.bodies[bodyIdx];
          if (!b) return null;
          const env = Derivation.getEnv();
          const sp = Math.hypot(b.vx, b.vy);
          if (!(sp > 1)) return null;
          const ux = b.vx / sp, uy = b.vy / sp;
          const imp = _predictImpact(
            b.rx, b.ry, b.vx - ux * dvRetro, b.vy - uy * dvRetro, simT,
            cfg.SUICIDE_PREDICT_DT_S, cfg.SUICIDE_PREDICT_HORIZON_S,
            env.GM_EARTH, env.EARTH_RADIUS, env.EARTH_OMEGA);
          if (!imp) return null;
          let e = imp.phiEf - targetEfRad;
          while (e > Math.PI) e -= 2 * Math.PI;
          while (e < -Math.PI) e += 2 * Math.PI;
          return { impactEf: imp.phiEf, errRad: e, tImpact: imp.tImpact };
        },
        getBodyIdx() {
          return _bodyIdx;
        },
        getState() {
  return {
    bodyIdx: _bodyIdx,
    constants: _constants ? JSON.parse(JSON.stringify(_constants)) : null,
    missionCtx: _missionCtx ? JSON.parse(JSON.stringify(_missionCtx)) : null,
    done: _done,
    result: _result ? JSON.parse(JSON.stringify(_result)) : null,
    st: JSON.parse(JSON.stringify(_st)),
  };
},
setState(s) {
  if (!s) return;
  _bodyIdx = Number.isInteger(s.bodyIdx) ? s.bodyIdx : null;
  _constants = s.constants ? JSON.parse(JSON.stringify(s.constants)) : null;
  _missionCtx = s.missionCtx ? JSON.parse(JSON.stringify(s.missionCtx)) : {};
  _done = !!s.done;
  _result = s.result ? JSON.parse(JSON.stringify(s.result)) : null;
  if (s.st) Object.assign(_st, s.st);
},
        getConstants() {
          return _constants ? JSON.parse(JSON.stringify(_constants)) : null;
        },
        setConstants(patch) {
          if (_constants && patch) Object.assign(_constants, patch);
        },
      };
    },
  },

  // ==========================================================================
  // STANDARD_RTLS — booster return-to-launch-site ("Landback")
  //
  // Runs on the BOOSTER body only (same control authority as `ascent`:
  // booster engines / gimbal / grid fins / RCS). Starts right after stage
  // separation and ends when the booster is on the pad.
  //
  // Internal phases, in order:
  //   FLIP             — flip manoeuvre (turn engines-first → retrograde/boostback attitude)
  //   BOOSTBACK_BURN   — boostback burn, cancels downrange velocity, targets the pad
  //   PRE_ENTRY_STEER  — attitude / grid-fin steering into the entry-burn window
  //   ENTRY_BURN       — entry burn (slows the booster before dense atmosphere)
  //   POST_ENTRY_STEER — aerodynamic steering (grid fins) down to the landing-burn window
  //   LANDING_BURN     — suicide-style landing burn, legs deploy
  //   TOUCHDOWN        — engines off, confirm contact, block ends
  //
  // Lifecycle, phase machine, status and save/restore are real. FLIP is
  // implemented; the other phase handlers are TODO stubs that return false
  // ("not done yet") and simply hold the phase until they are written. A
  // handler returns true when its exit condition is met. A phase gets a
  // timeout only if its <PHASE>_TIMEOUT_S constant exists (see TIMEOUT_KEY).
  // ==========================================================================
  returnHomeV3: {
    name: "returnHomeV3",
    displayName: "Standard RTLS (Landback)",
    description:
      "Booster return-to-launch-site. Flip → boostback → pre-entry steer → entry burn → post-entry steer → landing burn → touchdown. Controls the booster body only.",
    phases: [
      "FLIP",
      "BOOSTBACK_BURN",
      "PRE_ENTRY_STEER",
      "ENTRY_BURN",
      "POST_ENTRY_STEER",
      "LANDING_BURN",
      "TOUCHDOWN",
    ],
    defaultConstants: {
      // Mission type — selects the operational profile.
      //   'RTLS' = Return To Launch Site (boostback-to-landing-pad).
      //   'ASDS' = Autonomous Spaceport Drone Ship (downrange landing).
      // ASDS mode skips BOOSTBACK_BURN (downrange velocity is acceptable —
      // the droneship is positioned along the natural impact trajectory),
      // zeroes ENTRY_BURN_IMPACT_TARGET_M (aim at pad center), and switches
      // RCS from impact-error-driven steering to a retrograde AoA=180 hold.
      MISSION_TYPE: 'RTLS',
      // FLIP — exit window + safety timeout. (Constants for later phases get
      // added as each phase is defined.)
      FLIP_ROTATE_TOL_DEG: 0.5,   // done when |angle error| < this ...
      FLIP_OMEGA_TOL: 0.005,      // ... and |relative omega| < this (rad/s)
      FLIP_TIMEOUT_S: 120,
      FLIP_PUSHER_ANG_ACCEL_DEG_S2: -3,   // pusher angular accel during FLIP ACCEL (sign = flip direction, CW = negative)
      FLIP_PUSHER_MAX_OMEGA_DEG_S: 30,    // pusher stops by itself above this |omega| (hard cap)
      FLIP_BRAKE_HYST_DEG: 1.0,           // brake hysteresis band (deg)
      FLIP_AERO_PROJECT: 1,               // 1 = aero table projected in time in the stopping rollout, 0 = v2 frozen table
      // BOOSTBACK_BURN
      BOOSTBACK_ENGINES: "C,0,180",       // engines fired for the burn: "C" = centre, numbers = outer-ring angleDeg (0 / 180 = the two extreme left/right engines)
      BOOSTBACK_APPARENT_OFFSET_M: 0,      // aim at (target pad + this) ground distance, metres; + = east of the pad (short), - = west
      BOOSTBACK_SIDE_CUT_M: 20000,         // outer engines off when impact is within this ground distance of the apparent target (m)
      BOOSTBACK_TAPER_M: 150000,           // throttle (all burn engines) fades 100% -> floor over the last this-many metres of error
      // PRE_ENTRY_STEER — altitude-triggered alignment + entry-burn handoff.
      // Both are guesses — tune in sim.
      PRE_ENTRY_ALIGN_ALT_KM: 90,         // start RCS alignment at this altitude AGL on descent (user, Chat 5)
      ENTRY_BURN_ALT_KM: 60,               // transition to ENTRY_BURN at this altitude AGL
      // ENTRY_BURN
      ENTRY_BURN_ENGINES: "C,0,180",       // engines lit at FULL throttle: "C" = centre, numbers = outer-ring angleDeg
      ENTRY_BURN_GIMBAL_ENGINES: "C",      // engines that gimbal to cancel env torque (subset of above; expand if SATURATED)
      ENTRY_BURN_CUTOFF_VELOCITY_MS: 600,  // cutoff when Earth-relative speed falls to this value
      ENTRY_BURN_IMPACT_TARGET_M: -825,   // m: bias burn target west so post-cutoff drag/fin drift lands near pad
      // Experimental (default off): RTLS entry burn uses ASDS-style
      // retrograde AoA=180 hold instead of impact-error steering.
      // Hypothesis tested 2025-11: boostback bias gives a MONOTONE
      // dr-vs-bias curve (good — walk-search direction reliable),
      // BUT the curve is a staircase with ~7m cliffs at every
      // burn-cutoff tick boundary. Discrete quantization, not fixable
      // by fine actuators on top (PES tested, also staircase).
      // Smooth RTLS tuning requires guidance architecture change
      // (continuous burn-cutoff ramp). Parked. Diagnostic tooling
      // preserved in tests/entry-burn-test.html.
      ENTRY_BURN_RCS_ATTITUDE_HOLD: false,
      // Fine-tuning aim offset applied to PES and LB target pad. Shifted
      // position in metres (east positive). Tested as the "fine stage"
      // half of a coarse+fine tuning scheme — did NOT eliminate the
      // boostback cliff (PES/LB internal quantization still produces
      // discrete jumps). Coarse+fine idea parked; constant stays
      // harmless and dormant at 0. No production impact.
      PES_PAD_BIAS_M: 0,
      // POST_ENTRY_STEER
      LANDING_BURN_ALIGN_ALT_KM: 5,        // AGL km: PES stops steering, fin ramps 0, coast to aero equilibrium
      LANDING_BURN_ALT_KM: 2,              // AGL km: PES->LANDING_BURN phase transition (landing-burn ignition)
      LANDING_BURN_ENGINES: "C",
      // LB cascade-controller constants (Claude v6, tunable via preset
      // orbitalMissionGNCV1.rtls). Not in GUIDE_IMPORTANT_FIELDS.
      LANDING_BURN_V_TD: 0.4,
      LANDING_BURN_THR_LATE: 0.6,
      LANDING_BURN_H_FLOOR_M: 0.1,
      LANDING_BURN_H_OFFSET_M: 0.0,
      LANDING_HEIGHT_OFFSET_M: 0.0,
      LANDING_BURN_H_CUT_M: 0.0,
      LANDING_BURN_H_STALL_M: 0.5,
        // engines fired during LB spool (C = centre; add numbers for outer-ring)
      LANDING_BURN_LEGS_ALT_M: 200,   // AGL altitude to deploy legs during LB
      POST_ENTRY_GRIDFIN_RAMP_DEG_S: 3,    // grid-fin control target ramps 0 -> max at this rate (deg/s); slower = less oscillation (guess, tune in sim)
      // LB cascade-controller constants — synced from the same-named keys in
      // guideConfigDefaults.orbitalMissionGNCV1.rtls. Values match this file's _cfgN()
      // fallbacks in the LANDING_BURN case, so adding them here changes the
      // running config bag (visible to tester + GCM) without changing physics.
      LANDING_BURN_V_TD_MARGIN_M: 0.2,
      LANDING_BURN_V_TD_MAX: 1.5,
      LANDING_BURN_KN: 2.0,
      LANDING_BURN_REPLAN_S: 1.0,
      LANDING_BURN_PROF_DT: 0.05,
      LANDING_BURN_FIN_SHARE: 0.4,
      LANDING_BURN_FIN_RATE: 40,
      LANDING_BURN_FIN_CAP: 30,
      LANDING_BURN_KZ: 0.1,
      LANDING_BURN_KV: 0.5,
      LANDING_BURN_VLIM: 2.0,
      LANDING_BURN_VH: 0.03,
      LANDING_BURN_ABRK: 0.3,
      LANDING_BURN_KTH: 1.0,
      LANDING_BURN_KW: 1.6,
      LANDING_BURN_SLEW: 4.0,
      LANDING_BURN_CAP_MAX: 10.0,
      LANDING_BURN_CAP_BASE: 1.5,
      LANDING_BURN_CAP_H: 0.04,
      LANDING_BURN_MCAP: 0.8,
      LANDING_BURN_GFLOOR: 0.25,
      LANDING_BURN_NOAUTH: 0.12,
      LANDING_BURN_H_BLEND: 8.0,
    },
    importantFields: [],
    createInstance: function () {
      let _constants = null;
      let _bodyIdx = null;
      let _missionCtx = null;
      let _done = false;
      let _result = null;

      const PHASES = [
        "FLIP", "BOOSTBACK_BURN", "PRE_ENTRY_STEER", "ENTRY_BURN",
        "POST_ENTRY_STEER", "LANDING_BURN_ALIGN", "LANDING_BURN", "TOUCHDOWN_COMPLETE",
      ];
      const TIMEOUT_KEY = {
        FLIP: "FLIP_TIMEOUT_S",
        BOOSTBACK_BURN: "BOOSTBACK_TIMEOUT_S",
        PRE_ENTRY_STEER: "PRE_ENTRY_TIMEOUT_S",
        ENTRY_BURN: "ENTRY_BURN_TIMEOUT_S",
        POST_ENTRY_STEER: "POST_ENTRY_TIMEOUT_S",
        LANDING_BURN: "LANDING_TIMEOUT_S",
        TOUCHDOWN_COMPLETE: "TOUCHDOWN_TIMEOUT_S",
      };

      const _st = {
        init: false,
        ticks: 0,
        phase: "FLIP",
        phaseStart: 0,
        startSimTime: null,
        phaseLog: {},          // { [phase]: { startT, endT, reason } }
        lastAltKm: 0,
        // ---- FLIP scratch ----
        lastRcsTorque: 0,      // torque (N·m) of the RCS command sent LAST tick (= what is applied now)
        flipInit: false,
        flipDir: 0,            // committed rotation direction (+1 / -1), chosen on the first FLIP tick
        flipEu: 0,             // unwrapped angle error along the committed direction (target - theta)
        flipPrevRaw: 0,
        flipPrevTgt: null,
        flipPrevT: null,
        flipMode: null,        // ACCEL | BRAKE | TRIM
        flipErrDeg: null,
        flipOmegaDegS: null,
        flipTgtDeg: null,
        flipN: 0, flipK: 1, flipSxy: 0, flipSxx: 0,          // measured RCS effectiveness (least squares)
        flipTau: 0.0125, flipYHist: [], flipLagOk: true,      // actuator lag estimate
        flipPrevOmega: null, flipARcsMeas: null, flipAMeas: null,
        flipTau2: 0,                                          // RCS torque sent 2 ticks ago
        flipPushCmd1: false, flipPushCmd2: false, flipPushCap: 0,  // pusher command history (1-tick latency)
        flipDbgT: -1e9,
        flipAero: null, flipAeroT: 0, flipSpikeN: 0,
        flipAeroSl: null, flipAeroFutT: -1e9, flipQ0: null, flipQPend: [], flipQLogN: 0, flipQCmpN: 0,
        flipPeakOver: 0, flipMaxW: 0, flipBrakeSeen: false, flipBrakeT: null, flipPred: null, flipPredT: -1e9,
        // ---- LANDING_BURN scratch (log-only for now) ----
        lbInit: false, lbT0: null, lbDone: false, lbLastLog: 0,
        lbThrCmd: null, lbGimbalCmd: 0, lbFinCmd: 0,
        lbSpooled: false, lbSpoolT: null,
        lbAlignStartT: null, lbPlan: null, lbLegsDeployed: false, lbLimp: false, lbSatT0: null, lbContactFired: false, lbContactTime: 0, lbLastCutLog: 0, tcLogged: false,
        lbContactAltAGL: 0, lbMinAltAGL: 0, lbMaxAltSinceMin: 0, lbVyMax: 0,
       
        lbaInit: false, lbaAlignStartT: null, lbaFinCmd: null, lbaGimbalZeroDone: false,
        lbAlignDeltaMax: 0,
        // ---- BOOSTBACK scratch ----
        bbInit: false,
        bbStage: null,         // THREE | CENTER | SPOOL
        bbSpooled: false,      // burn-set engines reached >=99% max flow once (attitude control starts only then)
        bbSign: 0,             // +1/-1: direction of the horizontal velocity at burn start (attitude is held opposite to it, even after the velocity reverses)
        bbPrevTgt: null,
        bbPrevT: null,
        bbErrDeg: null,        // predicted impact - apparent target (Earth-fixed deg, + = east)
        bbImpactEfDeg: null,
        bbTargetEfDeg: null,
        bbThrFrac: null,
        // ---- PRE_ENTRY_STEER scratch ----
        preEntryInit: false,
        preEntrySub: null,             // COAST | ALIGN | HOLD
        preEntryAlignInit: false,
        preEntryEu: 0,                 // unwrapped angle error along committed direction
        preEntryPrevRaw: 0,
        preEntryErrDeg: null,
        preEntryOmegaDegS: null,
        preEntryTgtDeg: null,
        preEntryMode: null,            // ACCEL | BRAKE | TRIM (during ALIGN)
        preEntryPrevTgt: null,         // last-tick target theta (for wTgt/dTgt)
        preEntryPrevT: null,           // last-tick simTime
        preEntryTargetTheta: null,
        preEntryTargetTimeToAlign: null,
        preEntryTargetValidAt: -1e9,
        // ---- ENTRY_BURN scratch ----
        ebInit: false,
        ebSpooled: false,
        ebStage: null,
        ebSpeedMs: null,
        ebPrevTgt: null,
        ebPrevT: null,
        ebErrDeg: null,
        ebAlphaDeg: null,
        ebGimbalDeg: null,
        ebGimbalReqDeg: null,
        ebGimbalSat: false,
        ebThrFrac: null,
        ebTauEnv: null,
        ebTauAvail: null,
        // Add other per-phase scratch state here
      };

      function _send(cmd) {
        if (!cmd) return;
        if (cmd.targetBodyIdx === undefined) cmd.targetBodyIdx = _bodyIdx;
        Guidance.send(cmd);
      }

      function _wrapPi(x) {
        while (x > Math.PI) x -= 2 * Math.PI;
        while (x < -Math.PI) x += 2 * Math.PI;
        return x;
      }

      // Move to `next` (or finish the block if `next` is null).
      function _goto(next, simT, reason) {
        const cur = _st.phase;
        if (cur === "FLIP" || cur === "BOOSTBACK_BURN" || cur === "PRE_ENTRY_STEER" || cur === "POST_ENTRY_STEER") {
          _send(Guidance.cmdRcsDuty(null, _bodyIdx));
          _st.lastRcsTorque = 0;
        }
        if (cur === "LANDING_BURN_ALIGN") {
          _send(Guidance.cmdGridFinsControl(0));
          _send(Guidance.cmdSetGimbalRate(0));
          _send(Guidance.cmdRcsDuty(null, _bodyIdx));
          _st.lastRcsTorque = 0;
        }
        if (cur === "FLIP" && _missionCtx && _missionCtx.pusher) _missionCtx.pusher.set(0, 0);   // safety: pusher never outlives FLIP
        if (cur === "ENTRY_BURN") {
          _send(Guidance.cmdSetAllThrottle(0));
          _send(Guidance.cmdSetGimbalRate(0));
          _send(Guidance.cmdRcsDuty(null, _bodyIdx));
          _st.lastRcsTorque = 0;
        }
        if (_st.phaseLog[cur]) {
          _st.phaseLog[cur].endT = simT;
          _st.phaseLog[cur].reason = reason || "done";
        }
        if (!next) {
          _done = true;
          _result = {
            doneSimTime: simT,
            elapsed: simT - (_st.startSimTime || 0),
            phaseLog: JSON.parse(JSON.stringify(_st.phaseLog)),
          };
          console.log("[returnHomeV3] DONE at t=" + simT.toFixed(2));
          return;
        }
        _st.phase = next;
        _st.phaseStart = simT;
        _st.phaseLog[next] = { startT: simT, endT: null, reason: null };
        console.log("[returnHomeV3] " + cur + " → " + next + " at t=" + simT.toFixed(2) + " (" + (reason || "done") + ")");
      }

      // ---------------------------------------------------------------------
      // Phase helpers. The phases themselves are `case`s of the switch in _tick()
      // (same style as the other blocks): set `finished = true; break;` to leave a phase.
      // ---------------------------------------------------------------------
      // ---- FLIP helpers ---------------------------------------------------
      // Body angle that puts the NOSE exactly opposite to the local-horizontal
      // (tangential) component of the inertial velocity. Nose = (-sinθ, cosθ).
      function _flipTargetTheta(rx, ry, vx, vy) {
        const r = Math.hypot(rx, ry);
        if (!(r > 1)) return null;
        const hx = rx / r, hy = ry / r;               // local vertical
        const vr = vx * hx + vy * hy;
        const tx = vx - vr * hx, ty = vy - vr * hy;   // tangential velocity
        const tm = Math.hypot(tx, ty);
        if (!(tm > 1e-3)) return null;
        return Math.atan2(tx / tm, -ty / tm);         // nose = -t̂
      }

      // Max RCS torque available each way (N·m, both >= 0). Asking
      // targetTorqueRcs for an absurd torque fires every helping nozzle at
      // duty 1, so the result is both the max torque and the full-duty table.
      function _rcsMaxTorques(snapshot) {
        const BIG = 1e12;
        const sum = (r) => (r && r.fires ? r.fires.reduce((a, f) => a + f.torque, 0) : 0);
        const rp = GuideRCS.targetTorqueRcs(snapshot, +BIG, _bodyIdx);
        const rn = GuideRCS.targetTorqueRcs(snapshot, -BIG, _bodyIdx);
        return { pos: Math.max(0, sum(rp)), neg: Math.max(0, -sum(rn)), rp: rp, rn: rn };
      }

      function _rcsOff() {
        _send(Guidance.cmdRcsDuty(null, _bodyIdx));
        _st.lastRcsTorque = 0;
      }

      // Min time to cover distance D from rest to rest: accelerate at a, brake at b.
      function _flipRestToRest(D, a, b) {
        const v = Math.sqrt(2 * D / (1 / a + 1 / b));
        return v / a + v / b;
      }

      // Min time (full torque, bang-bang) to bring signed error e to 0 at rest,
      // starting with relative omega w. aPos / aNeg = angular accel available
      // with +/- torque (rad/s²).
      function _flipTime(e, w, aPos, aNeg) {
        const sgn = e >= 0 ? 1 : -1;
        const a = sgn > 0 ? aPos : aNeg;     // accelerates toward the target
        const b = sgn > 0 ? aNeg : aPos;     // brakes
        const D = Math.abs(e);
        const wt = w * sgn;                  // omega component toward the target
        if (wt >= 0) {
          const stop = wt * wt / (2 * b);
          if (stop <= D) {                   // can accelerate a bit more, then brake
            const vp = Math.sqrt((D + wt * wt / (2 * a)) / (1 / (2 * a) + 1 / (2 * b)));
            return (vp - wt) / a + vp / b;
          }
          return wt / b + _flipRestToRest(stop - D, b, a);   // unavoidable overshoot, come back
        }
        const dAway = wt * wt / (2 * a);     // first cancel the spin that carries us away
        return Math.abs(wt) / a + _flipRestToRest(D + dAway, a, b);
      }

      // FLIP — fastest rotation (RCS only), nose → opposite the local-horizontal
      // velocity. Pure bang-bang:
      //   * FIRST TICK: look at the state (angle error + omega + torque available
      //     each way) and pick the way round that is fastest — the direction the
      //     booster is already spinning wins unless the other way is genuinely
      //     quicker. That direction is then committed (error is tracked unwrapped
      //     along it, so it never flips to the long/short route mid-flip).
      //   * every tick: target + error + omega are live; the state is predicted ONE
      //     tick ahead using the RCS torque currently applied (the command computed
      //     now only takes effect next tick).
      //   * full torque toward the target; as soon as the stopping angle
      //     (w²/2a_brake) reaches the remaining error → full torque the other way.
      //   * only the last braking tick is trimmed (just enough to zero omega).

      // ---- later phases: TODO ----
      // ---- BOOSTBACK helpers ----------------------------------------------
      const BB_PRED_DT = 1.0;       // s, leapfrog step of the ballistic impact predictor
      const BB_PRED_MAX_S = 2500;   // s, prediction horizon
      const BB_ATT_KP = 0.5;        // attitude hold (same law + gains as the suicide block)
      const BB_ATT_KD = 1.2;  // ζ≈0.85 at I=22e6; gimbal peak ~3.6°, no saturation
      const BB_FUEL_EMPTY_KG = 1;

      // "C,0,180" -> ["C", 0, 180]. "C" = centre engine, numbers = outer-ring engine angleDeg.
      // Leg tip extension below hull base for the guidance worker.
// Reads pre-computed geometry from Derivation.getStackData().memberDerived
// (functions do not survive structured-clone into the guidance worker).
function _legDumpSlam(body, reason) {
  if (!body._legDumpSlam) body._legDumpSlam = {};
  if (body._legDumpSlam[reason]) return;
  body._legDumpSlam[reason] = true;
  const bm = (body.members && body.members[0]) ? body.members[0] : null;
  const sd = Derivation.getStackData();
  const hasMD = !!(sd && sd.memberDerived);
  const hasLegs = !!(hasMD && bm && sd.memberDerived[bm.id] && sd.memberDerived[bm.id].legs);
  console.log("[LEG-SLAM-BAIL] " + reason + " | body.id=" + body.id +
    " bm.id=" + (bm ? bm.id : "n/a") +
    " bm.height=" + (bm ? bm.height : "n/a") +
    " bm.width=" + (bm ? bm.width : "n/a") +
    " hasStackData=" + !!sd +
    " hasMemberDerived=" + hasMD +
    " hasLegs=" + hasLegs +
    " progress=" + (body.legs ? body.legs.progress : "n/a"));
}
function _slamLegTipExtension(body) {
  if (!body) return 0;
  if (!body.legs) { _legDumpSlam(body, "no legs"); return 0; }
  const progress = Number.isFinite(body.legs.progress) ? body.legs.progress : 0;
  if (progress < 0.02) return 0;
  const bm = (body.members && body.members[0]) ? body.members[0] : null;
  if (!bm || !bm.id) { _legDumpSlam(body, "no bm.id"); return 0; }
  if (bm.hasRecovery === false) { _legDumpSlam(body, "hasRecovery=false"); return 0; }
  let H = 0;
  if (Number.isFinite(bm.height)) H = bm.height;
  else if (Number.isFinite(bm.tankHeight)) H = bm.tankHeight;
  else if (Number.isFinite(body.height)) H = body.height;
  else H = 41;
  const W = Number.isFinite(bm.width) ? bm.width : (Number.isFinite(body.width) ? body.width : 3.9);
  if (!(H > 0) || !(W > 0)) { _legDumpSlam(body, "H=" + H + " W=" + W); return 0; }
  const sd = Derivation.getStackData();
  const md = (sd && sd.memberDerived && sd.memberDerived[bm.id]) ? sd.memberDerived[bm.id] : null;
  const ld = (md && md.legs) ? md.legs : null;
  let _hingeY, _legLen, _maxSweep, _src;
  // v7: physics (_legTipExtension) bm.height se nikalta hai. memberDerived.legs
  // tankHeight se bante hain (~0.5m kam) -> SLAM 0.5m pehle "touchdown" maan leta tha
  // aur ~2.5 m/s pe contact hota tha. Isliye bm.height available ho to physics wali geometry.
  const _usePhys = Number.isFinite(bm.height) && bm.height > 0;
  if (!_usePhys && ld && Number.isFinite(ld.hingeY) && Number.isFinite(ld.legLength) && Number.isFinite(ld.maxSweepRad)) {
    _hingeY = ld.hingeY; _legLen = ld.legLength; _maxSweep = ld.maxSweepRad; _src = "memberDerived";
  } else {
    _hingeY = -H * 0.008; _legLen = H * 0.27; _maxSweep = 125 * Math.PI / 180;
    _src = _usePhys ? "physicsMatch" : "hardcoded";
    if (!_usePhys) _legDumpSlam(body, "no memberDerived.legs -> hardcoded");
  }
  const depthX = 1.0;
  const j1x = W * 0.49 * depthX;
  const j2x = W * 0.05 * depthX;
  const jY = _hingeY;
  const pivotX = Math.sin(Math.PI / 4) * (j1x + j2x);
  const pivotY = jY;
  const sweep = progress * _maxSweep;
  const tipX = pivotX + _legLen * Math.sin(sweep);
  const tipY = pivotY - _legLen * Math.cos(sweep);
  const d1 = Math.hypot(tipX - j1x, tipY - jY) || 1;
  const d2 = Math.hypot(tipX - j2x, tipY - jY) || 1;
  const u1y = (jY - tipY) / d1;
  const u2y = (jY - tipY) / d2;
  const roundR = Math.min(_legLen * 0.90, d1 * 0.85, d2 * 0.85);
  const p1y = tipY + u1y * roundR;
  const p2y = tipY + u2y * roundR;
  const tipApexY = 0.25 * p1y + 0.5 * tipY + 0.25 * p2y;
  if (!body._legSlamOkLogged) {
    body._legSlamOkLogged = true;
    if (DEBUG_RTLS) console.log("[LEG-SLAM-OK] p=" + progress.toFixed(2) + " H=" + H.toFixed(1) + " W=" + W.toFixed(2) +
      " hingeY=" + _hingeY.toFixed(3) + " legLen=" + _legLen.toFixed(2) +
      " tipApex=" + tipApexY.toFixed(2) + " src=" + _src);
  }
  return Math.max(0, tipApexY);
}

function _bbTokens(cfg) {
        const raw = String(cfg.BOOSTBACK_ENGINES == null ? "C,0,180" : cfg.BOOSTBACK_ENGINES);
        const toks = [];
        raw.split(",").forEach(function (s) {
          const t = s.trim();
          if (!t) return;
          if (t.toUpperCase() === "C") toks.push("C");
          else if (Number.isFinite(Number(t))) toks.push(Number(t));
        });
        return toks;
      }
      function _bbInSet(e, toks) {
        for (let i = 0; i < toks.length; i++) {
          const t = toks[i];
          if (t === "C") { if (e.isCenter) return true; }
          else if (!e.isCenter && Number.isFinite(e.angleDeg) &&
                   Math.abs(_wrapPi((e.angleDeg - t) * Math.PI / 180)) < 1e-6) return true;
        }
        return false;
      }
      // Throttle command (kg/s per engine; Infinity = that engine's max) for a set of engines.
      function _bbThrottle(set, value) {
        const angles = [];
        let center = false;
        set.forEach(function (e) { if (e.isCenter) center = true; else angles.push(e.angleDeg); });
        if (center) _send(Guidance.cmdSetCenterThrottle(value));
        if (angles.length) _send(Guidance.cmdSetGroupThrottle(angles, value));
      }
      // ENTRY_BURN tokenizer — same semantics as _bbTokens but generic string,
      // so the config string can be edited without touching the block.
      function _ebTokens(raw, fallback) {
        const toks = [];
        String(raw == null ? fallback : raw).split(",").forEach(function (s) {
          const t = s.trim();
          if (!t) return;
          if (t.toUpperCase() === "C") toks.push("C");
          else if (Number.isFinite(Number(t))) toks.push(Number(t));
        });
        return toks;
      }
      const EB_ATT_KP = 0.5;
      const EB_ATT_KD = 4.0;
      const EB_VDOT_TAU_S = 0.5;
      const EB_ERATE_TAU_S = 0.25;
      const EB_WARMUP_S = 0.5;
      const EB_TOL_M = 100;
      const EB_TGO_MIN_S = 0.5;
      const EB_W_TOL = 0.002;
// ---- POST_ENTRY_STEER closed-loop helpers (v4, all internal) ----
      const PES_TAU_E_S = 40;
      const PES_KP = 0.05;
      const PES_KD = 0.6;
      const PES_ALPHA_MAX_DEG = 12;
      const PES_DTH_MAX_DEG = 6;
      const PES_J_MIN = 2;
      const PES_JH_MIN = 1e3;
      const PES_CTRL_CAP_DEG = 30;
      const PES_FIN_STEP_DEG = 5;
      const PES_FIN_RATE_DEGS = 40;
      // v2.3 PES fin-only: user observed ~450 kg RCS use over 74s PES
      // (44km->5km descend) with minimal steering contribution. Fins
      // handle all attitude; bias will shift (accepted). Verify in next
      // scan: tauRcs should read 0 in [PES-LEDGER] log lines.
      const PES_RCS_DEADBAND_NM = 1e12;   // effectively infinite: RCS never fires
      const PES_RCS_MARGIN = 0;   // v2.3 fin-only: feasibility based on fins alone
      const PES_VALIDATE_S = 6;

      function _pesAeroAccel(ds, M) {
        let fxb = 0;
        (ds.memberBreakdown || []).forEach(function (m) {
          fxb += (m.Fnormal_linear || 0) + (m.Fnormal_crossflow || 0);
        });
        // Physics now applies Fnormal to linear accel (derivatives() fnIx/fnIy).
        // Guidance must match: dragVec + grid fin force + hull Fnormal (inertial).
        const cT = Math.cos(ds.theta), sT = Math.sin(ds.theta);
        const fx = ds.dragVecX + (ds.gridFinFx || 0) + fxb * cT;
        const fy = ds.dragVecY + (ds.gridFinFy || 0) + fxb * sT;
        return { ax: fx / M, ay: fy / M, fxb: fxb };
      }

      function _pesRcsAch(res) {
        if (!res) return 0;
        if (Number.isFinite(res.torqueAchieved)) return res.torqueAchieved;
        return res.fires ? res.fires.reduce(function (a, f) { return a + f.torque * (Number.isFinite(f.duty) ? f.duty : 1); }, 0) : 0;
      }
      // Lateral-only RCS: balanced lateral pairs (TR+BL for +τ, TL+BR for -τ). No up/dn.
      function _pesRcsLateralOnly(snapshot, idx, targetTorque) {
        if (!snapshot || !snapshot.bodies) return null;
        const body = snapshot.bodies[idx];
        if (!body || !Array.isArray(body.pods)) return null;
        if (!Number.isFinite(targetTorque)) return null;
        const d = Derivation.derive(snapshot, idx);
        if (!d || !d.massProps) return null;
        const bySide = { L: [], R: [] };
        body.pods.forEach(function(p){ if (p.side === 'L' || p.side === 'R') bySide[p.side].push(p); });
        bySide.L.sort(function(a,b){ return (b.offsetFromStackBase||0)-(a.offsetFromStackBase||0); });
        bySide.R.sort(function(a,b){ return (b.offsetFromStackBase||0)-(a.offsetFromStackBase||0); });
        if (!bySide.L.length || !bySide.R.length) return null;
        const topL = bySide.L[0], botL = bySide.L[bySide.L.length-1];
        const topR = bySide.R[0], botR = bySide.R[bySide.R.length-1];
        const refM = body.members[topL.memberIdx];
        if (!refM || !refM.rcsThruster) return null;
        const refT = Derivation.getTypeById(refM.rcsThruster.thrusterTypeId);
        if (!refT) return null;
        const ve = Derivation.typeParam(refT, 've');
        const mdot = refM.rcsThruster.massFlowRate;
        if (!Number.isFinite(ve) || !Number.isFinite(mdot)) return null;
        const F = mdot * ve;
        if (!(F > 0)) return null;
        const yTop = topL.offsetFromStackBase || 0;
        const yBot = botL.offsetFromStackBase || 0;
        const tauL_max = Math.max(0, (yTop - yBot) * F);
        const absTau = Math.abs(targetTorque);
        const sign = targetTorque >= 0 ? 1 : -1;
        const duty = tauL_max > 0 ? Math.min(1, absTau / tauL_max) : 0;
        const duties = {};
        if (sign > 0 && duty > 1e-9) {
          duties[topR.podId] = { up: 0, dn: 0, lat: duty };
          duties[botL.podId] = { up: 0, dn: 0, lat: duty };
        } else if (sign < 0 && duty > 1e-9) {
          duties[topL.podId] = { up: 0, dn: 0, lat: duty };
          duties[botR.podId] = { up: 0, dn: 0, lat: duty };
        }
        return {
          fires: [],
          duties: duties,
          torqueAchieved: sign * duty * tauL_max,
          saturated: absTau > tauL_max,
          tauL_max: tauL_max,
          F: F,
        };
      }

      function _pesRcsMax(snapshot, idx) {
        const BIG = 1e12;
        const rp = _pesRcsLateralOnly(snapshot, idx, +BIG);
        const rn = _pesRcsLateralOnly(snapshot, idx, -BIG);
        return { pos: Math.max(0, _pesRcsAch(rp)), neg: Math.max(0, -_pesRcsAch(rn)) };
      }

      // Balanced (no-net-force) max torque via GuideRCS: uses verticals + laterals when needed.
      // Same zero-net-force guarantee as targetTorqueRcsNoNetForce; more headroom than lateral-only.
      function _pesRcsMaxNoNet(snapshot, idx) {
        const BIG = 1e12;
        const rp = GuideRCS.targetTorqueRcsNoNetForce(snapshot, +BIG, idx);
        const rn = GuideRCS.targetTorqueRcsNoNetForce(snapshot, -BIG, idx);
        return { pos: Math.max(0, _pesRcsAch(rp)), neg: Math.max(0, -_pesRcsAch(rn)) };
      }


      function _pesAeroAccel(ds, M) {
        let fxb = 0;
        (ds.memberBreakdown || []).forEach(function (m) {
          fxb += (m.Fnormal_linear || 0) + (m.Fnormal_crossflow || 0);
        });
        // Physics now applies Fnormal to linear accel (derivatives() fnIx/fnIy).
        // Guidance must match: dragVec + grid fin force + hull Fnormal (inertial).
        const cT = Math.cos(ds.theta), sT = Math.sin(ds.theta);
        const fx = ds.dragVecX + (ds.gridFinFx || 0) + fxb * cT;
        const fy = ds.dragVecY + (ds.gridFinFy || 0) + fxb * sT;
        return { ax: fx / M, ay: fy / M, fxb: fxb };
      }
      // dv (m/s) still delivered while the given engines spool down from their CURRENT flow
      // (linear ramp to zero over shutdownDurationS, scaled by flow/maxFlow — same model as ascent MECO).
      function _bbSpoolDv(engs, M) {
        let imp = 0;
        engs.forEach(function (e) {
          const mf = e.massFlowRate || 0, mM = e.maxMassFlowRate || 0;
          if (!(mf > 0 && mM > 0)) return;
          const sd = (Number.isFinite(e.shutdownDurationS) && e.shutdownDurationS > 0) ? e.shutdownDurationS : 1.2;
          imp += mf * (e.Ve || 0) * (mf * sd / mM) / 2;
        });
        return imp / Math.max(1, M);
      }
      // Ballistic (vacuum, point-mass) impact predictor — leapfrog, same scheme as the suicide
      // block, plus linear interpolation of the surface crossing. Returns Earth-fixed angle.
      function _bbImpact(rx, ry, vx, vy, simTimeNow, GM, R, omegaE) {
        const dtp = BB_PRED_DT;
        let px = rx, py = ry, pvx = vx, pvy = vy, t = 0;
        let r = Math.hypot(px, py);
        if (r <= R) return null;
        while (t < BB_PRED_MAX_S) {
          const r3 = r * r * r;
          const vxh = pvx + 0.5 * (-GM * px / r3) * dtp;
          const vyh = pvy + 0.5 * (-GM * py / r3) * dtp;
          const nx = px + vxh * dtp, ny = py + vyh * dtp;
          const nr = Math.hypot(nx, ny);
          if (nr <= R) {
            const f = (r - R) / Math.max(1e-9, r - nr);
            const ix = px + (nx - px) * f, iy = py + (ny - py) * f;
            const ti = t + f * dtp;
            return { phiEf: Math.atan2(ix, iy) - omegaE * (simTimeNow + ti), tImpact: ti };
          }
          const nr3 = nr * nr * nr;
          pvx = vxh + 0.5 * (-GM * nx / nr3) * dtp;
          pvy = vyh + 0.5 * (-GM * ny / nr3) * dtp;
          px = nx; py = ny; r = nr; t += dtp;
        }
        return null;
      }

      // BOOSTBACK_BURN — retro burn that moves the ballistic impact point to the APPARENT target
      // (= target pad + BOOSTBACK_APPARENT_OFFSET_M, Earth-fixed).
      //   THREE  : engines in BOOSTBACK_ENGINES (default centre + the two extreme outer engines,
      //            0 deg and 180 deg), throttle 100 % until error < BOOSTBACK_TAPER_M, then fading
      //            linearly to the throttle floor as error -> 0.
      //   CENTER : when impact error <= BOOSTBACK_SIDE_CUT_M the outer engines are shut off and
      //            the centre engine finishes the job on the same fade curve.
      //   SPOOL  : cutoff (spool-down dv included in the prediction); attitude hold continues until
      //            thrust is gone, then the phase ends.
      // Impact error = predicted Earth-fixed impact angle - apparent target angle (+ = east of it,
      // i.e. still short; the burn drives it down to 0). Attitude: nose opposite the local-horizontal
      // velocity (same target as FLIP), held with the CENTRE engine gimbal only (predictive law copied from circularize).

      function _tick(snapshot) {
        _st.ticks++;
        const body = snapshot.bodies[_bodyIdx];
        if (!body) return;
        const simT = snapshot.simTime;
        const cfg = _constants;

        if (!_st.init) {
          _st.init = true;
          _st.startSimTime = simT;
          _st.phaseStart = simT;
          _st.phaseLog[_st.phase] = { startT: simT, endT: null, reason: null };
        }

        const d = Derivation.derive(snapshot, _bodyIdx);
        if (!d || !d.massProps) return;
        _st.lastAltKm = d.altitudeAGL / 1000;

        let finished = false;
        switch (_st.phase) {
          // ==========================================================
          case "FLIP": {
            const idx = _bodyIdx;
            if (!snapshot.bodies[idx]) break;
            const env = Derivation.getEnv();
            const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
            const I = d.massProps.I;
            if (!(I > 0)) break;
            const R2D = 180 / Math.PI;
            // Pusher handle from the mission glue: { alphaRad, capRad, isOn(), set(alphaRad, capRad) }.
            // v3: FLIP OWNS the pusher. SEPARATED_AXIAL no longer fires it; FLIP starts it on its first tick
            // (booster is ~spin-free then), runs it together with full RCS during ACCEL, cancels it at the brake point.
            const pusher = (_missionCtx && _missionCtx.pusher) || null;
            const pAlpha = Number.isFinite(cfg.FLIP_PUSHER_ANG_ACCEL_DEG_S2) ? cfg.FLIP_PUSHER_ANG_ACCEL_DEG_S2 / R2D
                         : (pusher && Number.isFinite(pusher.alphaRad) ? pusher.alphaRad : 0);
            const pCap = Number.isFinite(cfg.FLIP_PUSHER_MAX_OMEGA_DEG_S) ? cfg.FLIP_PUSHER_MAX_OMEGA_DEG_S / R2D
                         : (pusher && Number.isFinite(pusher.capRad) ? pusher.capRad : 30 / R2D);
            const hystRad = (Number.isFinite(cfg.FLIP_BRAKE_HYST_DEG) ? cfg.FLIP_BRAKE_HYST_DEG : 1.0) / R2D;
            const projectAero = !(cfg.FLIP_AERO_PROJECT === 0 || cfg.FLIP_AERO_PROJECT === false);

            const tgtNow = _flipTargetTheta(d.rx, d.ry, d.vx, d.vy);
            if (tgtNow === null) { _rcsOff(); break; }
            const mx = _rcsMaxTorques(snapshot);
            if (!(mx.pos > 0) || !(mx.neg > 0)) { _rcsOff(); break; }
            const nomMax = Math.max(mx.pos, mx.neg) / I;

            let wTgt = 0;
            if (_st.flipPrevTgt !== null && _st.flipPrevT !== null && simT > _st.flipPrevT) {
              wTgt = _wrapPi(tgtNow - _st.flipPrevTgt) / (simT - _st.flipPrevT);
              if (Math.abs(wTgt) > 0.05) wTgt = 0;
            }
            _st.flipPrevTgt = tgtNow;
            _st.flipPrevT = simT;
            const wRelNow = d.omega - wTgt;
            const rawErr = tgtNow - d.theta;

            const NA = 72, NF = 36;
            const FUT_TAU = [8, 16, 24];
            const _buildTab = function (n, st) {
              const tab = new Array(n);
              let q = 0;
              for (let i = 0; i < n; i++) {
                const rel = -Math.PI + 2 * Math.PI * i / n;
                const ov = { theta: tgtNow + rel };
                if (st) { ov.rx = st.rx; ov.ry = st.ry; ov.vx = st.vx; ov.vy = st.vy; }
                const dk = Derivation.deriveForState(snapshot, idx, ov);
                tab[i] = dk && Number.isFinite(dk.alphaAng) ? dk.alphaAng : 0;
                if (i === 0 && dk && Number.isFinite(dk.Q)) q = dk.Q;
              }
              return { tab: tab, Q: q };
            };
            if (_st.flipAeroSl === null || simT - _st.flipAeroT >= 0.5) {
              const cur = _buildTab(NA, null);
              if (_st.flipQ0 === null) _st.flipQ0 = cur.Q;
              let futs = (_st.flipAeroSl || []).filter(function (s) { return s.fut && s.T > simT + 1.5; });
              if (projectAero && (futs.length === 0 || simT - _st.flipAeroFutT >= 2.0)) {
                futs = [];
                let px = d.rx, py = d.ry, pvx = d.vx, pvy = d.vy, tt = 0;
                const GM = env.GM_EARTH;
                const qTxt = [];
                for (let fi = 0; fi < FUT_TAU.length; fi++) {
                  while (tt < FUT_TAU[fi] - 1e-9) {
                    const h2 = Math.min(0.5, FUT_TAU[fi] - tt);
                    const r2 = Math.hypot(px, py), g2 = GM / (r2 * r2 * r2);
                    const ax0 = -g2 * px, ay0 = -g2 * py;
                    px += pvx * h2 + 0.5 * ax0 * h2 * h2; py += pvy * h2 + 0.5 * ay0 * h2 * h2;
                    const r3 = Math.hypot(px, py), g3 = GM / (r3 * r3 * r3);
                    pvx += 0.5 * (ax0 - g3 * px) * h2; pvy += 0.5 * (ay0 - g3 * py) * h2;
                    tt += h2;
                  }
                  const fb = _buildTab(NF, { rx: px, ry: py, vx: pvx, vy: pvy });
                  futs.push({ T: simT + FUT_TAU[fi], tab: fb.tab, fut: true, Q: fb.Q });
                  _st.flipQPend.push({ T: simT + FUT_TAU[fi], Q: fb.Q });
                  qTxt.push("+" + FUT_TAU[fi] + "s:" + fb.Q.toFixed(0));
                }
                _st.flipAeroFutT = simT;
                if (_st.flipQLogN < 12) {
                  _st.flipQLogN++;
                  if (DEBUG_RTLS) console.log("[FLIP-AERO] t=" + (simT - _st.phaseStart).toFixed(1) + " Q_now=" + cur.Q.toFixed(0) +
                    " Q_pred " + qTxt.join(" ") + " (Pa)");
                }
              }
              _st.flipAeroSl = [{ T: simT, tab: cur.tab, fut: false, Q: cur.Q }].concat(futs);
              _st.flipAeroT = simT;
            }
            if (_st.flipQPend.length) {
              const dueQ = _st.flipQPend.filter(function (q) { return simT >= q.T; });
              if (dueQ.length) {
                _st.flipQPend = _st.flipQPend.filter(function (q) { return simT < q.T; });
                dueQ.forEach(function (q) {
                  if (simT - q.T < 0.3 && _st.flipQCmpN < 30 && Number.isFinite(d.Q)) {
                    _st.flipQCmpN++;
                    if (DEBUG_RTLS) console.log("[FLIP-AERO-CHK] t=" + (simT - _st.phaseStart).toFixed(1) + " Q_pred=" + q.Q.toFixed(0) +
                      " Q_act=" + d.Q.toFixed(0) + " ratio=" + (q.Q > 0 ? (d.Q / q.Q).toFixed(2) : "n/a"));
                  }
                });
              }
            }
            const tabAt = function (tab, rel) {
              const n = tab.length;
              let r = rel % (2 * Math.PI); if (r >= Math.PI) r -= 2 * Math.PI; if (r < -Math.PI) r += 2 * Math.PI;
              const f = (r + Math.PI) / (2 * Math.PI) * n;
              const i0 = Math.floor(f) % n, i1 = (i0 + 1) % n, u = f - Math.floor(f);
              return tab[i0] * (1 - u) + tab[i1] * u;
            };
            const aeroAt = function (rel, tau) {
              const S = _st.flipAeroSl;
              if (!(tau > 0) || S.length < 2) return tabAt(S[0].tab, rel);
              const Tq = simT + tau;
              if (Tq <= S[0].T) return tabAt(S[0].tab, rel);
              let i = 1;
              while (i < S.length && S[i].T < Tq) i++;
              if (i >= S.length) return tabAt(S[S.length - 1].tab, rel);
              const u = (Tq - S[i - 1].T) / (S[i].T - S[i - 1].T);
              return tabAt(S[i - 1].tab, rel) * (1 - u) + tabAt(S[i].tab, rel) * u;
            };

            _st.flipN++;
            if (_st.flipPrevOmega !== null) {
              const aMeas = (d.omega - _st.flipPrevOmega) / dt;
              const pushThen = (pusher && _st.flipPushCmd2 && Math.abs(_st.flipPrevOmega) < _st.flipPushCap) ? pAlpha : 0;
              const aRcs = aMeas - d.alphaAng - pushThen;
              _st.flipAMeas = aMeas;
              const x = _st.flipTau2 / I;
              const outlier = Math.abs(aRcs - _st.flipK * x) > nomMax;
              if (!outlier) _st.flipARcsMeas = aRcs;
              else if (_st.flipSpikeN < 12) {
                _st.flipSpikeN++;
                if (DEBUG_RTLS) console.log("[FLIP-SPIKE] t=" + (simT - _st.phaseStart).toFixed(2) + " aMeas=" + (aMeas * R2D).toFixed(1) +
                  " expected=" + (((d.alphaAng + _st.flipK * x + pushThen)) * R2D).toFixed(1) + " w=" + (d.omega * R2D).toFixed(2) +
                  " mode=" + _st.flipMode);
              }
              if (!outlier && _st.flipN >= 32 && x !== 0) {
                _st.flipSxy += x * aRcs;
                _st.flipSxx += x * x;
                if (_st.flipSxx > 1e-18) _st.flipK = Math.min(1.2, Math.max(0.3, _st.flipSxy / _st.flipSxx));
              }
              const nLag = Math.round(3.0 / dt);
              if (_st.flipN <= nLag) {
                if (_st.flipMode !== null && _st.flipMode !== "ACCEL") _st.flipLagOk = false;
                _st.flipYHist.push(Math.abs(aRcs));
                if (_st.flipN === nLag && _st.flipLagOk) {
                  const tailN = Math.max(1, Math.round(0.5 / dt));
                  const tail = _st.flipYHist.slice(-tailN);
                  const ys = tail.reduce(function (a, b) { return a + b; }, 0) / tail.length;
                  const i63 = _st.flipYHist.findIndex(function (v) { return v >= 0.632 * ys; });
                  if (ys > 0 && i63 >= 0) _st.flipTau = Math.max(dt, i63 * dt);
                }
              }
            }
            _st.flipPrevOmega = d.omega;

            let pushCmdNew = _st.flipPushCmd1;

            if (!_st.flipInit) {
              _st.flipInit = true;
              _st.flipTau = dt;
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              const e0 = _wrapPi(rawErr);
              const ePos = e0 >= 0 ? e0 : e0 + 2 * Math.PI;
              const eNeg = ePos - 2 * Math.PI;
              const tPos = _flipTime(ePos, wRelNow, mx.pos / I, mx.neg / I);
              const tNeg = _flipTime(eNeg, wRelNow, mx.pos / I, mx.neg / I);
              _st.flipEu = eNeg;
              _st.flipDir = -1;
              if (pusher && pAlpha * _st.flipDir > 0 && pCap > 0) {
                _st.flipPushCap = pCap;
                pusher.set(pAlpha, pCap);
                pushCmdNew = true;
              }
              const aPush = (pushCmdNew ? Math.abs(pAlpha) : 0);
              const tPush = _flipTime(eNeg, wRelNow, mx.pos / I + (eNeg < 0 ? 0 : aPush), mx.neg / I + (eNeg < 0 ? aPush : 0));
              const tabTxt = [];
              for (let a = -180; a < 180; a += 45) tabTxt.push(a + ":" + (aeroAt(a / R2D, 0) * R2D).toFixed(2));
              console.log("[returnHomeV3] FLIP dir=" + (_st.flipDir > 0 ? "+" : "-") +
                " err=" + (_st.flipEu * R2D).toFixed(1) + "deg omega=" + (wRelNow * R2D).toFixed(2) +
                "deg/s  t(+)=" + tPos.toFixed(1) + "s t(-)=" + tNeg.toFixed(1) + "s t(-,+pusher)=" + tPush.toFixed(1) + "s (no-aero est)" +
                " rcsAccel+=" + (mx.pos / I * R2D).toFixed(2) + " rcsAccel-=" + (mx.neg / I * R2D).toFixed(2) + "deg/s2" +
                " pusher=" + (pushCmdNew ? ("start alpha=" + (pAlpha * R2D).toFixed(2) + "deg/s2 cap=" + (pCap * R2D).toFixed(1) + "deg/s") : "off") +
                " aeroProject=" + (projectAero ? 1 : 0) + " hyst=" + (hystRad * R2D).toFixed(2) + "deg" +
                " aero[rel:deg/s2]=" + tabTxt.join(" "));
            } else {
              _st.flipEu += _wrapPi(rawErr - _st.flipPrevRaw);
            }
            _st.flipPrevRaw = rawErr;

            _st.flipTgtDeg = tgtNow * R2D;
            _st.flipErrDeg = _st.flipEu * R2D;
            _st.flipOmegaDegS = wRelNow * R2D;

            const overNowDeg = -_st.flipEu * _st.flipDir * R2D;
            if (overNowDeg > _st.flipPeakOver) _st.flipPeakOver = overNowDeg;
            if (Math.abs(wRelNow) * R2D > _st.flipMaxW) _st.flipMaxW = Math.abs(wRelNow) * R2D;

            if (Math.abs(_st.flipEu) < cfg.FLIP_ROTATE_TOL_DEG / R2D &&
                Math.abs(wRelNow) < cfg.FLIP_OMEGA_TOL) {
              _rcsOff();
              if (pusher && (_st.flipPushCmd1 || pushCmdNew)) pusher.set(0, 0);
              _st.flipPushCmd1 = false; _st.flipPushCmd2 = false;
              if (DEBUG_RTLS) console.log("[FLIP-DONE] t=" + (simT - _st.phaseStart).toFixed(1) + "s peakOvershoot=" + _st.flipPeakOver.toFixed(2) +
                "deg maxW=" + _st.flipMaxW.toFixed(1) + "deg/s k=" + _st.flipK.toFixed(2) +
                " brakeStart t=" + (_st.flipBrakeT === null ? "n/a" : _st.flipBrakeT.toFixed(1)));
              finished = true; break;
            }

            const k = _st.flipK;
            const pushOn1 = !!(pusher && _st.flipPushCmd1 && Math.abs(d.omega) < _st.flipPushCap);
            const M = d.massProps.M;
            let aIx = d.gVecX, aIy = d.gVecY;
            if (M > 0) {
              const cosT = Math.cos(d.theta), sinT = Math.sin(d.theta);
              const thrIx = d.thrustBodyX * cosT - d.thrustBodyY * sinT;
              const thrIy = d.thrustBodyX * sinT + d.thrustBodyY * cosT;
              aIx += (thrIx + d.dragVecX) / M;
              aIy += (thrIy + d.dragVecY) / M;
            }
            const aTot = d.alphaAng + k * _st.lastRcsTorque / I + (pushOn1 ? pAlpha : 0);
            const dTheta = d.omega * dt + 0.5 * aTot * dt * dt;
            const wP = d.omega + aTot * dt;
            const tgtP = _flipTargetTheta(d.rx + d.vx * dt, d.ry + d.vy * dt,
                                          d.vx + aIx * dt, d.vy + aIy * dt);
            const dTgt = tgtP !== null ? _wrapPi(tgtP - tgtNow) : 0;
            const eP = _st.flipEu + dTgt - dTheta;
            const wRelP = wP - wTgt;

            const sgn = eP >= 0 ? 1 : -1;
            const nomBrake = (sgn > 0 ? mx.neg : mx.pos) / I;
            const brakeAcc = nomBrake * k;
            const towards = wRelP * sgn > 0;
            const aRcsNow = (_st.flipARcsMeas !== null) ? _st.flipARcsMeas : k * _st.lastRcsTorque / I;
            let stopAng = 0;
            if (towards) {
              const h = Math.max(dt, 0.025);
              const al = 1 - Math.exp(-h / Math.max(_st.flipTau, h));
              let ar = aRcsNow;
              const th0 = -eP;
              let th = th0, w = wRelP, n = 0;
              const aBr = -sgn * brakeAcc;
              const rec = (simT - _st.flipPredT >= 2.0);
              const path = rec ? [] : null;
              const recEvery = Math.max(1, Math.round(0.5 / h));
              while (w * sgn > 0 && n < 1200) {
                ar += (aBr - ar) * al;
                const av = aeroAt(th, projectAero ? n * h : 0);
                if (path && (n % recEvery) === 0) path.push({ T: simT + n * h, th: th, aero: av });
                w += (ar + av) * h;
                th += w * h; n++;
              }
              stopAng = (w * sgn > 0) ? Infinity : sgn * (th - th0) + Math.abs(wRelP) * dt + 0.5 * Math.abs(wRelP) * h;
              if (path) { _st.flipPred = path; _st.flipPredT = simT; }
            }
            let tauCmd, fullRes = null;
            const inBrake = (_st.flipMode === "BRAKE" || _st.flipMode === "TRIM");
            if (towards && Math.abs(eP) <= stopAng + (inBrake ? hystRad : 0)) {
              const aeroP = aeroAt(-eP, 0);
              const needRcs = (-wRelP / dt - aeroP) / k;
              if (Math.abs(needRcs) >= (needRcs > 0 ? mx.pos : mx.neg) / I) {
                const pos = needRcs > 0;
                _st.flipMode = "BRAKE"; fullRes = pos ? mx.rp : mx.rn; tauCmd = pos ? mx.pos : -mx.neg;
              } else {
                _st.flipMode = "TRIM"; tauCmd = needRcs * I;
              }
              if (!_st.flipBrakeSeen) {
                _st.flipBrakeSeen = true; _st.flipBrakeT = simT - _st.phaseStart;
                if (DEBUG_RTLS) console.log("[FLIP-BRAKE-START] t=" + _st.flipBrakeT.toFixed(1) + " err=" + (_st.flipEu * R2D).toFixed(1) +
                  " w=" + (wRelNow * R2D).toFixed(2) + " stop=" + (stopAng === Infinity ? "inf" : (stopAng * R2D).toFixed(1)) +
                  " aero=" + (d.alphaAng * R2D).toFixed(2) + " pusherOn=" + (pushOn1 ? 1 : 0));
              }
              if (pusher && pushCmdNew) { pusher.set(0, 0); pushCmdNew = false; }
            } else {
              _st.flipMode = "ACCEL"; fullRes = sgn > 0 ? mx.rp : mx.rn; tauCmd = sgn * (sgn > 0 ? mx.pos : mx.neg);
              if (pusher && pushCmdNew && sgn * pAlpha < 0) { pusher.set(0, 0); pushCmdNew = false; }
            }

            const tauPrev1 = _st.lastRcsTorque;
            const res = fullRes || GuideRCS.targetTorqueRcs(snapshot, tauCmd, idx);
            if (res && res.fires && res.fires.length) {
              _send(Guidance.cmdRcsDuty(res.duties, idx));
              _st.lastRcsTorque = res.fires.reduce((a, f) => a + f.torque, 0);
            } else {
              _rcsOff();
            }
            _st.flipTau2 = tauPrev1;
            _st.flipPushCmd2 = _st.flipPushCmd1;
            _st.flipPushCmd1 = pushCmdNew;

            if (simT - _st.flipDbgT >= 0.5) {
              _st.flipDbgT = simT;
              let cmpTxt = "";
              if (_st.flipPred) {
                let best = null;
                for (let pi = 0; pi < _st.flipPred.length; pi++) {
                  if (Math.abs(_st.flipPred[pi].T - simT) < 0.26) { best = _st.flipPred[pi]; break; }
                }
                if (best) cmpTxt = " | pred th=" + (best.th * R2D).toFixed(1) + " aero=" + (best.aero * R2D).toFixed(2) +
                  " act th=" + (-_st.flipEu * R2D).toFixed(1) + " aero=" + (d.alphaAng * R2D).toFixed(2);
              }
              if (DEBUG_RTLS) console.log("[FLIP-DBG] t=" + (simT - _st.phaseStart).toFixed(1) + " err=" + (_st.flipEu * R2D).toFixed(1) +
                " w=" + (wRelNow * R2D).toFixed(2) + " " + _st.flipMode + " k=" + k.toFixed(2) +
                " push=" + (pushOn1 ? 1 : 0) + " aero=" + (d.alphaAng * R2D).toFixed(2) +
                " aMeas=" + (((_st.flipAMeas == null) ? 0 : _st.flipAMeas) * R2D).toFixed(2) +
                " aRcs=" + (aRcsNow * R2D).toFixed(2) + " stop=" + (stopAng === Infinity ? "inf" : (stopAng * R2D).toFixed(1)) + cmpTxt);
            }
            break;
          }

          // ==========================================================
          case "BOOSTBACK_BURN": {
            const idx = _bodyIdx;
            const body = snapshot.bodies[idx];
            if (!body) break;
            const env = Derivation.getEnv();
            const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
            const M = d.massProps.M, I = d.massProps.I;
            if (!(I > 0) || !(M > 0)) break;
            const R2D = 180 / Math.PI;
            const engines = body.engines || [];

            const toks = _bbTokens(cfg);
            const burnSet = engines.filter(function (e) { return _bbInSet(e, toks); });
            if (!burnSet.length) {
              console.warn("[returnHomeV3] BOOSTBACK: no engine matches BOOSTBACK_ENGINES='" + cfg.BOOSTBACK_ENGINES + "' — skipping phase");
              finished = true; break;
            }
            const centerSet = burnSet.filter(function (e) { return e.isCenter; });
            const finishSet = centerSet.length ? centerSet : burnSet;      // keeps burning to the end
            const offSet = burnSet.filter(function (e) { return finishSet.indexOf(e) < 0; });  // shut off first

            // ---- apparent target (Earth-fixed) ----
            const pad = (_missionCtx && _missionCtx.targetPad) || null;
            const padEf = (pad && Number.isFinite(pad.angleEf)) ? pad.angleEf : (env.LAUNCH_SITE_ANGLE_0 || 0);
            // metre constants -> angle (arc on the Earth surface)
            const mPerRad = env.EARTH_RADIUS;
            const offM = Number.isFinite(cfg.BOOSTBACK_APPARENT_OFFSET_M) ? cfg.BOOSTBACK_APPARENT_OFFSET_M : 0;
            const tgtEf = padEf + offM / mPerRad;
            _st.bbTargetEfDeg = tgtEf * R2D;

            // ---- impact error now, and with the spool-down dv of everything that is firing ----
            const nx = -Math.sin(d.theta), ny = Math.cos(d.theta);
            const omegaE = env.EARTH_OMEGA || 0;
            function errWith(dv) {
              const imp = _bbImpact(d.rx, d.ry, d.vx + nx * dv, d.vy + ny * dv, simT, env.GM_EARTH, env.EARTH_RADIUS, omegaE);
              return imp ? { err: _wrapPi(imp.phiEf - tgtEf), phiEf: imp.phiEf } : null;
            }
            const e0 = errWith(0);
            const eAll = errWith(_bbSpoolDv(engines, M));
            if (e0) { _st.bbErrDeg = e0.err * R2D; _st.bbImpactEfDeg = e0.phiEf * R2D; }

            let mdotNow = 0;
            engines.forEach(function (e) { mdotNow += e.massFlowRate || 0; });
            const fuel0 = (Array.isArray(body.memberFuel) && Number.isFinite(body.memberFuel[0])) ? body.memberFuel[0] : body.fuelMass;

            // ---- stage transitions ----
            if (!_st.bbInit) {
              _st.bbInit = true;
              _st.bbStage = "THREE";
              _send(Guidance.cmdSetAllThrottle(0));   // everything not in the burn set stays off
              console.log("[returnHomeV3] BOOSTBACK start: engines=" + toks.join(",") +
                " tgtEf=" + (tgtEf * R2D).toFixed(4) + "deg (pad " + (pad ? pad.id : "launch-site") +
                " + offset " + offM + "m) err0=" + (e0 ? (e0.err * R2D).toFixed(3) : "n/a") + "deg");
            }
            const sideCutM = Number.isFinite(cfg.BOOSTBACK_SIDE_CUT_M) ? cfg.BOOSTBACK_SIDE_CUT_M : 0;
            const taperM = Number.isFinite(cfg.BOOSTBACK_TAPER_M) ? cfg.BOOSTBACK_TAPER_M : 0;
            if (_st.bbStage === "THREE") {
              if (eAll && eAll.err <= 0) {
                _st.bbStage = "SPOOL";
                console.log("[returnHomeV3] BOOSTBACK THREE → SPOOL (cutoff, err=" + (e0 ? (e0.err * R2D).toFixed(4) : "n/a") + "deg) t=" + simT.toFixed(2));
              } else if (e0 && e0.err * mPerRad <= sideCutM) {
                _st.bbStage = "CENTER";
                console.log("[returnHomeV3] BOOSTBACK THREE → CENTER (outer engines off, err=" + (e0.err * R2D).toFixed(4) + "deg) t=" + simT.toFixed(2));
              }
            }
            if (_st.bbStage === "CENTER" && eAll && eAll.err <= 0) {
              _st.bbStage = "SPOOL";
              console.log("[returnHomeV3] BOOSTBACK CENTER → SPOOL (cutoff, err=" + (e0 ? (e0.err * R2D).toFixed(4) : "n/a") + "deg) t=" + simT.toFixed(2));
            }
            if (_st.bbStage !== "SPOOL" && !(fuel0 > BB_FUEL_EMPTY_KG)) {
              _st.bbStage = "SPOOL";
              console.warn("[returnHomeV3] BOOSTBACK out of fuel → SPOOL");
            }

            // ---- throttle ----
            // Fade: all burn engines run 100 % while error >= TAPER_M, then fall linearly to the throttle
            // floor as the error -> 0. At SIDE_CUT_M the outer engines go off; centre keeps following the fade.
            let thrFrac = 0;
            const refE = finishSet[0];
            const maxMF = refE.maxMassFlowRate || 0;
            const minFrac = maxMF > 0 ? Math.min(1, (refE.minMassFlowRate || 0) / maxMF) : 0;
            let fadeX = 1;
            if (taperM > 0 && e0) fadeX = Math.max(0, Math.min(1, (e0.err * mPerRad) / taperM));
            const fadeFrac = minFrac + (1 - minFrac) * fadeX;
            if (_st.bbStage === "THREE" || _st.bbStage === "CENTER") {
              thrFrac = fadeFrac;
              const val = thrFrac >= 0.999 ? Infinity : maxMF * thrFrac;
              _bbThrottle(finishSet, val);
              if (_st.bbStage === "THREE") _bbThrottle(offSet, val);
              else _bbThrottle(offSet, 0);
            } else {
              _send(Guidance.cmdSetAllThrottle(0));
            }
            _st.bbThrFrac = thrFrac;

            // ---- attitude hold: CENTRE-engine gimbal only; same predictive law as circularize /
            //      suicide (state advanced one tick via deriveForState, tau minus env torque) ----
            const gimbals = engines.filter(function (e) { return e.gimbal && e.isCenter; });
            const M_d = d.massProps.M;
            let dNext = null;
            {
              const cT = Math.cos(d.theta), sT = Math.sin(d.theta);
              const tIx = d.thrustBodyX * cT - d.thrustBodyY * sT;
              const tIy = d.thrustBodyX * sT + d.thrustBodyY * cT;
              const aIx = d.gVecX + (tIx + d.dragVecX) / M_d;
              const aIy = d.gVecY + (tIy + d.dragVecY) / M_d;
              const sl = body.slosh || { offset: 0, velocity: 0 };
              dNext = Derivation.deriveForState(snapshot, idx, {
                rx: d.rx + d.vx * dt, ry: d.ry + d.vy * dt,
                vx: d.vx + aIx * dt, vy: d.vy + aIy * dt,
                theta: d.theta + d.omega * dt + 0.5 * d.alphaAng * dt * dt,
                omega: d.omega + d.alphaAng * dt,
                slosh: { offset: (sl.offset || 0) + (sl.velocity || 0) * dt, velocity: sl.velocity || 0 },
              });
            }
            const rr = Math.hypot(d.rx, d.ry);
            if (!_st.bbSign) {   // direction of horizontal velocity at burn start (kept even after it reverses)
              const vE0 = rr > 1 ? (d.vx * d.ry - d.vy * d.rx) / rr : 0;
              _st.bbSign = vE0 >= 0 ? 1 : -1;
            }
            const tgtNow = rr > 1 ? Math.atan2(_st.bbSign * d.ry / rr, _st.bbSign * d.rx / rr) : null;
            // Spool wait (same as circularize STAGE_BURN): no attitude control while the burn-set engines are still
            // starting up (thrust tiny -> huge gimbal demand -> limit cycle). Also frozen once SPOOL (cutoff) starts.
            if (!_st.bbSpooled && _st.bbStage === "THREE") {
              let full = true;
              burnSet.forEach(function (e) {
                const mx = Number.isFinite(e.maxMassFlowRate) ? e.maxMassFlowRate : 0;
                if (mx > 0 && (e.massFlowRate || 0) < mx * thrFrac * 0.97) full = false;
              });
              if (full) _st.bbSpooled = true;
            } else if (_st.bbStage !== "THREE") {
              _st.bbSpooled = true;
            }
            if (!_st.bbSpooled || _st.bbStage === "SPOOL") {
              _send(Guidance.cmdSetGimbalRate(0));
            } else if (gimbals.length && tgtNow !== null && dNext && dNext.massProps) {
              const thetaErr = _wrapPi(dNext.theta - tgtNow);
              const tauDesired = -dNext.massProps.I * (BB_ATT_KP * thetaErr + BB_ATT_KD * dNext.omega);
              const tauTarget = tauDesired - (Number.isFinite(dNext.torqueEnvironmental) ? dNext.torqueEnvironmental : 0);
              const comX = dNext.massProps.comX, comY = dNext.massProps.comY;
              let A = 0, B = 0;
              gimbals.forEach(function (e) {
                const F = (e.massFlowRate || 0) * (e.Ve || 0);
                A += ((e.x || 0) - comX) * F;
                B += F;
              });
              B *= comY;
              const Ramp = Math.hypot(A, B);
              let gReqRad = 0;
              if (Ramp > 1) {
                const ratio = Math.max(-1, Math.min(1, tauTarget / Ramp));
                const phi = Math.atan2(A, B);
                const w1 = _wrapPi(Math.asin(ratio) - phi);
                const w2 = _wrapPi(Math.PI - Math.asin(ratio) - phi);
                gReqRad = Math.abs(w1) <= Math.abs(w2) ? w1 : w2;
              }
              let gReqDeg = gReqRad * R2D;
              const gMax = gimbals[0].gimbalMaxDeg;
              if (Math.abs(gReqDeg) > gMax) gReqDeg = Math.sign(gReqDeg) * gMax;
              // [BB-DBG] first 20s, every 20 ticks (0.25s)
              if (_st.bbT0 == null) _st.bbT0 = simT;
              if (simT - _st.bbT0 < 20 && Math.round(simT * 80) % 20 === 0)
                if (DEBUG_RTLS) console.log("[BB-DBG] t=" + (simT - _st.bbT0).toFixed(2) +
                  " stg=" + _st.bbStage +
                  " thr=" + thrFrac.toFixed(2) +
                  " th=" + (thetaErr * R2D).toFixed(3) +
                  " w=" + (d.omega * R2D).toFixed(3) +
                  " Ramp=" + Math.round(Ramp) +
                  " tau=" + Math.round(tauTarget) +
                  " gReq=" + gReqDeg.toFixed(3) +
                  " g=" + (gimbals[0].gimbalDeg || 0).toFixed(3) +
                  " gv=" + (gimbals[0].gimbalRateActDegS || 0).toFixed(2) +
                  " comX=" + comX.toFixed(4));
              _send(_gimbalCmdMsg(gReqDeg, gimbals[0], dt, "center"));
            }

            // ---- end: thrust gone ----
            if (_st.bbStage === "SPOOL" && mdotNow < 1) {
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              console.log("[returnHomeV3] BOOSTBACK done t=" + simT.toFixed(2) + " finalErr=" +
                (_st.bbErrDeg != null ? _st.bbErrDeg.toFixed(4) : "n/a") + "deg fuel=" + Math.round(fuel0) + "kg");
              finished = true; break;
            }
            break;
          }

          // ==========================================================
          // PRE_ENTRY_STEER — coast, align, hold, then handoff to ENTRY_BURN
          //
          // Sub-phases (tracked in _st.preEntrySub):
          //   COAST : quiet coast until descent crosses PRE_ENTRY_ALIGN_ALT_KM.
          //           Grid fins deployed once on phase entry, engines/gimbal/RCS off.
          //   ALIGN : bang-bang RCS rotate to retrograde (nose opposite to NET
          //           velocity vector, unlike FLIP which targets horizontal-opposite).
          //           Same 1-tick-ahead prediction + bang-bang law as FLIP.
          //   HOLD  : PD attitude hold at retrograde target until ENTRY_BURN_ALT_KM.
          //
          // Alignment tolerances reuse FLIP_ROTATE_TOL_DEG and FLIP_OMEGA_TOL
          // (user said "like flip phase" — no new constants).
          case "PRE_ENTRY_STEER": {
            const idx = _bodyIdx;
            const env = Derivation.getEnv();
            const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
            const I = d.massProps.I;
            if (!(I > 0)) break;
            const R2D = 180 / Math.PI;
            const altKm = d.altitudeAGL / 1000;
            _st.lastAltKm = altKm;
            const rMag = d.r || Math.hypot(d.rx, d.ry);
            const vrSign = (d.vx * d.rx + d.vy * d.ry) / Math.max(1, rMag);

            if (!_st.preEntryInit) {
              _st.preEntryInit = true;
              _st.preEntrySub = 'DRIFT';
              _st.preEntryAlignInit = false;
              _st.preEntryEu = 0;
              _st.preEntryPrevRaw = 0;
              _st.preEntryTargetTheta = null;
              _st.preEntryTargetTimeToAlign = null;
              _st.preEntryTargetValidAt = -1e9;
              _st.preEntryPrevTgt = null;
              _st.preEntryPrevT = null;
              _send(Guidance.cmdGridFinsDeploy(true));
              if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('GRID_FINS_DEPLOY', undefined, { bodyIdx: _bodyIdx });
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.lastRcsTorque = 0;
              console.log("[returnHomeV3] PRE_ENTRY_STEER start t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(1) + "km vr=" + vrSign.toFixed(1) +
                "m/s — grid fins deployed, DRIFT mode (align at " + (cfg.PRE_ENTRY_ALIGN_ALT_KM || 90) + "km, lateral-only RCS)");
            }

            const alignAltKm = Number.isFinite(cfg.PRE_ENTRY_ALIGN_ALT_KM) ? cfg.PRE_ENTRY_ALIGN_ALT_KM : 90;
            const burnAltKm = Number.isFinite(cfg.ENTRY_BURN_ALT_KM) ? cfg.ENTRY_BURN_ALT_KM : 60;

            // ---- HOLD: PD trim on current air-relative retrograde, handoff at burnAltKm ----
            if (_st.preEntrySub === 'HOLD') {
              if (altKm <= burnAltKm) {
                console.log("[returnHomeV3] PRE_ENTRY_HOLD → ENTRY_BURN trigger t=" + simT.toFixed(2) +
                  " alt=" + altKm.toFixed(1) + "km");
                finished = true;
                break;
              }
              const speedRelV = Math.hypot(d.relVx, d.relVy);
              if (!(speedRelV > 1)) { _rcsOff(); break; }
              const tgtNow = Math.atan2(d.relVx, -d.relVy);
              _st.preEntryTgtDeg = tgtNow * R2D;
              let wTgt = 0;
              if (_st.preEntryPrevTgt !== null && _st.preEntryPrevT !== null && simT > _st.preEntryPrevT) {
                wTgt = _wrapPi(tgtNow - _st.preEntryPrevTgt) / (simT - _st.preEntryPrevT);
                if (Math.abs(wTgt) > 0.05) wTgt = 0;
              }
              _st.preEntryPrevTgt = tgtNow;
              _st.preEntryPrevT = simT;
              const thetaErr = _wrapPi(d.theta - tgtNow);
              _st.preEntryErrDeg = thetaErr * R2D;
              _st.preEntryOmegaDegS = d.omega * R2D;
              if (Math.round(simT * 80) % 400 === 0) {
                const alphaNow = Number.isFinite(d.alphaDeg) ? d.alphaDeg : NaN;
                if (DEBUG_RTLS) console.log("[PRE_ENTRY_HOLD-DBG] t=" + simT.toFixed(2) +
                  " alt=" + altKm.toFixed(1) + "km" +
                  " theta=" + (d.theta * R2D).toFixed(2) + "deg" +
                  " tgt=" + (tgtNow * R2D).toFixed(2) + "deg" +
                  " err=" + (thetaErr * R2D).toFixed(3) + "deg" +
                  " alphaDeg=" + (Number.isFinite(alphaNow) ? alphaNow.toFixed(3) : '?') +
                  " omega=" + (d.omega * R2D).toFixed(3) + "deg/s");
              }
              const kp = 0.5, kd = 4.0;
              const tauDes = -I * (kp * thetaErr + kd * (d.omega - wTgt));
              const res = GuideRCS.targetTorqueRcsNoNetForce(snapshot, tauDes, idx);
              if (res && res.duties && Object.keys(res.duties).length) {
                _send(Guidance.cmdRcsDuty(res.duties, idx));
                _st.lastRcsTorque = Number.isFinite(res.torqueAchieved) ? res.torqueAchieved : 0;
              } else {
                _rcsOff();
              }
              break;
            }

            // ---- DRIFT: predictive small-omega coast toward target at alignAltKm ----
            // Predict target theta at alignAltKm via ballistic propagation (cached 0.5s).
            // Target = air-relative retrograde at that future state.
            if (_st.preEntryTargetTheta === null || simT - _st.preEntryTargetValidAt >= 0.5) {
              const GM = env.GM_EARTH;
              const R = env.EARTH_RADIUS;
              const omegaE = env.EARTH_OMEGA || 0;
              const targetR = R + alignAltKm * 1000 + (env.LAUNCH_SITE_ALTITUDE || 0);
              let px = d.rx, py = d.ry, pvx = d.vx, pvy = d.vy, tt = 0;
              const dtp = 0.5;
              let prevR = Math.hypot(px, py);
              let found = false;
              while (tt < 400) {
                const r3 = prevR * prevR * prevR;
                const ax = -GM * px / r3;
                const ay = -GM * py / r3;
                const vxh = pvx + 0.5 * ax * dtp;
                const vyh = pvy + 0.5 * ay * dtp;
                const nx = px + vxh * dtp;
                const ny = py + vyh * dtp;
                const nr = Math.hypot(nx, ny);
                const nr3 = nr * nr * nr;
                pvx = vxh + 0.5 * (-GM * nx / nr3) * dtp;
                pvy = vyh + 0.5 * (-GM * ny / nr3) * dtp;
                px = nx; py = ny;
                tt += dtp;
                if (nr <= targetR && prevR > targetR) {
                  const relVxP = pvx - omegaE * py;
                  const relVyP = pvy + omegaE * px;
                  _st.preEntryTargetTheta = Math.atan2(relVxP, -relVyP);
                  _st.preEntryTargetTimeToAlign = tt;
                  _st.preEntryTargetValidAt = simT;
                  found = true;
                  break;
                }
                prevR = nr;
              }
              if (!found) {
                _st.preEntryTargetTheta = Math.atan2(d.relVx, -d.relVy);
                _st.preEntryTargetTimeToAlign = 30;
                _st.preEntryTargetValidAt = simT;
              }
            }

            if (altKm <= alignAltKm && vrSign < 0) {
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.lastRcsTorque = 0;
              _st.preEntrySub = 'HOLD';
              _st.preEntryPrevTgt = null;
              _st.preEntryPrevT = null;
              const thetaErrExit = _wrapPi(_st.preEntryTargetTheta - d.theta);
              console.log("[returnHomeV3] PRE_ENTRY_DRIFT → HOLD t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(1) + "km thetaErr=" + (thetaErrExit * R2D).toFixed(2) +
                "deg w=" + (d.omega * R2D).toFixed(3) + "deg/s");
              break;
            }

            const timeToAlign = Math.max(1, _st.preEntryTargetTimeToAlign - (simT - _st.preEntryTargetValidAt));
            const thetaErr = _wrapPi(_st.preEntryTargetTheta - d.theta);
            const desiredOmega = thetaErr / timeToAlign;
            const omegaErr = desiredOmega - d.omega;
            _st.preEntryTgtDeg = _st.preEntryTargetTheta * R2D;
            _st.preEntryErrDeg = thetaErr * R2D;
            _st.preEntryOmegaDegS = d.omega * R2D;

            // v2.1 PRE_ENTRY_DRIFT gate: coast through most of DRIFT phase.
            // Prior version fired RCS continuously at 20-30% duty for the full
            // ~200s coast (124km -> 90km), burning ~400 kg propellant for
            // near-zero correction. Vacuum GG torque <1 Nm; attitude holds.
            const DRIFT_GATE_DEG = 5.0;
            const DRIFT_GATE_RATE = 0.02;   // rad/s = 1.15 deg/s
            const coastOk = Math.abs(thetaErr) < DRIFT_GATE_DEG * Math.PI/180
                         && Math.abs(omegaErr) < DRIFT_GATE_RATE;
            const OMEGA_DEADBAND = 0.001;
            let dutyUsed = 0;
            if (coastOk || Math.abs(omegaErr) < OMEGA_DEADBAND) {
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.lastRcsTorque = 0;
            } else {
              const maxLat = _pesRcsMaxNoNet(snapshot, idx);
              const tauMaxMag = omegaErr > 0 ? maxLat.pos : maxLat.neg;
              if (tauMaxMag > 0) {
                const duty = Math.min(1, Math.abs(omegaErr) / 0.02);
                dutyUsed = duty;
                const tauCmd = Math.sign(omegaErr) * tauMaxMag * duty;
                const res = GuideRCS.targetTorqueRcsNoNetForce(snapshot, tauCmd, idx);
                if (res && res.duties && Object.keys(res.duties).length) {
                  _send(Guidance.cmdRcsDuty(res.duties, idx));
                  _st.lastRcsTorque = Number.isFinite(res.torqueAchieved) ? res.torqueAchieved : 0;
                } else {
                  _send(Guidance.cmdRcsDuty(null, idx));
                  _st.lastRcsTorque = 0;
                }
              }
            }

            if (Math.round(simT * 80) % 400 === 0) {
              const tToTgt = (thetaErr * d.omega > 0) ? Math.abs(thetaErr / d.omega) : Infinity;
              if (DEBUG_RTLS) console.log("[PRE_ENTRY_DRIFT] t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(1) + "km" +
                " thetaErr=" + (thetaErr * R2D).toFixed(2) + "deg" +
                " w=" + (d.omega * R2D).toFixed(3) +
                " wDes=" + (desiredOmega * R2D).toFixed(3) +
                " tRemain=" + timeToAlign.toFixed(1) + "s" +
                " tToTgt=" + (Number.isFinite(tToTgt) ? tToTgt.toFixed(1) : "inf") + "s" +
                " duty=" + dutyUsed.toFixed(2));
            }
            break;
          }

           // ENTRY_BURN — light ENTRY_BURN_ENGINES at lowest thrust, hold
          // air-relative retrograde via gimbal + env-torque cancel.
          // NO cutoff yet — phase holds until user defines the exit.
          case "ENTRY_BURN": {
            const idx = _bodyIdx;
            const body = snapshot.bodies[idx];
            if (!body) break;
            const env = Derivation.getEnv();
            const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
            const R2D = 180 / Math.PI;
            const altKm = d.altitudeAGL / 1000;
            const M = d.massProps.M, I = d.massProps.I;
            if (!(I > 0) || !(M > 0)) break;
            const engines = body.engines || [];
            const burnToks = _ebTokens(cfg.ENTRY_BURN_ENGINES, "C,0,180");
            const burnSet = engines.filter(function (e) { return _bbInSet(e, burnToks); });
            if (!burnSet.length) {
              console.warn("[returnHomeV3] ENTRY_BURN: no engine matches ENTRY_BURN_ENGINES='" + cfg.ENTRY_BURN_ENGINES + "' - skip");
              finished = true; break;
            }
            const gimToks = _ebTokens(cfg.ENTRY_BURN_GIMBAL_ENGINES, "C");
            const gimbals = engines.filter(function (e) { return e.gimbal && _bbInSet(e, gimToks); });
            if (!_st.ebInit) {
              _st.ebInit = true;
              _st.ebSpooled = false;
              _st.ebStage = "BURN";
              if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('ENTRY_BURN_START', undefined, { bodyIdx: _bodyIdx });
              _st.ebGimbalSat = false;
              _st.ebRcsDir = 0;
              _st.ebFlips = 0;
              _st.ebSpoolT = null;
              _st.ebPrevT = null;
              _st.ebPrevV = null;
              _st.ebPrevErr = null;
              _st.ebVdotF = null;
              _st.ebErateF = null;
              _send(Guidance.cmdSetAllThrottle(0));
              console.log("[returnHomeV3] ENTRY_BURN start t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(1) + "km engines=" + burnToks.join(",") +
                " gimbal=" + gimToks.join(",") + " (full throttle, cutoff " +
                (Number.isFinite(cfg.ENTRY_BURN_CUTOFF_VELOCITY_MS) ? cfg.ENTRY_BURN_CUTOFF_VELOCITY_MS : 600) +
                " m/s) STEER v2: predictive Tgo + braking");
            }
            const speedRelV = Math.hypot(d.relVx, d.relVy);
            const vCut = Number.isFinite(cfg.ENTRY_BURN_CUTOFF_VELOCITY_MS) ? cfg.ENTRY_BURN_CUTOFF_VELOCITY_MS : 600;
            _st.ebSpeedMs = speedRelV;
            if (_st.ebStage !== "SPOOL" && speedRelV <= vCut) {
              _st.ebStage = "SPOOL";
              if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('ENTRY_BURN_CUTOFF', undefined, { bodyIdx: _bodyIdx });
              console.log("[returnHomeV3] ENTRY_BURN -> SPOOL cutoff t=" + simT.toFixed(2) +
                " v=" + speedRelV.toFixed(1) + " alt=" + altKm.toFixed(1) + "km impactErr=" +
                (_st.ebImpactErrM != null ? (_st.ebImpactErrM / 1000).toFixed(2) + "km" : "n/a"));
            }
            let mdotNow = 0;
            engines.forEach(function (e) { mdotNow += e.massFlowRate || 0; });
            if (_st.ebStage === "BURN") {
              _bbThrottle(burnSet, Infinity);
              _st.ebThrFrac = 1;
            } else {
              _send(Guidance.cmdSetAllThrottle(0));
              _st.ebThrFrac = 0;
            }
            if (!_st.ebSpooled && _st.ebStage === "BURN") {
              let ready = true;
              burnSet.forEach(function (e) {
                const mx = Number.isFinite(e.maxMassFlowRate) ? e.maxMassFlowRate : 0;
                if (mx > 0 && (e.massFlowRate || 0) < mx * 0.97) ready = false;
              });
              if (ready) {
                _st.ebSpooled = true;
                _st.ebSpoolT = simT;
                console.log("[returnHomeV3] ENTRY_BURN engines at full thrust t=" + simT.toFixed(2));
              }
            }
            const active = _st.ebSpooled && _st.ebStage === "BURN";
            const pad = (_missionCtx && _missionCtx.targetPad) || null;
            const padEf = (pad && Number.isFinite(pad.angleEf)) ? pad.angleEf : (env.LAUNCH_SITE_ANGLE_0 || 0);
            const omegaE = env.EARTH_OMEGA || 0;
            const Rm = env.EARTH_RADIUS;
            const imp = _bbImpact(d.rx, d.ry, d.vx, d.vy, simT, env.GM_EARTH, Rm, omegaE);
            // ASDS mode: force bias to 0 (aim pad center, no offset).
            // The RTLS bias knobs landing-site longitude for a launch-pad
            // return; for ASDS the droneship is already positioned at the
            // natural impact point, so any bias would push the burn target
            // off-center.
            const biasM = (cfg.MISSION_TYPE === 'ASDS')
              ? 0
              : (Number.isFinite(cfg.ENTRY_BURN_IMPACT_TARGET_M) ? cfg.ENTRY_BURN_IMPACT_TARGET_M : 0);
            const errM = imp ? _wrapPi(imp.phiEf - padEf) * Rm - biasM : null;
            _st.ebImpactErrM = errM;
            const dtS = (_st.ebPrevT !== null && simT > _st.ebPrevT) ? (simT - _st.ebPrevT) : dt;
            if (_st.ebPrevT !== null && _st.ebPrevV !== null) {
              const vdR = (speedRelV - _st.ebPrevV) / dtS;
              const kv = Math.min(1, dtS / EB_VDOT_TAU_S);
              _st.ebVdotF = (_st.ebVdotF === null) ? vdR : _st.ebVdotF + kv * (vdR - _st.ebVdotF);
              if (errM !== null && _st.ebPrevErr !== null) {
                const eR = (errM - _st.ebPrevErr) / dtS;
                const ke = Math.min(1, dtS / EB_ERATE_TAU_S);
                _st.ebErateF = (_st.ebErateF === null) ? eR : _st.ebErateF + ke * (eR - _st.ebErateF);
              }
            }
            _st.ebPrevT = simT;
            _st.ebPrevV = speedRelV;
            _st.ebPrevErr = errM;
            const tGo = (_st.ebVdotF !== null && _st.ebVdotF < -0.5) ? Math.max(0, (speedRelV - vCut) / (-_st.ebVdotF)) : null;
            _st.ebTgoS = tGo;
            _st.ebErateMps = _st.ebErateF;
const rcsNow = Number.isFinite(_st.lastRcsTorque) ? _st.lastRcsTorque : 0;
            let dNext = null;
            {
              const cT = Math.cos(d.theta), sT = Math.sin(d.theta);
              const tIx = d.thrustBodyX * cT - d.thrustBodyY * sT;
              const tIy = d.thrustBodyX * sT + d.thrustBodyY * cT;
              const aIx = d.gVecX + (tIx + d.dragVecX) / M;
              const aIy = d.gVecY + (tIy + d.dragVecY) / M;
              const alphaTot = d.alphaAng + rcsNow / I;
              const sl = body.slosh || { offset: 0, velocity: 0 };
              dNext = Derivation.deriveForState(snapshot, idx, {
                rx: d.rx + d.vx * dt, ry: d.ry + d.vy * dt,
                vx: d.vx + aIx * dt, vy: d.vy + aIy * dt,
                theta: d.theta + d.omega * dt + 0.5 * alphaTot * dt * dt,
                omega: d.omega + alphaTot * dt,
                slosh: { offset: (sl.offset || 0) + (sl.velocity || 0) * dt, velocity: sl.velocity || 0 }
              });
            }
            _st.ebAlphaDeg = Number.isFinite(d.alphaDeg) ? d.alphaDeg : null;
            _st.ebAlphaNextDeg = (dNext && Number.isFinite(dNext.alphaDeg)) ? dNext.alphaDeg : null;
            let rcsDir = 0;
            _st.ebPredErrM = null;
            // ASDS mode: RCS holds attitude, NO impact-error coupling.
            // The gate is just "active" — errM computation is irrelevant to
            // ASDS (attitude target = atan2(relVx, -relVy), no bias, no
            // impact predictor). RTLS mode: gate stays errM !== null
            // (impact-error chase requires a valid ballistic prediction).
            const _asdsAttitudeHold = (cfg.MISSION_TYPE === 'ASDS') ||
              (cfg.ENTRY_BURN_RCS_ATTITUDE_HOLD === true);
            if (active && (_asdsAttitudeHold || errM !== null)) {
              if (_asdsAttitudeHold) {
                // ---- ASDS mode: retrograde AoA=180 hold ----
                // Nose points exactly opposite the earth-relative velocity
                // vector — same target as PRE_ENTRY_STEER's retrograde aim,
                // which means the entry burn decelerates the booster
                // straight along its velocity. Pure-torque RCS only
                // (no-net-force) so attitude corrections don't shift the
                // trajectory. Gimbal handles env-torque cancellation
                // separately below; RCS handles the residual attitude error.
                const speedRelV_asds = Math.hypot(d.relVx, d.relVy);
                if (speedRelV_asds > 1) {
                  // theta_target = atan2(relVx, -relVy) puts body +Y (nose)
                  // opposite the earth-relative velocity vector.
                  const theta_tgt = Math.atan2(d.relVx, -d.relVy);
                  const theta_err = _wrapPi(d.theta - theta_tgt);
                  const I_now = (dNext && dNext.massProps) ? dNext.massProps.I : I;
                  // PD on attitude, gains mirror CIRC_ATT_KP / CIRC_ATT_KD.
                  // Env-torque feedforward is DELIBERATELY omitted: gimbal
                  // (below) does the env cancel; adding it here would
                  // double-count and fight the gimbal.
                  const tau_cmd = -I_now * (0.5 * theta_err + 4.0 * d.omega);
                  const rcsRes = GuideRCS.targetTorqueRcsNoNetForce(snapshot, tau_cmd, idx);
                  if (rcsRes && rcsRes.duties && Object.keys(rcsRes.duties).length) {
                    _send(Guidance.cmdRcsDuty(rcsRes.duties, idx));
                    _st.lastRcsTorque = Number.isFinite(rcsRes.torqueAchieved) ? rcsRes.torqueAchieved : 0;
                    rcsDir = tau_cmd >= 0 ? 1 : -1;
                  } else { _rcsOff(); rcsDir = 0; }
                } else { _rcsOff(); rcsDir = 0; }
              } else {
                // ---- RTLS mode: impact-error-driven RCS (unchanged) ----
                const warm = (simT - _st.ebSpoolT) >= EB_WARMUP_S && _st.ebErateF !== null && tGo !== null;
                const mxT = _rcsMaxTorques(snapshot);
                const aPos = mxT.pos / I, aNeg = mxT.neg / I;
                const w1 = d.omega + (rcsNow / I) * dt;
                const wSgn = w1 >= 0 ? 1 : -1;
                const aB = wSgn > 0 ? aNeg : aPos;
                if (warm && aB > 1e-9) {
                  const aT = Math.hypot(d.thrustBodyX, d.thrustBodyY) / M;
                  const px = -Math.cos(d.theta), py = -Math.sin(d.theta);
                  const imp2 = _bbImpact(d.rx, d.ry, d.vx + px, d.vy + py, simT, env.GM_EARTH, Rm, omegaE);
                  const S = imp2 ? (_wrapPi(imp2.phiEf - padEf) * Rm - biasM - errM) : 0;
                  const kappa = aT * S;
                  _st.ebKappa = kappa;
                  const T = Math.max(0, tGo);
                  const aw = Math.abs(w1);
                  const ts = aw / aB;
                  let intT;
                  if (ts >= T) intT = wSgn * (aw * T * T / 2 - aB * T * T * T / 6);
                  else intT = wSgn * (aw * aw * aw / (3 * aB * aB) + (aw * aw / (2 * aB)) * (T - ts));
                  const sp = errM + _st.ebErateF * T + kappa * intT;
                  _st.ebPredErrM = sp;
                  if (T < EB_TGO_MIN_S) rcsDir = aw > EB_W_TOL ? -wSgn : 0;
                  else if (sp > EB_TOL_M) rcsDir = 1;
                  else if (sp < -EB_TOL_M) rcsDir = -1;
                  else rcsDir = aw > EB_W_TOL ? -wSgn : 0;
                }
                if (rcsDir !== 0) {
                  const res = rcsDir > 0 ? mxT.rp : mxT.rn;
                  if (res && res.duties) {
                    _send(Guidance.cmdRcsDuty(res.duties, idx));
                    _st.lastRcsTorque = rcsDir > 0 ? mxT.pos : -mxT.neg;
                  } else { rcsDir = 0; _rcsOff(); }
                } else _rcsOff();
              }
              if (rcsDir !== 0 && _st.ebRcsDir !== 0 && rcsDir !== _st.ebRcsDir) _st.ebFlips++;
              if (rcsDir !== 0) _st.ebRcsDir = rcsDir;
            } else _rcsOff();
            _st.ebRcsTorque = _st.lastRcsTorque;
            _st.ebRcsCmd = rcsDir;
            if (!active || !gimbals.length || !dNext || !dNext.massProps) {
              _send(Guidance.cmdSetGimbalRate(0));
            } else {
              const tauEnv = Number.isFinite(dNext.torqueEnvironmental) ? dNext.torqueEnvironmental : 0;
              const tauTarget = -tauEnv;
              const comX = dNext.massProps.comX, comY = dNext.massProps.comY;
              let A = 0, B = 0;
              gimbals.forEach(function (e) {
                const F = (e.massFlowRate || 0) * (e.Ve || 0);
                A += ((e.x || 0) - comX) * F;
                B += F;
              });
              B *= comY;
              const Ramp = Math.hypot(A, B);
              let gReqRad = 0;
              if (Ramp > 1) {
                const ratio = Math.max(-1, Math.min(1, tauTarget / Ramp));
                const phi = Math.atan2(A, B);
                const w1g = _wrapPi(Math.asin(ratio) - phi);
                const w2g = _wrapPi(Math.PI - Math.asin(ratio) - phi);
                gReqRad = Math.abs(w1g) <= Math.abs(w2g) ? w1g : w2g;
              }
              let gReqDeg = gReqRad * R2D;
              const gMax = gimbals[0].gimbalMaxDeg;
              const sat = Ramp <= 1 || Math.abs(tauTarget) > Ramp || Math.abs(gReqDeg) > gMax;
              if (Math.abs(gReqDeg) > gMax) gReqDeg = Math.sign(gReqDeg) * gMax;
              _st.ebGimbalReqDeg = gReqDeg;
              _st.ebGimbalDeg = gimbals[0].gimbalDeg || 0;
              _st.ebTauEnv = tauEnv;
              _st.ebTauAvail = Ramp;
              if (sat && !_st.ebGimbalSat)
                console.warn("[returnHomeV3] ENTRY_BURN gimbal SATURATED t=" + simT.toFixed(2));
              _st.ebGimbalSat = sat;
              const gimTarget = gimbals.every(function (e) { return e.isCenter; }) ? "center" : "all";
              _send(_gimbalCmdMsg(gReqDeg, gimbals[0], dt, gimTarget));
            }
            if (active && Math.round(simT * 80) % 80 === 0) {
              if (DEBUG_RTLS) console.log("[ENTRY_BURN-DBG] t=" + simT.toFixed(2) + " alt=" + altKm.toFixed(1) + "km" +
                " v=" + speedRelV.toFixed(1) + " Tgo=" + (tGo != null ? tGo.toFixed(1) : "n/a") + "s" +
                " err=" + (errM != null ? (errM / 1000).toFixed(3) : "n/a") + "km" +
                " edot=" + (_st.ebErateF != null ? Math.round(_st.ebErateF) : "n/a") + "m/s" +
                " kappa=" + (_st.ebKappa != null ? Math.round(_st.ebKappa) : "n/a") +
                " s=" + (_st.ebPredErrM != null ? Math.round(_st.ebPredErrM) : "n/a") + "m" +
                " rcs=" + (rcsDir > 0 ? "ACW" : rcsDir < 0 ? "CW" : "off") + " flips=" + _st.ebFlips +
                " alpha=" + (_st.ebAlphaDeg != null ? _st.ebAlphaDeg.toFixed(2) : "n/a") + "deg" +
                " w=" + (d.omega * R2D).toFixed(3) + "deg/s" +
                " g=" + (_st.ebGimbalDeg != null ? _st.ebGimbalDeg.toFixed(2) : "n/a") + "deg" +
                " sat=" + (_st.ebGimbalSat ? "YES" : "no") + " Q=" + (Number.isFinite(d.Q) ? Math.round(d.Q) : "n/a"));
            }
            if (_st.ebStage === "SPOOL" && mdotNow < 1) {
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _rcsOff();
              console.log("[returnHomeV3] ENTRY_BURN done t=" + simT.toFixed(2) + " v=" + speedRelV.toFixed(1) +
                " alt=" + altKm.toFixed(1) + "km impactErr=" + (errM != null ? (errM / 1000).toFixed(3) + "km" : "n/a") +
                " flips=" + _st.ebFlips);
              finished = true; break;
            }
            break;
          }

          // ==========================================================
          // ==========================================================
          // POST_ENTRY_STEER — FIRST EXPERIMENT: grid fins only, ramped max
          // ACW tilt to induce CW body rotation (nose east, lift west).
          // NO exit; phase holds so impact shift can be judged at landing.
                              case "POST_ENTRY_STEER": {
            const idx = _bodyIdx;
            if (Math.round(simT*80) === 471*80 || Math.round(simT*80) === 60*80) {
              snapshot.bodies.forEach(function(b, i) {
                const x = Derivation.derive(snapshot, i);
                if (!x) return;
                if (DEBUG_RTLS) console.log("[MASSCHK t="+simT.toFixed(1)+"] body"+i+" M="+Math.round(x.massProps.M)+
                  " payload="+Math.round(x.massProps.payloadMass||0)+
                  " comY="+x.massProps.comY.toFixed(1)+
                  " I="+Math.round(x.massProps.I)+
                  " fuel="+Math.round(b.fuelMass||0)+
                  " roles="+(b.members||[]).map(m=>m.stageRole||'-').join(',')+
                  " payloadId="+(b.payloadId||'null')+
                  " payloadReleased="+!!b.payloadReleased+
                  " payloadBody="+!!b.payloadBody);
              });
            }
            const body = snapshot.bodies[idx];
            if (!body) break;
            const env = Derivation.getEnv();
            const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
            const R2D = 180 / Math.PI, D2R = Math.PI / 180;
            const altKm = d.altitudeAGL / 1000;
            const omegaE = env.EARTH_OMEGA || 0;
            const Rm = env.EARTH_RADIUS;
            const M = d.massProps.M, I = d.massProps.I;
            if (!(M > 0) || !(I > 0)) break;

            if (!_st.pesInit) {
              _st.pesInit = true;
              _st.pesDone = false;
              _st.pesT0 = simT;
              _st.pesCmdC = 0;
              _st.pesSub = 'STEER';
              _st.pesAlignCmd = null;

              _st.pesPrevT = null;
              _st.pesPrevErr = null;
              _st.pesErateF = null;
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _rcsOff();
              _send(Guidance.cmdGridFinsDeploy(true));
              if (DEBUG_RTLS) console.log("[RTLS-VERMARK] passive-v1 phase=POST_ENTRY t="+simT.toFixed(2)+" PASSIVE-TEST-PRESENT");
              console.log("[returnHomeV3] POST_ENTRY_STEER (closed loop v4) start t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(1) + "km v=" + Math.hypot(d.relVx, d.relVy).toFixed(0) + "m/s" +
                " — FIN-ONLY (RCS disabled), first " + PES_VALIDATE_S + "s: NO commands (model validation)");
              try {
                const cT0 = Math.cos(d.theta), sT0 = Math.sin(d.theta);
                const rows = [-30, -10, 0, 10, 30].map(function (c) {
                  const g = Derivation.gridFinAero(snapshot, idx, null, c);
                  if (!g) return "c=" + c + ": n/a";
                  const fxb = g.Fx * cT0 + g.Fy * sT0;
                  const fyb = -g.Fx * sT0 + g.Fy * cT0;
                  return "c=" + c + ": Fxb=" + fxb.toFixed(0) + " Fyb=" + fyb.toFixed(0) + " tau=" + g.torque.toFixed(0);
                });
                if (DEBUG_RTLS) console.log("[PES-FIN-AERO] alpha=" + (Number.isFinite(d.alphaDeg) ? d.alphaDeg.toFixed(2) : "n/a") + "deg" +
                  " Q=" + (Number.isFinite(d.Q) ? Math.round(d.Q) : "n/a") +
                  " finCtrlNow=" + (d.gridFinControlUsed != null ? d.gridFinControlUsed.toFixed(1) : "n/a") + " | " + rows.join(" | "));
              } catch (e) { console.warn("[PES-FIN-AERO] failed: " + e); }
            }

            if (d.altitudeAGL < 50 || body.landed || body.crashed) {
              if (!_st.pesDone) {
                _st.pesDone = true;
                _rcsOff();
                console.log("[returnHomeV3] POST_ENTRY_STEER touchdown t=" + simT.toFixed(2) +
                  " vacImpactErr=" + (_st.pesVacErrM != null ? (_st.pesVacErrM / 1000).toFixed(3) + "km" : "n/a") +
                  " groundErr=" + (_st.pesGroundErrM != null ? (_st.pesGroundErrM / 1000).toFixed(3) + "km" : "n/a"));
              }
              break;
            }

            // Gimbal zeroing — drive any residual gimbal to 0 (unpowered coast)
            // Drive gimbal to ABSOLUTE ZERO (no threshold, no stop condition).
            // _gimbalCmdMsg(0, ...) = 2-tick Newton with brake guard → converges to exactly 0
            // in ~6 ticks from any starting angle, then idle (target=current → alpha=0).
            // Any residual is unfrozen — we keep commanding until PES ends, so it settles at 0.
            {
              const gimbals = (body.engines || []).filter(e => e.gimbal);
              if (gimbals.length) {
                const gTarget = gimbals.every(e => e.isCenter) ? "center" : "all";
                _send(_gimbalCmdMsg(0, gimbals[0], dt, gTarget));
              }
            }

            // Phase transition: POST_ENTRY_STEER → LANDING_BURN_ALIGN at LANDING_BURN_ALIGN_ALT_KM
            const padDbg = (_missionCtx && _missionCtx.targetPad) || null;
            const padEfDbg = (padDbg && Number.isFinite(padDbg.angleEf)) ? padDbg.angleEf : (env.LAUNCH_SITE_ANGLE_0 || 0);
            const phiNowDbg = Math.atan2(d.rx, d.ry) - (env.EARTH_OMEGA || 0) * simT;
            const gErrDbgKm = _wrapPi(phiNowDbg - padEfDbg) * env.EARTH_RADIUS / 1000;
            const impDbg = _bbImpact(d.rx, d.ry, d.vx, d.vy, simT, env.GM_EARTH, env.EARTH_RADIUS, env.EARTH_OMEGA);
            const vacErrDbgKm = impDbg ? (_wrapPi(impDbg.phiEf - padEfDbg) * env.EARTH_RADIUS / 1000) : null;
            const lbAlignAltKm = Number.isFinite(cfg.LANDING_BURN_ALIGN_ALT_KM) ? cfg.LANDING_BURN_ALIGN_ALT_KM : 5;
            if (altKm <= lbAlignAltKm) {
              console.log("[returnHomeV3] POST_ENTRY_STEER → LANDING_BURN_ALIGN t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(2) + "km" +
                " alpha=" + (Number.isFinite(d.alphaDeg) ? d.alphaDeg.toFixed(2) : "n/a") + "deg" +
                " w=" + (d.omega * R2D).toFixed(3) + "deg/s" +
                " finCmd=" + (d.gridFinControlUsed != null ? d.gridFinControlUsed.toFixed(1) : "n/a") +
                " vacErr=" + (vacErrDbgKm != null ? vacErrDbgKm.toFixed(3) + "km" : "n/a") +
                " groundErr=" + gErrDbgKm.toFixed(3) + "km");
              finished = true;
              break;
            }

            const cAct = Number.isFinite(d.gridFinControlUsed) ? d.gridFinControlUsed : null;
            if (cAct === null) {
              if (Math.round(simT * 16) % 400 === 0) console.warn("[POST_ENTRY] no grid-fin data");
              break;
            }

            const pad = (_missionCtx && _missionCtx.targetPad) || null;
            const padEf = (pad && Number.isFinite(pad.angleEf)) ? pad.angleEf : (env.LAUNCH_SITE_ANGLE_0 || 0);
            const imp0 = _bbImpact(d.rx, d.ry, d.vx, d.vy, simT, env.GM_EARTH, Rm, omegaE);
            if (!imp0) { _rcsOff(); break; }
            const errM = _wrapPi(imp0.phiEf - padEf) * Rm;
            const impX = _bbImpact(d.rx, d.ry, d.vx + 1, d.vy, simT, env.GM_EARTH, Rm, omegaE);
            const impY = _bbImpact(d.rx, d.ry, d.vx, d.vy + 1, simT, env.GM_EARTH, Rm, omegaE);
            const Sx = impX ? (_wrapPi(impX.phiEf - padEf) * Rm - errM) : 0;
            const Sy = impY ? (_wrapPi(impY.phiEf - padEf) * Rm - errM) : 0;
            _st.pesVacErrM = errM;
            const phiNow = Math.atan2(d.rx, d.ry) - omegaE * simT;
            _st.pesGroundErrM = _wrapPi(phiNow - padEf) * Rm;

            const dtS = (_st.pesPrevT !== null && simT > _st.pesPrevT) ? (simT - _st.pesPrevT) : dt;
            if (_st.pesPrevT !== null && _st.pesPrevErr !== null) {
              const eRaw = (errM - _st.pesPrevErr) / dtS;
              const ke = Math.min(1, dtS / 0.5);
              _st.pesErateF = (_st.pesErateF === null) ? eRaw : _st.pesErateF + ke * (eRaw - _st.pesErateF);
            }
            _st.pesPrevT = simT; _st.pesPrevErr = errM;

            const a0 = _pesAeroAccel(d, M);
            const edotPred = Sx * a0.ax + Sy * a0.ay;
            const edotDes = -errM / PES_TAU_E_S;

            let edotFD = null, edotBal = null;
            {
              const T = 1.0;
              const fd = function (ax, ay) {
                const gx = d.gVecX + ax, gy = d.gVecY + ay;
                const im = _bbImpact(d.rx + d.vx * T + 0.5 * gx * T * T, d.ry + d.vy * T + 0.5 * gy * T * T,
                  d.vx + gx * T, d.vy + gy * T, simT + T, env.GM_EARTH, Rm, omegaE);
                return im ? (_wrapPi(im.phiEf - padEf) * Rm - errM) / T : null;
              };
              edotFD = fd(a0.ax, a0.ay);
              edotBal = fd(0, 0);
            }

            _st.pesAlphaDeg = Number.isFinite(d.alphaDeg) ? d.alphaDeg : null;
            _st.pesOmegaDegS = d.omega * R2D;
            _st.pesQ = Number.isFinite(d.Q) ? d.Q : null;
            _st.pesEdotPredMps = edotPred;
            _st.pesEdotMeasMps = _st.pesErateF;
            _st.pesFinCtrlActDeg = cAct;

            // [PES-LOG] no-pause 0.5s logger t=470-500 (Claude diagnostic v2)
            { const L=_st.lg||(_st.lg={t:null,n:0,sAx:0,sAy:0});
              if (simT>=470 && simT<=500) {
                const a0l=_pesAeroAccel(d,M);
                L.sAx+=d.gVecX+a0l.ax; L.sAy+=d.gVecY+a0l.ay; L.n++;
                if (Math.round(simT*80)%40===0) {
                  if (L.t!==null && L.n>0) {
                    const D=simT-L.t, rx=(d.vx-L.vx)/D-L.sAx/L.n, ry=(d.vy-L.vy)/D-L.sAy/L.n;
                    const ct=Math.cos(d.theta), st=Math.sin(d.theta);
                    const sc=Derivation.gridFinAero(snapshot, idx, null, cAct);
                    if (DEBUG_RTLS) console.log("[PES-LOG] t="+simT.toFixed(1)+" Q="+Math.round(d.Q)+" a="+d.alphaDeg.toFixed(2)+
                      " c="+cAct.toFixed(1)+" w="+(d.omega*57.2958).toFixed(3)+"deg/s"+
                      " measT="+Math.round(I*(d.omega-L.w)/D)+
                      " finAct="+Math.round(d.gridFinTorque||0)+" finScan="+(sc?Math.round(sc.torque):"n/a")+
                      " H0="+Math.round((d.torqueDrag||0)+(d.torqueGravityGradient||0))+
                      " thr="+Math.round(d.thrustTotal||0)+" M="+Math.round(M)+" g="+d.gMag.toFixed(2)+
                      " accRes lat="+(rx*ct+ry*st).toFixed(2)+" ax="+(-rx*st+ry*ct).toFixed(2));
                  }
                  L.t=simT; L.vx=d.vx; L.vy=d.vy; L.w=d.omega; L.sAx=0; L.sAy=0; L.n=0;
                }
              } }

            if ((simT - _st.pesT0) < PES_VALIDATE_S) {
              _send(Guidance.cmdGridFinsControl(0));
              _rcsOff();
              _st.pesCtrlCmd = 0; _st.pesRcsTorque = 0;

              // [PES-VLEDGER] validate-window ledger (fin=0, RCS=off, clean comparison)
              {
                const mVal = I * (d.omega - (_st.vfPO != null ? _st.vfPO : d.omega)) / dt;
                _st.vfPO = d.omega;
                _st.vfM = (_st.vfM == null) ? mVal : _st.vfM + (dt / 0.5) * (mVal - _st.vfM);
                if (Math.round(simT * 80) % 80 === 0) {
                  const mdl = (d.gridFinTorque || 0) + (d.torqueDrag || 0) + (d.torqueGravityGradient || 0);
                  if (DEBUG_RTLS) console.log("[PES-VLEDGER] t=" + simT.toFixed(2) + " meas=" + Math.round(_st.vfM) +
                    " model=" + Math.round(mdl) + " err=" + Math.round(_st.vfM - mdl));
                }
              }

              if (Math.round(simT * 80) % 80 === 0) {
                if (DEBUG_RTLS) console.log("[POST_ENTRY-VALIDATE] t=" + simT.toFixed(2) + " alt=" + altKm.toFixed(1) + "km" +
                  " Q=" + (Number.isFinite(d.Q) ? Math.round(d.Q) : "n/a") + " alpha=" + d.alphaDeg.toFixed(2) + "deg" +
                  " edot meas/pred=" + (_st.pesErateF != null ? _st.pesErateF.toFixed(2) : "n/a") + "/" + edotPred.toFixed(2) + "m/s" +
                  " FD=" + (edotFD != null ? edotFD.toFixed(2) : "n/a") + " bal=" + (edotBal != null ? edotBal.toFixed(2) : "n/a") +
                  " S=(" + Sx.toFixed(1) + "," + Sy.toFixed(1) + ") a=(" + a0.ax.toFixed(3) + "," + a0.ay.toFixed(3) + ")m/s2" +
                  " hullLatF=" + Math.round(a0.fxb) + " finFxb=" +
                  Math.round((d.gridFinFx || 0) * Math.cos(d.theta) + (d.gridFinFy || 0) * Math.sin(d.theta)) +
                  " vacErr=" + (errM / 1000).toFixed(3) + "km");
              }
              break;
            }

            const rcsNow = Number.isFinite(_st.lastRcsTorque) ? _st.lastRcsTorque : 0;
            const alphaTot = d.alphaAng + ((d.gridFinTorque || 0) + rcsNow) / I;
            const sl = body.slosh || { offset: 0, velocity: 0 };
            const stateNext = {
              rx: d.rx + d.vx * dt, ry: d.ry + d.vy * dt,
              vx: d.vx + (d.gVecX + a0.ax) * dt, vy: d.vy + (d.gVecY + a0.ay) * dt,
              theta: d.theta + d.omega * dt + 0.5 * alphaTot * dt * dt,
              omega: d.omega + alphaTot * dt,
              slosh: { offset: (sl.offset || 0) + (sl.velocity || 0) * dt, velocity: sl.velocity || 0 },
            };
            const dNext = Derivation.deriveForState(snapshot, idx, stateNext);
            if (!dNext) { _rcsOff(); break; }
            const H0 = (dNext.torqueDrag || 0) + (dNext.torqueGravityGradient || 0);
            // Disturbance observer: dHat = filtered (meas - model) from ledger
            const dHat = (_st.pfMeasF != null && _st.pfModF != null)
              ? Math.max(-150000, Math.min(150000, _st.pfMeasF - _st.pfModF)) : 0;
            const H0e = H0 + dHat;

            // Fixed RCS CW setup (BR.lat + TL.lat, full duty) — used by feasibility AND command
            const bodyPods = body.pods || [];
            const topLpod = bodyPods.filter(function (p) { return p.side === 'L'; })
              .sort(function (a, b) { return (b.offsetFromStackBase || 0) - (a.offsetFromStackBase || 0); })[0];
            const botRpod = bodyPods.filter(function (p) { return p.side === 'R'; })
              .sort(function (a, b) { return (a.offsetFromStackBase || 0) - (b.offsetFromStackBase || 0); })[0];
            let rcsCwTorque = 0;
            let rcsPodThrust = 0;
            if (topLpod && botRpod) {
              const refM = body.members[topLpod.memberIdx];
              if (refM && refM.rcsThruster) {
                const refT = Derivation.getTypeById(refM.rcsThruster.thrusterTypeId);
                const veF = Derivation.typeParam(refT, 've');
                const mdotF = refM.rcsThruster.massFlowRate;
                if (Number.isFinite(veF) && Number.isFinite(mdotF)) {
                  rcsPodThrust = mdotF * veF;
                  rcsCwTorque = -(topLpod.offsetFromStackBase - botRpod.offsetFromStackBase) * rcsPodThrust;
                }
              }
            }
            const finT = function (c) {
              const g = Derivation.gridFinAero(snapshot, idx, stateNext, c);
              return g ? g.torque : 0;
            };
            const cList = [], tList = [];
            let loFin = Infinity, hiFin = -Infinity;
            for (let c = -PES_CTRL_CAP_DEG; c <= PES_CTRL_CAP_DEG + 1e-9; c += PES_FIN_STEP_DEG) {
              const t = finT(c);
              cList.push(c); tList.push(t);
              if (t < loFin) loFin = t;
              if (t > hiFin) hiFin = t;
            }
            const rcsMax = _pesRcsMax(snapshot, idx);

            // [PES-BOUND] 1Hz min-reachable-edot integral (instant-attitude optimistic bound)
            {
              const k80 = Math.round(simT * 80);
              if (simT >= 440 && simT <= 545 && k80 % 80 === 0) {
                let bestE = null;
                for (let k = -6; k <= 10; k += 2) {
                  const stBound = Object.assign({}, stateNext, { theta: d.theta + k * D2R });
                  const dkBound = Derivation.deriveForState(snapshot, idx, stBound);
                  if (!dkBound) continue;
                  const hkBound = (dkBound.torqueDrag || 0) + (dkBound.torqueGravityGradient || 0);
                  const hBound = _pesAeroAccel(Object.assign({}, dkBound, { gridFinFx: 0, gridFinFy: 0 }), M);
                  for (let cB = -PES_CTRL_CAP_DEG; cB <= PES_CTRL_CAP_DEG; cB += 2.5) {
                    const gB = Derivation.gridFinAero(snapshot, idx, stBound, cB);
                    if (!gB) continue;
                    const rB = hkBound + gB.torque;
                    if (rB < -PES_RCS_MARGIN * rcsMax.pos || rB > PES_RCS_MARGIN * rcsMax.neg) continue;
                    const eB = Sx * (hBound.ax + gB.Fx / M) + Sy * (hBound.ay + gB.Fy / M);
                    if (bestE === null || (errM >= 0 ? eB < bestE : eB > bestE)) bestE = eB;
                  }
                }
                if (!_st.bnd) _st.bnd = { e0: errM, cum: 0 };
                if (bestE !== null) _st.bnd.cum += bestE;
                if (DEBUG_RTLS) console.log("[PES-BOUND] t=" + simT.toFixed(0) + " err=" + errM.toFixed(0) +
                  " edotNow=" + edotPred.toFixed(1) +
                  " edotBest=" + (bestE === null ? "n/a" : bestE.toFixed(1)) +
                  " bound=" + Math.round(_st.bnd.e0 + _st.bnd.cum));
              }
            }
            const Ltot = loFin - PES_RCS_MARGIN * rcsMax.neg;
            const Utot = hiFin + PES_RCS_MARGIN * rcsMax.pos;

            const ds1 = Derivation.deriveForState(snapshot, idx, { theta: d.theta + D2R });
            let J = 0, dAdTh = 0, Jh = 0;
            if (ds1) {
              const a1 = _pesAeroAccel(ds1, M);
              J = (Sx * a1.ax + Sy * a1.ay) - edotPred;
              dAdTh = (Number.isFinite(ds1.alphaDeg) ? ds1.alphaDeg : d.alphaDeg) - d.alphaDeg;
              Jh = ((ds1.torqueDrag || 0) + (ds1.torqueGravityGradient || 0)) - ((d.torqueDrag || 0) + (d.torqueGravityGradient || 0));
            }
            let dthDeg = (Math.abs(J) > PES_J_MIN) ? (edotDes - edotPred) / J : 0;
            const dthWanted = dthDeg;
            let feasLo = -Infinity, feasHi = Infinity;
            if (Math.abs(Jh) > PES_JH_MIN) {
              const a = -Utot - H0e, b = -Ltot - H0e;
              if (Jh > 0) { feasLo = a / Jh; feasHi = b / Jh; } else { feasLo = b / Jh; feasHi = a / Jh; }
            }
            dthDeg = Math.max(feasLo, Math.min(feasHi, dthDeg));
            dthDeg = Math.max(-PES_DTH_MAX_DEG, Math.min(PES_DTH_MAX_DEG, dthDeg));
            let aStar = d.alphaDeg + dAdTh * dthDeg;
            if (Math.abs(aStar) > PES_ALPHA_MAX_DEG && Math.abs(dAdTh) > 0.05) {
              aStar = Math.sign(aStar) * PES_ALPHA_MAX_DEG;
              dthDeg = Math.max(-PES_DTH_MAX_DEG, Math.min(PES_DTH_MAX_DEG, (aStar - d.alphaDeg) / dAdTh));
            }
            const thetaStar = d.theta + dthDeg * D2R;

            const tauCmd = I * (-PES_KP * (dNext.theta - thetaStar) - PES_KD * dNext.omega);
            const tauNeed = tauCmd - H0e;

            let i0 = 0;
            for (let i = 0; i < cList.length; i++) if (Math.abs(cList[i]) < 1e-9) i0 = i;
            const dirF = (tauNeed >= tList[i0]) ? 1 : -1;
            let cStar = cList[i0];
            for (let i = i0; ; i += dirF) {
              const j = i + dirF;
              if (j < 0 || j >= cList.length ||
                  (dirF > 0 ? tList[j] <= tList[i] : tList[j] >= tList[i])) { cStar = cList[i]; break; }
              if ((tauNeed - tList[i]) * (tauNeed - tList[j]) <= 0) {
                cStar = cList[i] + (tauNeed - tList[i]) / (tList[j] - tList[i]) * (cList[j] - cList[i]);
                break;
              }
            }
            cStar = Math.max(-PES_CTRL_CAP_DEG, Math.min(PES_CTRL_CAP_DEG, cStar));
            _st.pesCmdC = cStar;
            _send(Guidance.cmdGridFinsControl(cStar));
            const maxStep = PES_FIN_RATE_DEGS * dt;
            const cNext = cAct + Math.max(-maxStep, Math.min(maxStep, cStar - cAct));
            const tauFinNext = finT(cNext);

            // ---- 5. RCS: lateral-only dynamic (no up/dn fires) ----
            const tauR = tauNeed - tauFinNext;
            let rcsAch = 0;
            if (Math.abs(tauR) > PES_RCS_DEADBAND_NM) {
              const res = _pesRcsLateralOnly(snapshot, idx, tauR);
              if (res && res.duties && Object.keys(res.duties).length) {
                _send(Guidance.cmdRcsDuty(res.duties, idx));
                rcsAch = _pesRcsAch(res);
              } else {
                _send(Guidance.cmdRcsDuty(null, idx));
              }
            } else {
              _send(Guidance.cmdRcsDuty(null, idx));
            }
            _st.lastRcsTorque = rcsAch;

            // [PES-LEDGER] torque ledger (Claude diagnostic)
            {
              const tauModel = tauFinNext + H0 + rcsAch;
              if (_st.pfPrevTau != null) {
                const meas = I * (d.omega - _st.pfPrevOmega) / dt;
                const k = Math.min(1, dt / 1.5);
                _st.pfMeasF = (_st.pfMeasF == null) ? meas : _st.pfMeasF + k * (meas - _st.pfMeasF);
                _st.pfModF = (_st.pfModF == null) ? _st.pfPrevTau : _st.pfModF + k * (_st.pfPrevTau - _st.pfModF);
              }
              _st.pfPrevTau = tauModel; _st.pfPrevOmega = d.omega;
              if (simT >= 440 && simT <= 530 && Math.round(simT * 80) % 160 === 0 && _st.pfMeasF != null)
                if (DEBUG_RTLS) console.log("[PES-LEDGER] t=" + simT.toFixed(2) + " alpha=" + d.alphaDeg.toFixed(2) +
                  " I=" + Math.round(I) + " H0=" + Math.round(H0) + " tauFin=" + Math.round(tauFinNext) +
                  " tauRcs=" + Math.round(rcsAch) + " model=" + Math.round(_st.pfModF) +
                  " meas=" + Math.round(_st.pfMeasF) + " err=" + Math.round(_st.pfMeasF - _st.pfModF) + " dHat=" + Math.round(dHat) +
                  " c act/cmd=" + cAct.toFixed(1) + "/" + cStar.toFixed(1));
            }

            // [PES-FIN] curve dump t=488..512 (Claude diagnostic)
            if (simT >= 488 && simT <= 512 && Math.round(simT * 80) % 160 === 0) {
              if (DEBUG_RTLS) console.log("[PES-FIN] t=" + simT.toFixed(2) + " alpha=" + d.alphaDeg.toFixed(2) +
                " w=" + (d.omega * R2D).toFixed(3) + " aAng=" + (d.alphaAng * R2D).toFixed(4) +
                " tauCmd=" + Math.round(tauCmd) + " H0=" + Math.round(H0) +
                " tauNeed=" + Math.round(tauNeed) + " tauFin=" + Math.round(tauFinNext) +
                " tauRcs=" + Math.round(rcsAch) + " c act/cmd=" + cAct.toFixed(1) + "/" + cStar.toFixed(1) +
                " feas[" + feasLo.toFixed(2) + "," + feasHi.toFixed(2) + "]" +
                " curve=" + cList.map(function (c, i) { return c + ":" + Math.round(tList[i] / 1000); }).join(" "));
            }

            _st.pesCtrlCmd = cStar;
            _st.pesRcsTorque = rcsAch;
            if (Math.round(simT * 80) % 160 === 0) {
              if (DEBUG_RTLS) console.log("[POST_ENTRY-DBG] t=" + simT.toFixed(2) + " alt=" + altKm.toFixed(1) + "km" +
                " v=" + Math.hypot(d.relVx, d.relVy).toFixed(0) + " Q=" + (Number.isFinite(d.Q) ? Math.round(d.Q) : "n/a") +
                " vacErr=" + (errM / 1000).toFixed(3) + "km groundErr=" + (_st.pesGroundErrM / 1000).toFixed(3) + "km" +
                " edot meas/pred/des=" + (_st.pesErateF != null ? _st.pesErateF.toFixed(1) : "n/a") + "/" +
                edotPred.toFixed(1) + "/" + edotDes.toFixed(1) + "m/s" +
                " FD=" + (edotFD != null ? edotFD.toFixed(2) : "n/a") + " bal=" + (edotBal != null ? edotBal.toFixed(2) : "n/a") +
                " J=" + J.toFixed(2) +
                " dth want/feas[" + feasLo.toFixed(2) + "," + feasHi.toFixed(2) + "]/used=" + dthWanted.toFixed(2) + "/" + dthDeg.toFixed(2) + "deg" +
                " alpha=" + d.alphaDeg.toFixed(2) + "→" + aStar.toFixed(2) + "deg w=" + (d.omega * R2D).toFixed(3) + "deg/s" +
                " fin act/cmd=" + cAct.toFixed(1) + "/" + cStar.toFixed(1) +
                " auth[" + Math.round(Ltot) + "," + Math.round(Utot) + "] H0=" + Math.round(H0) +
                " tauNeed=" + Math.round(tauNeed) + " tauFin=" + Math.round(tauFinNext) + " tauRcs=" + Math.round(rcsAch) +
                " hullLatF=" + Math.round(a0.fxb));
            }
            break;
          }

          // ==========================================================
          case "LANDING_BURN_ALIGN": {
            const idx = _bodyIdx;
            const body = snapshot.bodies[idx];
            if (!body) break;
            const env = Derivation.getEnv();
            const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
            const R2D = 180 / Math.PI;
            const altKm = d.altitudeAGL / 1000;
            _st.lastAltKm = altKm;
            const lbBurnAltKm = Number.isFinite(cfg.LANDING_BURN_ALT_KM) ? cfg.LANDING_BURN_ALT_KM : 2;

            if (!_st.lbaInit) {
              _st.lbaInit = true;
              _st.lbaAlignStartT = simT;
              _st.lbaFinCmd = (d.gridFinControlUsed != null) ? d.gridFinControlUsed : 0;
              _st.lbaGimbalZeroDone = false;
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdRcsDuty(null, idx));
              _st.lastRcsTorque = 0;
              console.log("[returnHomeV3] LANDING_BURN_ALIGN start t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(2) + "km finCmd=" + _st.lbaFinCmd.toFixed(1) +
                " alpha=" + (Number.isFinite(d.alphaDeg) ? d.alphaDeg.toFixed(2) : "n/a") + "deg" +
                " w=" + (d.omega * R2D).toFixed(3) + "deg/s — fin ramp to 0, coast to equilibrium");
            }

            if (!_st.lbaGimbalZeroDone) {
              const gimbalsLBA = (body.engines || []).filter(e => e.gimbal);
              if (gimbalsLBA.length) {
                const gTarget = gimbalsLBA.every(e => e.isCenter) ? "center" : "all";
                _send(_gimbalCmdMsg(0, gimbalsLBA[0], dt, gTarget));
              } else {
                _st.lbaGimbalZeroDone = true;
              }
            }

            if (altKm <= lbBurnAltKm) {
              _send(Guidance.cmdGridFinsControl(0));
              _send(Guidance.cmdRcsDuty(null, idx));
              _send(Guidance.cmdSetGimbalRate(0));
              console.log("[returnHomeV3] LANDING_BURN_ALIGN → LANDING_BURN trigger t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(2) + "km" +
                " alpha=" + (Number.isFinite(d.alphaDeg) ? d.alphaDeg.toFixed(2) : "n/a") + "deg" +
                " w=" + (d.omega * R2D).toFixed(3) + "deg/s" +
                " finCmd=" + (d.gridFinControlUsed != null ? d.gridFinControlUsed.toFixed(2) : "n/a"));
              finished = true;
              break;
            }

            const rampStep = (Number.isFinite(cfg.POST_ENTRY_GRIDFIN_RAMP_DEG_S) ? cfg.POST_ENTRY_GRIDFIN_RAMP_DEG_S : 3) * dt;
            if (_st.lbaFinCmd > 0) _st.lbaFinCmd = Math.max(0, _st.lbaFinCmd - rampStep);
            else if (_st.lbaFinCmd < 0) _st.lbaFinCmd = Math.min(0, _st.lbaFinCmd + rampStep);
            _send(Guidance.cmdGridFinsControl(_st.lbaFinCmd));
            _rcsOff();
            _st.lastRcsTorque = 0;

            if (DEBUG_RTLS && Math.round(simT * 80) % 160 === 0) {
              console.log("[LANDING_BURN_ALIGN] t=" + simT.toFixed(2) +
                " alt=" + altKm.toFixed(2) + "km" +
                " finCmd=" + _st.lbaFinCmd.toFixed(2) +
                " finAct=" + (d.gridFinControlUsed != null ? d.gridFinControlUsed.toFixed(2) : "n/a") +
                " alpha=" + (Number.isFinite(d.alphaDeg) ? d.alphaDeg.toFixed(2) : "n/a") + "deg" +
                " w=" + (d.omega * R2D).toFixed(3) + "deg/s");
            }
            break;
          }

                    case "LANDING_BURN": {
            const idx = _bodyIdx;
            const body = snapshot.bodies[idx];
            if (!body) break;
            const env = Derivation.getEnv();
            const dt = env && Number.isFinite(env.DT) ? env.DT : 1 / 80;
            const R2D = 180 / Math.PI;
            const M = d.massProps.M, I = d.massProps.I;
            if (!(M > 0) || !(I > 0)) break;
            const Rm = env.EARTH_RADIUS;
            const omegaE = env.EARTH_OMEGA || 0;
            const pad = (_missionCtx && _missionCtx.targetPad) || null;
            const padEf = (pad && Number.isFinite(pad.angleEf)) ? pad.angleEf : (env.LAUNCH_SITE_ANGLE_0 || 0);

            const rNow = Math.hypot(d.rx, d.ry);
            const uxN = rNow > 0 ? d.rx / rNow : 1;
            const uyN = rNow > 0 ? d.ry / rNow : 0;
            const localVert = Math.atan2(-d.rx, d.ry);
            const thetaLocalDeg = _wrapPi(d.theta - localVert) * R2D;
            const vRadial = d.vx * uxN + d.vy * uyN;
            const vTangInertial = d.vx * uyN - d.vy * uxN;
            const vTangGround = vTangInertial - omegaE * rNow;

            if (!_st.lbInit) {
              _st.lbInit = true;
              _st.lbT0 = simT;
              _st.lbDone = false;
              _st.lbLastLog = 0;
              _st.lbThrCmd = null;
              _st.lbGimbalCmd = 0;
              _st.lbFinCmd = 0;
              _st.lbSpooled = false;
              _st.lbSpoolT = null;
              _st.lbAlignStartT = null;
              _st.lbThDes = null;
              _st.lbProf = null;
              _st.lbReplanT = -1e9;
              _st.lbGPrev = null;
              _st.lbGDot = 0;
              _st.lbLegsDeployed = false;
              _st.lbLimp = false; _st.lbSatT0 = null;
              _st.lbContactFired = false; _st.lbContactTime = 0; _st.lbLastCutLog = 0; _st.tcLogged = false;
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _send(Guidance.cmdRcsDuty(null, idx));
              const vGroundMag = Math.hypot(vRadial, vTangGround);
              console.log("[returnHomeV3] LANDING_BURN start t=" + simT.toFixed(2) +
                " alt=" + (d.altitudeAGL / 1000).toFixed(2) + "km" +
                " vGround=" + vGroundMag.toFixed(0) + "m/s" +
                " (vRad=" + vRadial.toFixed(1) + " vTangGround=" + vTangGround.toFixed(1) + ")" +
                " — SLAM v6 (zero-effort-to-go vertical law + authority-aware lateral cascade + fin assist) → TOUCHDOWN");
            }

            const hAGL = d.altitudeAGL;
            const phiNow = Math.atan2(d.rx, d.ry) - omegaE * simT;
            const xFromPadM = _wrapPi(phiNow - padEf) * Rm;

            const cosT = Math.cos(d.theta), sinT = Math.sin(d.theta);
            const thrIx = d.thrustBodyX * cosT - d.thrustBodyY * sinT;
            const thrIy = d.thrustBodyX * sinT + d.thrustBodyY * cosT;
            const thrustCur = d.thrustTotal || 0;
            const gimbals = (body.engines || []).filter(e => e.gimbal);
            const gimbalCur = gimbals.length ? (gimbals[0].gimbalDeg || 0) : 0;

            const lbToks = _ebTokens(cfg.LANDING_BURN_ENGINES, "C");
            const lbEng = (body.engines || []).filter(e => _bbInSet(e, lbToks));
            const gimbalsLB = (body.engines || []).filter(e => e.gimbal);
            if (!lbEng.length) {
              if (DEBUG_RTLS) console.warn("[returnHomeV3] LANDING_BURN: no engine matches LANDING_BURN_ENGINES='" + cfg.LANDING_BURN_ENGINES + "'");
              break;
            }

            if (!_st.lbSpooled) {
              if (gimbalsLB.length) {
                const curG = gimbalsLB[0].gimbalDeg || 0;
                const rateZero = -curG / dt;
                const maxR = gimbalsLB[0].gimbalRateDegS || 40;
                _send(Guidance.cmdSetGimbalRate(Math.max(-maxR, Math.min(maxR, rateZero)), "center"));
              }
              _bbThrottle(lbEng, Infinity);
              _st.lbThrCmd = lbEng.length ? (lbEng[0].maxMassFlowRate || 0) : 0;
              let allFull = true;
              for (const e of lbEng) {
                const mx = e.maxMassFlowRate || 0;
                const cu = e.massFlowRate || 0;
                if (mx > 0 && cu < mx * 0.99) { allFull = false; break; }
              }
              if (allFull) {
                _st.lbSpooled = true;
                _st.lbSpoolT = simT - _st.lbT0;
                _st.lbAlignStartT = simT;
                if (DEBUG_RTLS) console.log("[LANDING_BURN-SPOOLED] t=" + simT.toFixed(2) +
                  " h=" + (hAGL / 1000).toFixed(3) + "km" +
                  " vy=" + vRadial.toFixed(2) + " vx=" + vTangGround.toFixed(2) +
                  " theta=" + thetaLocalDeg.toFixed(2) + "deg w=" + (d.omega * R2D).toFixed(3) +
                  " x=" + xFromPadM.toFixed(1) + "m spoolT=" + _st.lbSpoolT.toFixed(2) + "s — SLAM armed");
              }
              break;
            }

            // ================================================================
            // constants
            // ================================================================
            const _cfgN = function (k, def) { return Number.isFinite(cfg[k]) ? cfg[k] : def; };
            const V_TD_MIN = _cfgN("LANDING_BURN_V_TD", 0.4);   // v8: floor; adaptive V_TD computed after Fmin
            const H_FLOOR = _cfgN("LANDING_BURN_H_FLOOR_M", 0.1);
            const H_OFF = _cfgN("LANDING_BURN_H_OFFSET_M", 0);
      const LH_OFF = _cfgN("LANDING_HEIGHT_OFFSET_M", 0);   // additional target clearance on top of leg-tip extension
            const H_CUT = _cfgN("LANDING_BURN_H_CUT_M", 0);
            const H_STALL = _cfgN("LANDING_BURN_H_STALL_M", 0.5);
            const THR_LATE = _cfgN("LANDING_BURN_THR_LATE", 0.6);
            const LB_KN = _cfgN("LANDING_BURN_KN", 2.0);            // vertical: gain on (aNeed - aRef); >1 => stable to ground
            const LB_REPLAN_S = _cfgN("LANDING_BURN_REPLAN_S", 1.0);      // rollout / log refresh period
            const LB_PROF_DT = _cfgN("LANDING_BURN_PROF_DT", 0.05);      // rollout step
            const LB_FIN_SHARE = _cfgN("LANDING_BURN_FIN_SHARE", 0.4);     // gimbal keeps this fraction of its range, rest -> fins
            const LB_FIN_RATE = _cfgN("LANDING_BURN_FIN_RATE", 40);       // deg/s
            const LB_FIN_CAP = _cfgN("LANDING_BURN_FIN_CAP", 30);        // deg
            // lateral (v6): authority-aware cascade  z-loop -> theta_des -> attitude PD -> gimbal/fins
            const LB_KZ = _cfgN("LANDING_BURN_KZ", 0.1);            // 1/s   position pull on z (reference speed = KZ*|z|, bounded below)
            const LB_KV = _cfgN("LANDING_BURN_KV", 0.5);            // 1/s   velocity loop on zd
            const LB_VLIM = _cfgN("LANDING_BURN_VLIM", 2.0);          // m/s   max lateral reference speed
            const LB_VH = _cfgN("LANDING_BURN_VH", 0.03);           // 1/s   reference speed also <= VH*h + 0.1  (-> 0 at ground)
            const LB_ABRK = _cfgN("LANDING_BURN_ABRK", 0.3);          // fraction of the available lateral accel used for the braking-curve
            const LB_KTH = _cfgN("LANDING_BURN_KTH", 1.0);           // 1/s^2 attitude P
            const LB_KW = _cfgN("LANDING_BURN_KW", 1.6);            // 1/s   attitude D
            const LB_SLEW = _cfgN("LANDING_BURN_SLEW", 4.0);          // deg/s slew limit on theta_des
            const LB_CAP_MAX = _cfgN("LANDING_BURN_CAP_MAX", 10.0);      // deg   |theta_des| cap far from ground
            const LB_CAP_BASE = _cfgN("LANDING_BURN_CAP_BASE", 1.5);      // deg   cap at h=0
            const LB_CAP_H = _cfgN("LANDING_BURN_CAP_H", 0.04);        // deg/m cap growth with height
            const LB_MCAP = _cfgN("LANDING_BURN_MCAP", 0.8);          // fraction of soft-gimbal torque the hold-angle may need
            const LB_GFLOOR = _cfgN("LANDING_BURN_GFLOOR", 0.25);       // gNet floor (fraction of gEff) used for inversion
            const LB_NOAUTH = _cfgN("LANDING_BURN_NOAUTH", 0.12);       // gNet below this fraction of gEff => no lateral authority, hold weathervane angle

            const legExt_m = _slamLegTipExtension(body);
            // Pad height offset: if the target pad is elevated (e.g. ASDS
            // deck 2 m above sea level), the descent law must aim for
            // hEff = 0 at pad-surface + leg-tip, not sea level. Without
            // this, guidance drives the booster 2 m into the deck before
            // physics contact fires.
            // Pad height is subtracted unconditionally for the target pad.
            // Landing OFF-pad is a trajectory miss and SHOULD crash — the
            // controller aims for the intended pad surface regardless of
            // where the booster happens to be horizontally at each tick.
            // A conditional (horizontal-only-subtract) check would introduce
            // a discontinuity as the booster glides toward the pad during LB
            // (padHeightM jumps 0→2 mid-descent, controller spikes).
            const padHeightM = (_missionCtx && _missionCtx.targetPad &&
              Number.isFinite(_missionCtx.targetPad.heightM))
              ? _missionCtx.targetPad.heightM : 0;
            const hEff = hAGL - legExt_m - H_OFF - LH_OFF - padHeightM;
            const elapsedAlign = simT - _st.lbAlignStartT;

            // ---- Contact detection (fires ONCE, then holds for spool-down) ----
            if (!_st.lbContactFired && (body.landed || body.crashed || hEff <= H_CUT || (-vRadial < 0.15 && hEff < H_STALL))) {
              _st.lbContactFired = true;
              if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('TOUCHDOWN_CONTACT', undefined, { bodyIdx: _bodyIdx });
              _st.lbContactTime = simT;
              _st.lbLastCutLog = simT;
              _st.lbContactAltAGL = hAGL;
              _st.lbMinAltAGL = hAGL;
              _st.lbMaxAltSinceMin = hAGL;
              _st.lbVyMax = 0;
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _send(Guidance.cmdGridFinsControl(0));
              _rcsOff();
              console.log("[returnHomeV3] LANDING_BURN contact t=" + simT.toFixed(2) +
                " altitudeAGL=" + hAGL.toFixed(3) + "m hEff=" + hEff.toFixed(3) + "m" +
                " vy=" + vRadial.toFixed(3) + "m/s" +
                " x=" + xFromPadM.toFixed(3) + "m vx=" + vTangGround.toFixed(3) + "m/s" +
                " th=" + thetaLocalDeg.toFixed(3) + "deg w=" + ((d.omega - omegaE) * R2D).toFixed(4) + "deg/s" +
                " landed=" + (!!body.landed) + " crashed=" + (!!body.crashed) +
                " — HOLDING until engine spool-down");
            }

            // ---- Post-contact: hold zero, monitor engine spool-down ----
            if (_st.lbContactFired) {
              _send(Guidance.cmdSetAllThrottle(0));
              _send(Guidance.cmdSetGimbalRate(0));
              _send(Guidance.cmdGridFinsControl(0));
              _rcsOff();
              let mdotPost = 0, thrustPost = 0;
              (body.engines || []).forEach(e => {
                mdotPost += (e.massFlowRate || 0);
                thrustPost += (e.currentF || 0);
              });
              const elapsedContact = simT - (_st.lbContactTime || simT);
              // Hop tracker — per-tick min/max altitude, max upward velocity
              if (hAGL < _st.lbMinAltAGL) {
                _st.lbMinAltAGL = hAGL;
                _st.lbMaxAltSinceMin = hAGL;
              }
              if (hAGL > _st.lbMaxAltSinceMin) _st.lbMaxAltSinceMin = hAGL;
              if (vRadial > _st.lbVyMax) _st.lbVyMax = vRadial;
              // verbose POSTCUT logging removed — hop metrics reported at TOUCHDOWN_COMPLETE
              if (mdotPost < 1.0 || elapsedContact > 4.0) {
                console.log("[returnHomeV3] LANDING_BURN engines spooled down t=" + simT.toFixed(2) +
                  " mdot=" + mdotPost.toFixed(2) + "kg/s F=" + Math.round(thrustPost) + "N" +
                  " landed=" + (!!body.landed) + " crashed=" + (!!body.crashed) +
                  " elapsed=" + elapsedContact.toFixed(2) + "s — advancing to TOUCHDOWN_COMPLETE");
                finished = true;
                break;
              }
              break;
            }

            // ---- Legs deploy (once, below LANDING_BURN_LEGS_ALT_M AGL) ----
            if (!_st.lbLegsDeployed && hAGL <= _cfgN("LANDING_BURN_LEGS_ALT_M", 200)) {
              _st.lbLegsDeployed = true;
              if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('LEGS_DEPLOY', undefined, { bodyIdx: _bodyIdx });
              _send(Guidance.cmdLegs(true));
              console.log("[returnHomeV3] LANDING_BURN legs deploy t=" + simT.toFixed(2) + " alt=" + hAGL.toFixed(1) + "m");
            }

            // ---- Common quantities ----
            const aeroAcc = _pesAeroAccel(d, M);
            const comY = Math.max(d.massProps.comY || 0, 1);
            const comX = d.massProps.comX || 0;
            const gLoc = Number.isFinite(d.gMag) ? d.gMag : Math.hypot(d.gVecX, d.gVecY);
            const aeroUp = aeroAcc.ax * uxN + aeroAcc.ay * uyN;
            const thL = thetaLocalDeg / R2D;
            const wL = d.omega - omegaE;
            const Fnow = Math.max(thrustCur, 0.5 * M * gLoc);
            const gEff = Fnow / M;
            const ell = I / (comY * M);

            // d(gEff)/dt (filtered) — thrust is changing, z''' = -gEff*w - gEff'*theta
            const gDotRaw = (_st.lbGPrev != null) ? (gEff - _st.lbGPrev) / dt : 0;
            _st.lbGDot = (_st.lbGDot || 0) + Math.min(1, dt / 0.25) * (gDotRaw - (_st.lbGDot || 0));
            _st.lbGPrev = gEff;
            const gDot = _st.lbGDot;

            const axInF = d.gVecX + aeroAcc.ax + thrIx / M;
            const ayInF = d.gVecY + aeroAcc.ay + thrIy / M;
            const axTang = axInF * uyN - ayInF * uxN - 2 * omegaE * vRadial;
            const alphaTot = (d.alphaAng || 0) + (d.gridFinTorque || 0) / I;
            const zNow = xFromPadM - ell * thL;
            const zdNow = vTangGround - ell * wL;
            const z2Now = axTang - ell * alphaTot;
            const z3Now = -gEff * wL - gDot * thL;

            const refEng = lbEng[0];
            const ve = refEng.Ve || 3000;
            const maxMF = refEng.maxMassFlowRate || 300;
            const minMF = refEng.minMassFlowRate || 100;
            const Fmax = maxMF * ve * lbEng.length;
            if (!(Fmax > 0)) break;

            // ---- vertical law (v5) ----
            // aRef  = net decel when flying at throttle THR_LATE (thrust-only part + aero already helping)
            // aNeed = constant net decel that lands exactly at V_TD from here  ((v^2-V_TD^2)/(2h))
            // aReq  = aRef + KN*(aNeed - aRef)  -> above the curve: brakes hard, below: coasts at Fmin.
            // d(aNeed)/dt = (v/h)*(aNeed - a)  => with KN>1 the error shrinks like h^(KN-1): stable down to the ground.
            const cosTilt = Math.max(0.9, Math.cos(thL) * Math.cos(gimbalCur / R2D));
            const Fmin = minMF * ve * lbEng.length;

            // v8: adaptive V_TD. aMin = (Fmin - weight)/M. Bahut kam V_TD -> stall (vehicle ground se pehle ruk ke upar uthta hai).
            // Stopping distance at Fmin-coast >= MARGIN rakho: V_TD >= sqrt(2*aMin*MARGIN).
            const V_TD_MARGIN = _cfgN("LANDING_BURN_V_TD_MARGIN_M", 0.2);
            const V_TD_MAX = _cfgN("LANDING_BURN_V_TD_MAX", 1.5);
            const aMinFmin = Math.max(0, Fmin / M - gLoc);
            const V_TD = Math.min(V_TD_MAX, Math.max(V_TD_MIN, Math.sqrt(2 * aMinFmin * V_TD_MARGIN)));
            if (!Number.isFinite(_st.lbVtdLog) || Math.abs(V_TD - _st.lbVtdLog) > 0.05) {
              _st.lbVtdLog = V_TD;
              if (DEBUG_RTLS) console.log("[LB-VTD] t=" + simT.toFixed(2) + " V_TD=" + V_TD.toFixed(3) + " (aMin@Fmin=" + aMinFmin.toFixed(3) + " M=" + M.toFixed(0) + " Fmin=" + (Fmin / 1000).toFixed(0) + "kN margin=" + V_TD_MARGIN + "m floor=" + V_TD_MIN.toFixed(3) + ")");
            }
            // v7b: reference throttle height ke saath THR_LATE -> Fmin/Fmax tak girta hai
            const LB_H_BLEND = _cfgN("LANDING_BURN_H_BLEND", 8.0);
            const fMinFrac = Math.min(THR_LATE, minMF / maxMF);
            const thrLateAt = function (h) {
              const k = Math.max(0, Math.min(1, h / LB_H_BLEND));
              return fMinFrac + (THR_LATE - fMinFrac) * k;
            };
            const _lbRollout = function (h0, v0, m0, kA) {
              const PD = LB_PROF_DT;
              const P = { dt: PD, t: [], h: [], v: [], a: [], F: [], m: [] };
              let t = 0, h = h0, v = v0, m = m0;
              for (let n = 0; n < 2400; n++) {
                const aero = kA * v * v;
                const aRefP = Math.max(thrLateAt(h) * Fmax * cosTilt / m - gLoc + aero, 0);
                const aNeedP = (v * v - V_TD * V_TD) / (2 * Math.max(h, H_FLOOR));
                const aReqP = aRefP + LB_KN * (aNeedP - aRefP);
                let F = m * (aReqP + gLoc - aero) / cosTilt;
                F = Math.max(Fmin, Math.min(Fmax, F));
                const a = F * cosTilt / m - gLoc + aero;
                P.t.push(t); P.h.push(h); P.v.push(v); P.a.push(a); P.F.push(F); P.m.push(m);
                if (v <= V_TD || h <= 0) break;
                const vN = v - a * PD;
                h -= 0.5 * (v + vN) * PD;
                v = vN; m -= F / ve * PD; t += PD;
              }
              P.ip = 0; P.hEnd = h; P.vEnd = v; P.tEnd = t;
              return P;
            };

            // ================================================================
            // Rollout (only for tgo / predTD logging; not used by the controller)
            // ================================================================
            const vDown = -vRadial;
            let prof = _st.lbProf;
            const due = !prof || (simT - _st.lbReplanT >= LB_REPLAN_S && hEff > 20);
            if (due) {
              const vD0 = Math.max(vDown, V_TD + 0.1);
              const kA = Math.max(0, aeroUp) / Math.max(1, vD0 * vD0);
              prof = _lbRollout(Math.max(hEff, 1), vD0, M, kA);
              _st.lbProf = prof;
              _st.lbReplanT = simT;
              if (DEBUG_RTLS) console.log("[LB-REPLAN] t=" + simT.toFixed(2) + " e=" + elapsedAlign.toFixed(2) +
                " h=" + hEff.toFixed(1) + " vy=" + vRadial.toFixed(2) +
                " | rollout tgo=" + prof.tEnd.toFixed(1) + "s predTD h=" + prof.hEnd.toFixed(2) + " v=" + prof.vEnd.toFixed(2) +
                " | z=" + zNow.toFixed(2) + " zd=" + zdNow.toFixed(3) + " z2=" + z2Now.toFixed(4) +
                " ell=" + ell.toFixed(2) + " gEff=" + gEff.toFixed(2));
            }

            // ================================================================
            // Throttle: zero-effort-to-go law around the THR_LATE reference
            // ================================================================
            const hDen = Math.max(hEff, H_FLOOR);
            const vDownPos = Math.max(vDown, 0);   // rising != descending fast
            const aNeed = (vDownPos * vDownPos - V_TD * V_TD) / (2 * hDen);
            const aRef = thrLateAt(hEff) * Fmax * cosTilt / M - gLoc + aeroUp;   // unchanged (logging, vRefCurve)
            const aRefLaw = Math.max(aRef, 0);   // reference below hover must not be mirrored by KN
            const aReq = aRefLaw + LB_KN * (aNeed - aRefLaw);
            const vRefCurve = Math.sqrt(V_TD * V_TD + 2 * Math.max(aRef, 0) * hDen);
            const Fv = M * (aReq + gLoc - aeroUp) / cosTilt;
            let mdotCmd = Fv / ve / lbEng.length;
            let thrSat = false;
            if (mdotCmd > maxMF) { mdotCmd = maxMF; thrSat = true; }
            if (mdotCmd < minMF) { mdotCmd = minMF; thrSat = true; }
            _bbThrottle(lbEng, mdotCmd);
            _st.lbThrCmd = mdotCmd;
            const Fcmd = mdotCmd * ve * lbEng.length;
            _st.lbLastFyBody = Fcmd;

            // ================================================================
            // Lateral (v6): authority-aware cascade.
            //   z-loop (bounded reference speed) -> theta_des (within what gimbal can HOLD against hull torque)
            //   -> attitude PD (+ hull-torque feed-forward) -> gimbal first, fins take the excess.
            // Net lateral gain is probed from the real aero model each tick:
            //   dz2/dtheta = -(gEff - kq - S/(comY*M))   kq = d(aero lateral accel)/dtheta,  S = -d(hull torque)/dtheta
            // (the S term is the gimbal side-force needed to hold theta against the restoring hull torque).
            // ================================================================
            const envHull = (d.torqueDrag || 0) + (d.torqueGravityGradient || 0);
            const Fuse = 0.5 * (Fnow + Fcmd);
            const gimbalMax = gimbals.length ? (gimbals[0].gimbalMaxDeg || 8) : 8;
            const gimbalSoft = 0.9 * gimbalMax;
            const armG = comY * Fuse;

            // ---- probe: aero lateral gain + hull torque stiffness (one extra derive at theta+DTH) ----
            const DTH = 0.5 / R2D;
            let kq = 0, Sst = 0;
            const dkP = Derivation.deriveForState(snapshot, idx, { theta: d.theta + DTH });
            if (dkP) {
              const aP = _pesAeroAccel(dkP, M);
              const AtN = aeroAcc.ax * uyN - aeroAcc.ay * uxN;
              const AtP = aP.ax * uyN - aP.ay * uxN;
              const envP = (dkP.torqueDrag || 0) + (dkP.torqueGravityGradient || 0);
              const kqR = (AtP - AtN) / DTH, SR = -(envP - envHull) / DTH;
              if (Number.isFinite(kqR) && Number.isFinite(SR)) { kq = kqR; Sst = SR; }
            }
            const gRaw = gEff - kq - Sst / (comY * M);
            const gNet = Math.max(gRaw, LB_GFLOOR * gEff);
            const noAuth = gRaw < LB_NOAUTH * gEff;

            // ---- theta_des limits: cap near ground + what the gimbal can hold against hull torque ----
            const Mcap = armG * Math.sin(LB_MCAP * gimbalSoft / R2D);
            const Seff = Math.max(Sst, 2e4);
            const capRad = Math.min(LB_CAP_MAX, LB_CAP_BASE + LB_CAP_H * Math.max(hEff, 0)) / R2D;
            let thLo = Math.max(thL + (envHull - Mcap) / Seff, -capRad);
            let thHi = Math.min(thL + (envHull + Mcap) / Seff, capRad);
            if (thLo > thHi) { const mid = 0.5 * (thLo + thHi); thLo = mid; thHi = mid; }
            const thAuth = Math.min(capRad, Mcap / Seff);
            const aB = Math.max(0.02, LB_ABRK * gNet * thAuth);       // braking accel the z-loop may assume

            // ---- outer loop: bounded reference speed, velocity loop -> desired z'' ----
            const vRefMax = Math.min(LB_VLIM, LB_VH * Math.max(hEff, 0) + 0.1);
            const zdRef = -Math.sign(zNow) * Math.min(LB_KZ * Math.abs(zNow), vRefMax, Math.sqrt(2 * aB * Math.abs(zNow)));
            const aDes = LB_KV * (zdRef - zdNow);
            let thD;
            if (noAuth) thD = thL + envHull / Seff;                   // weathervane angle: zero hold torque
            else thD = thL + (z2Now - aDes) / gNet;                   // incremental inversion on measured z2
            thD = Math.max(thLo, Math.min(thHi, thD));
            if (!Number.isFinite(_st.lbThDes)) _st.lbThDes = thL;
            const slewMax = LB_SLEW / R2D * dt;
            _st.lbThDes += Math.max(-slewMax, Math.min(slewMax, thD - _st.lbThDes));
            _st.lbThDes = Math.max(thLo, Math.min(thHi, _st.lbThDes));
            const thDes = _st.lbThDes;

            // ---- inner loop: attitude PD -> torque -> gimbal/fin split ----
            const thddCmd = -LB_KTH * (thL - thDes) - LB_KW * wL;
            const Mact = I * thddCmd - envHull + comX * Fuse;     // = comY*Fx_body + tauFin

            // fin torque curve at current state (same inversion as PES)
            const finT = function (c) {
              const g = Derivation.gridFinAero(snapshot, idx, null, c);
              return g ? g.torque : 0;
            };
            const cAct = Number.isFinite(d.gridFinControlUsed) ? d.gridFinControlUsed : 0;
            const cList = [], tList = [];
            for (let c = -LB_FIN_CAP; c <= LB_FIN_CAP + 1e-9; c += 6) { cList.push(c); tList.push(finT(c)); }
            let iZ = 0;
            for (let i = 0; i < cList.length; i++) if (Math.abs(cList[i]) < 1e-9) iZ = i;
            const f0 = tList[iZ];
            const sinKeep = Math.sin(LB_FIN_SHARE * gimbalMax / R2D);
            const Mg0 = Mact - f0;                                  // gimbal moment needed if fins stay at 0
            let tauFinWant = f0;
            if (Math.abs(Mg0) > armG * sinKeep) tauFinWant = f0 + (Mg0 - Math.sign(Mg0) * armG * sinKeep);
            const dirF = (tauFinWant >= tList[iZ]) ? 1 : -1;
            let cStar = cList[iZ];
            for (let i = iZ; ; i += dirF) {
              const j = i + dirF;
              if (j < 0 || j >= cList.length ||
                  (dirF > 0 ? tList[j] <= tList[i] : tList[j] >= tList[i])) { cStar = cList[i]; break; }
              if ((tauFinWant - tList[i]) * (tauFinWant - tList[j]) <= 0) {
                cStar = cList[i] + (tauFinWant - tList[i]) / (tList[j] - tList[i]) * (cList[j] - cList[i]);
                break;
              }
            }
            cStar = Math.max(-LB_FIN_CAP, Math.min(LB_FIN_CAP, cStar));
            const maxStep = LB_FIN_RATE * dt;
            const cNext = cAct + Math.max(-maxStep, Math.min(maxStep, cStar - cAct));
            const tauFinNext = finT(cNext);
            _st.lbFinCmd = cStar;
            _send(Guidance.cmdGridFinsControl(cStar));

            const FxBody = (Mact - tauFinNext) / comY;
            let gimbalCmdDeg = Math.asin(Math.max(-1, Math.min(1, FxBody / Fuse))) * R2D;
            let gimbalSat = false;
            if (Math.abs(gimbalCmdDeg) > gimbalSoft) { gimbalCmdDeg = Math.sign(gimbalCmdDeg) * gimbalSoft; gimbalSat = true; }
            if (!Number.isFinite(_st.lbAlignDeltaMax)) _st.lbAlignDeltaMax = 0;
            _st.lbAlignDeltaMax = Math.max(_st.lbAlignDeltaMax, Math.abs(gimbalCmdDeg));
            _st.lbGimbalCmd = gimbalCmdDeg;
            if (gimbalsLB.length) {
              _send(_gimbalCmdMsg(gimbalCmdDeg, gimbalsLB[0], dt, "center"));
            }
            _rcsOff();

            // ---- Periodic log ----
            if (simT - _st.lbLastLog >= 0.5) {
              _st.lbLastLog = simT;
              if (DEBUG_RTLS) console.log("[LANDING_BURN-SLAM] t=" + simT.toFixed(2) + " e=" + elapsedAlign.toFixed(2) +
                " | th=" + thetaLocalDeg.toFixed(3) + " w=" + (wL * R2D).toFixed(3) +
                " x=" + xFromPadM.toFixed(2) + " vx=" + vTangGround.toFixed(2) +
                " | z=" + zNow.toFixed(2) + " zd=" + zdNow.toFixed(3) + " z2=" + z2Now.toFixed(4) +
                " zdRef=" + zdRef.toFixed(2) + " aDes=" + aDes.toFixed(3) +
                " | thDes=" + (thDes * R2D).toFixed(2) + " lim=[" + (thLo * R2D).toFixed(1) + "," + (thHi * R2D).toFixed(1) + "]" +
                " gRaw=" + gRaw.toFixed(2) + " gEff=" + gEff.toFixed(2) + " kq=" + kq.toFixed(2) +
                " S=" + Math.round(Sst) + (noAuth ? " [NO-AUTH]" : "") +
                " | h=" + hEff.toFixed(2) + " vy=" + vRadial.toFixed(2) + " vRef=" + (-vRefCurve).toFixed(2) +
                " aNeed=" + aNeed.toFixed(2) + " aRef=" + aRef.toFixed(2) + " aRefLaw=" + aRefLaw.toFixed(2) + " aReq=" + aReq.toFixed(2) + " F=" + Math.round(thrustCur) + " cmd=" + Math.round(Fcmd) +
                " thr=" + (100 * Fcmd / Fmax).toFixed(0) + "%" +
                " | dlt=" + gimbalCmdDeg.toFixed(2) + (gimbalSat ? " [SAT-GIM]" : "") + (thrSat ? " [SAT-THR]" : "") +
                " fin=" + cAct.toFixed(1) + "->" + cStar.toFixed(1) + " tauFin=" + Math.round(tauFinNext) +
                " envHull=" + Math.round(envHull));
            }

            if (!_st.lbDone && (hEff < -0.5 || (simT - _st.lbT0) > 90)) {
              _st.lbDone = true;
              console.log("[LANDING_BURN-DONE] t=" + simT.toFixed(2) + " elapsed=" + (simT - _st.lbT0).toFixed(2) + "s" +
                " x=" + xFromPadM.toFixed(2) + "m vx=" + vTangGround.toFixed(2) + " vy=" + vRadial.toFixed(2) +
                " th=" + thetaLocalDeg.toFixed(2) + "deg landed=" + (!!body.landed) + " crashed=" + (!!body.crashed));
            }
            break;
          }




                    // ==========================================================
                    case "TOUCHDOWN_COMPLETE": {
            const idx2 = _bodyIdx;
            const body2 = snapshot.bodies[idx2];
            if (!body2) break;
            _send(Guidance.cmdSetAllThrottle(0));
            _send(Guidance.cmdSetGimbalRate(0));
            _send(Guidance.cmdGridFinsControl(0));
            _rcsOff();
            if (!_st.tcLogged) {
              _st.tcLogged = true;
              if (typeof Guidance !== 'undefined' && Guidance.logEvent) Guidance.logEvent('TOUCHDOWN_COMPLETE', undefined, { bodyIdx: _bodyIdx });
              const env2 = Derivation.getEnv();
              const Rm2 = env2 ? env2.EARTH_RADIUS : 6371000;
              const rT = Math.hypot(body2.rx, body2.ry);
              const altT = rT - Rm2 - ((env2 && env2.LAUNCH_SITE_ALTITUDE) || 0);
              console.log("[returnHomeV3] TOUCHDOWN_COMPLETE t=" + simT.toFixed(2) +
                " altAGL=" + altT.toFixed(3) + "m" +
                " landed=" + (!!body2.landed) + " crashed=" + (!!body2.crashed) + " settled=" + (!!body2.settled) +
                " hop_mm=" + ((_st.lbMaxAltSinceMin - _st.lbMinAltAGL) * 1000).toFixed(4) +
                " sink_mm=" + ((_st.lbContactAltAGL - _st.lbMinAltAGL) * 1000).toFixed(2) +
                " vy_peak_mms=" + (_st.lbVyMax * 1000).toFixed(3));
            }
            finished = true;
            break;
          }

          default:
            break;
        }

        const i = PHASES.indexOf(_st.phase);
        let next = i >= 0 && i < PHASES.length - 1 ? PHASES[i + 1] : null;
        // ASDS mode: skip BOOSTBACK_BURN. Downrange velocity after
        // separation is acceptable — the droneship sits along the natural
        // impact trajectory, so no reverse-thrust burn is needed. FLIP
        // hands straight off to PRE_ENTRY_STEER.
        if (cfg.MISSION_TYPE === 'ASDS' && _st.phase === 'FLIP' && next === 'BOOSTBACK_BURN') {
          next = 'PRE_ENTRY_STEER';
        }

        if (finished) {
          _goto(next, simT, "done");
          return;
        }
        const tmo = cfg[TIMEOUT_KEY[_st.phase]];
        if (Number.isFinite(tmo) && simT - _st.phaseStart > tmo) {
          console.warn("[returnHomeV3] " + _st.phase + " timeout");
          _goto(next, simT, "timeout");
        }
      }

      return {
        start(constants, bodyIdx, missionCtx) {
          if (!constants) throw new Error("returnHomeV3.start: constants required");
          if (!Number.isInteger(bodyIdx))
            throw new Error("returnHomeV3.start: bodyIdx required");
          _constants = JSON.parse(JSON.stringify(constants));
          _bodyIdx = bodyIdx;
          _missionCtx = missionCtx || {};
          _done = false;
          _result = null;

          _st.init = false;
          _st.ticks = 0;
          _st.phase = "FLIP";
          _st.phaseStart = 0;
          _st.startSimTime = null;
          _st.phaseLog = {};
          _st.lastAltKm = 0;
          _st.lastRcsTorque = 0;
          _st.flipInit = false;
          _st.flipDir = 0;
          _st.flipEu = 0;
          _st.flipPrevRaw = 0;
          _st.flipPrevTgt = null;
          _st.flipPrevT = null;
          _st.flipMode = null;
          _st.flipErrDeg = null;
          _st.flipOmegaDegS = null;
          _st.flipTgtDeg = null;
          _st.bbInit = false;
          _st.bbSign = 0;
          _st.bbSpooled = false;
          _st.bbStage = null;
          _st.bbPrevTgt = null;
          _st.bbPrevT = null;
          _st.bbErrDeg = null;
          _st.bbImpactEfDeg = null;
          _st.bbTargetEfDeg = null;
          _st.bbThrFrac = null;
          _st.bbT0 = null;
          _st.preEntryInit = false;
          _st.preEntrySub = null;
          _st.preEntryAlignInit = false;
          _st.preEntryEu = 0;
          _st.preEntryPrevRaw = 0;
          _st.preEntryErrDeg = null;
          _st.preEntryOmegaDegS = null;
          _st.preEntryTgtDeg = null;
          _st.preEntryMode = null;
          _st.preEntryPrevTgt = null;
          _st.preEntryPrevT = null;
          _st.preEntryTargetTheta = null;
          _st.preEntryTargetTimeToAlign = null;
          _st.preEntryTargetValidAt = -1e9;
          _st.ebInit = false;
          _st.ebSpooled = false;
          _st.ebStage = null;
          _st.ebSpeedMs = null;
          _st.ebPrevTgt = null;
          _st.ebPrevT = null;
          _st.ebErrDeg = null;
          _st.ebAlphaDeg = null;
          _st.ebGimbalDeg = null;
          _st.ebGimbalReqDeg = null;
          _st.ebGimbalSat = false;
          _st.ebThrFrac = null;
          _st.ebTauEnv = null;
          _st.ebTauAvail = null;
          _st.ebImpactErrM = null;
          _st.ebRcsTorque = 0;
          _st.ebRcsDir = 0;
          _st.ebFlips = 0;
          _st.ebAlphaNextDeg = null;
          _st.ebSpoolT = null;
          _st.ebPrevV = null;
          _st.ebPrevErr = null;
          _st.ebVdotF = null;
          _st.ebErateF = null;
          _st.ebTgoS = null;
          _st.ebErateMps = null;
          _st.ebKappa = null;
          _st.ebPredErrM = null;
          _st.ebRcsCmd = 0;
          _st.pesInit = false;
          _st.pesSub = 'STEER';
          _st.pesAlignCmd = null;

          _st.pesT0 = 0;
          _st.lbInit = false;
          _st.lbT0 = null;
          _st.lbDone = false;
          _st.lbLastLog = 0;
          _st.lbThrCmd = null;
          _st.lbGimbalCmd = 0;
          _st.lbFinCmd = 0;
          _st.lbSpooled = false;
          _st.lbSpoolT = null;
          _st.lbAlignStartT = null;
          _st.lbPlan = null;
          _st.lbLegsDeployed = false;

          _st.lbLimp = false; _st.lbSatT0 = null;
          _st.lbContactFired = false; _st.lbContactTime = 0; _st.lbLastCutLog = 0; _st.tcLogged = false;
          _st.lbaInit = false;
          _st.lbaAlignStartT = null;
          _st.lbaFinCmd = null;
          _st.lbaGimbalZeroDone = false;
          _st.lbAlignDeltaMax = 0;
          _st.pfPrevTau = null;
          _st.lg = null;
          _st.vfPO = null;
          _st.vfM = null;
          _st.pfPrevOmega = null;
          _st.pfMeasF = null;
          _st.pfModF = null;
          _st.pesRcsLogged = false;
          _st.pesCtrlCmd = 0;
          _st.pesGroundErrM = null;
          _st.pesVacErrM = null;
          _st.pesAlphaDeg = null;
          _st.pesOmegaDegS = null;
          _st.pesQ = null;
          _st.pesDone = false;
          _st.pesCmdC = 0;
          _st.pesPrevT = null;
          _st.pesPrevErr = null;
          _st.pesErateF = null;
          _st.pesEdotPredMps = null;
          _st.pesEdotMeasMps = null;
          _st.pesRcsTorque = 0;
          _st.pesFinCtrlActDeg = null;
        },

        tick(snapshot) {
          if (_done) return;
          if (!snapshot || !snapshot.bodies || !snapshot.bodies[_bodyIdx]) return;
          _tick(snapshot);
        },

        stop() {
          _send(Guidance.cmdSetAllThrottle(0));
          _send(Guidance.cmdSetGimbalRate(0));
          _send(Guidance.cmdRcsDuty(null));
          _st.init = false;
          _done = false;
        },

        isDone() {
          return _done;
        },
        getResult() {
          return _result ? Object.assign({}, _result) : null;
        },
        getStatus() {
          return {
            phase: _done ? "DONE" : _st.phase,
            ticks: _st.ticks,
            altKm: _st.lastAltKm,
            phaseStart: _st.phaseStart,
            phaseLog: JSON.parse(JSON.stringify(_st.phaseLog)),
            flipMode: _st.flipMode,
            flipErrDeg: _st.flipErrDeg,
            flipOmegaDegS: _st.flipOmegaDegS,
            flipTgtDeg: _st.flipTgtDeg,
            flipDir: _st.flipDir,
            bbStage: _st.bbStage,
            bbErrDeg: _st.bbErrDeg,
            bbImpactEfDeg: _st.bbImpactEfDeg,
            bbTargetEfDeg: _st.bbTargetEfDeg,
            bbThrFrac: _st.bbThrFrac,
            preEntrySub: _st.preEntrySub,
            preEntryErrDeg: _st.preEntryErrDeg,
            preEntryOmegaDegS: _st.preEntryOmegaDegS,
            preEntryTgtDeg: _st.preEntryTgtDeg,
            preEntryMode: _st.preEntryMode,
            ebStage: _st.ebStage,
            ebSpeedMs: _st.ebSpeedMs,
            ebErrDeg: _st.ebErrDeg,
            ebAlphaDeg: _st.ebAlphaDeg,
            ebGimbalDeg: _st.ebGimbalDeg,
            ebGimbalReqDeg: _st.ebGimbalReqDeg,
            ebGimbalSat: _st.ebGimbalSat,
            ebThrFrac: _st.ebThrFrac,
            ebImpactErrM: _st.ebImpactErrM,
            ebRcsTorque: _st.ebRcsTorque,
            ebRcsDir: _st.ebRcsDir,
            ebFlips: _st.ebFlips,
            ebAlphaNextDeg: _st.ebAlphaNextDeg,
            ebTgoS: _st.ebTgoS,
            ebErateMps: _st.ebErateMps,
            ebKappa: _st.ebKappa,
            ebPredErrM: _st.ebPredErrM,
            ebRcsCmd: _st.ebRcsCmd,
            pesCtrlCmd: _st.pesCtrlCmd,
            pesGroundErrM: _st.pesGroundErrM,
            pesVacErrM: _st.pesVacErrM,
            pesAlphaDeg: _st.pesAlphaDeg,
            pesOmegaDegS: _st.pesOmegaDegS,
            pesQ: _st.pesQ,
            pesEdotPredMps: _st.pesEdotPredMps,
            pesEdotMeasMps: _st.pesEdotMeasMps,
            pesRcsTorque: _st.pesRcsTorque,
            pesFinCtrlActDeg: _st.pesFinCtrlActDeg,
            lbSpooled: !!_st.lbSpooled,
            lbAlignStartT: _st.lbAlignStartT,
            lbAlignDeltaMax: _st.lbAlignDeltaMax,
            lbLastFyBody: Number.isFinite(_st.lbLastFyBody) ? _st.lbLastFyBody : null,
            lbPlan: _st.lbPlan ? { T: _st.lbPlan.T, peakDeg: _st.lbPlan.peakDeg } : null,
            lbLegsDeployed: !!_st.lbLegsDeployed,
            rcsTorque: _st.lastRcsTorque,
          };
        },
        getBodyIdx() {
          return _bodyIdx;
        },
        getState() {
          return {
            bodyIdx: _bodyIdx,
            constants: _constants ? JSON.parse(JSON.stringify(_constants)) : null,
            missionCtx: _missionCtx ? JSON.parse(JSON.stringify(_missionCtx)) : null,
            done: _done,
            result: _result ? JSON.parse(JSON.stringify(_result)) : null,
            st: JSON.parse(JSON.stringify(_st)),
          };
        },
        setState(s, fns) {
          if (!s) return;
          _bodyIdx = Number.isInteger(s.bodyIdx) ? s.bodyIdx : null;
          _constants = s.constants ? JSON.parse(JSON.stringify(s.constants)) : null;
          _missionCtx = s.missionCtx ? JSON.parse(JSON.stringify(s.missionCtx)) : {};
          // handles with functions (pusher) come back from JSON as plain data: put the functions on again
          if (fns && fns.pusher && _missionCtx.pusher) Object.assign(_missionCtx.pusher, fns.pusher);
          _done = !!s.done;
          _result = s.result ? JSON.parse(JSON.stringify(s.result)) : null;
          if (s.st) Object.assign(_st, s.st);
        },
        getConstants() {
          return _constants ? JSON.parse(JSON.stringify(_constants)) : null;
        },
        setConstants(patch) {
          if (_constants && patch) Object.assign(_constants, patch);
        },
      };
    },
  },
};
