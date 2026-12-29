// Code2Video v3.0: Exact Integer-Frame Simple Temporal Network (STN) Solver.
// Grounded in Dechter-Meiri-Pearl (1991) & Buchanan-Zellweger Firefly (ACM MM 1992-93).
//
// Core mathematical guarantees:
// 1. Conjunctive difference constraints ONLY (l_ij <= t_j - t_i <= u_ij).
// 2. Integer-frame bound tightening BEFORE solving (ceil lower, floor upper) -> zero drift.
// 3. Exact minimal negative-cycle conflict extraction (IIS) when infeasible.
// 4. Exact integer optimal L1 point selection via totally unimodular dual min-cost circulation:
//    - Initial solve: min sum_k w_k |d_k - pref_k|
//    - Re-solve (incremental TTS/edit): min sum_i w_i |t_i - prev_i| (higher weight farther from edited beats)
// 5. Structured fixed-duration fallback chain (compress_pause -> rate<=1.12 -> allow_jl_cut -> shorten/drop non-P0).

const INF_COST = 1e12;
const INF_CAP = 1e9;
const EPS = 1e-9;

export function toIntLowerFrame(sec, fps) {
  if (!Number.isFinite(sec)) return -Infinity;
  return Math.ceil(sec * fps - EPS);
}

export function toIntUpperFrame(sec, fps) {
  if (!Number.isFinite(sec)) return Infinity;
  return Math.floor(sec * fps + EPS);
}

export function bpmBeatToFrame(beatIndex, bpm, fps, offsetSec = 0) {
  if (!Number.isFinite(beatIndex) || !Number.isFinite(bpm) || bpm <= 0) {
    throw new Error(`Invalid BPM beat parameters: beatIndex=${beatIndex}, bpm=${bpm}`);
  }
  const absSec = offsetSec + (beatIndex * 60) / bpm;
  return Math.round(absSec * fps);
}

/**
 * Create an empty STN builder with origin node `t0 = 0`.
 */
export function createStn(originId = 't0') {
  const nodeIndex = new Map();
  const nodeNames = [];
  const hardEdges = []; // { u, v, c, label, priority, softness, kind }
  const softTargets = []; // { a, b, pref, weight, label }

  function addNode(name) {
    if (!nodeIndex.has(name)) {
      nodeIndex.set(name, nodeNames.length);
      nodeNames.push(name);
    }
    return nodeIndex.get(name);
  }

  const originIdx = addNode(originId);

  /**
   * Add t_v - t_u <= c (integer c).
   */
  function addDiffUpper(uName, vName, c, meta = {}) {
    if (!Number.isFinite(c)) return;
    if (!Number.isInteger(c)) {
      throw new Error(`STN integer bound required for ${vName} - ${uName} <= ${c}`);
    }
    const u = addNode(uName);
    const v = addNode(vName);
    hardEdges.push({
      u,
      v,
      c,
      label: meta.label ?? `${vName} - ${uName} <= ${c}`,
      priority: meta.priority ?? 'P0',
      softness: Number.isFinite(meta.softness) ? meta.softness : 0, // higher = softer (first to relax)
      kind: meta.kind ?? 'constraint',
      beatId: meta.beatId ?? null,
    });
  }

  /**
   * Add l <= t_v - t_u <= u (integer bounds). Returns conflict object immediately if l > u.
   */
  function addInterval(uName, vName, l, u, meta = {}) {
    const low = l === undefined || l === null ? -Infinity : l;
    const high = u === undefined || u === null ? Infinity : u;
    if (Number.isFinite(low) && !Number.isInteger(low)) {
      throw new Error(`STN lower bound must be integer: ${low} (${meta.label ?? ''})`);
    }
    if (Number.isFinite(high) && !Number.isInteger(high)) {
      throw new Error(`STN upper bound must be integer: ${high} (${meta.label ?? ''})`);
    }
    if (Number.isFinite(low) && Number.isFinite(high) && low > high) {
      return {
        infeasible: true,
        code: 'C2V_STN_INT_INFEASIBLE',
        u: uName,
        v: vName,
        lower: low,
        upper: high,
        label: meta.label ?? `${vName} - ${uName} in [${low}, ${high}]`,
        priority: meta.priority ?? 'P0',
        softness: meta.softness ?? 0,
        beatId: meta.beatId ?? null,
      };
    }
    if (Number.isFinite(high)) {
      addDiffUpper(uName, vName, high, {
        ...meta,
        label: `${meta.label ?? `${vName} - ${uName}`} <= ${high}`,
      });
    }
    if (Number.isFinite(low)) {
      addDiffUpper(vName, uName, -low, {
        ...meta,
        label: `${meta.label ?? `${vName} - ${uName}`} >= ${low}`,
      });
    }
    return { infeasible: false };
  }

  /**
   * Pin node to exact integer frame: t_v - t0 = frame.
   */
  function addPin(vName, frame, meta = {}) {
    return addInterval(originId, vName, frame, frame, { priority: 'P0', softness: 0, ...meta });
  }

  /**
   * Add L1 soft objective term: weight * | (t_b - t_a) - pref |.
   * Weight must be a positive integer (1..1000).
   */
  function addSoftTarget(aName, bName, pref, weight = 1, label = '') {
    if (!Number.isInteger(pref)) {
      throw new Error(`Soft target pref must be integer frame: ${pref}`);
    }
    const w = Math.max(1, Math.min(1000, Math.round(weight)));
    const a = addNode(aName);
    const b = addNode(bName);
    softTargets.push({ a, b, pref, weight: w, label: label || `|(${bName}-${aName})-${pref}|` });
  }

  /**
   * Check hard-constraint feasibility via Bellman-Ford and extract exact minimal negative cycle if infeasible.
   */
  function checkFeasibility() {
    const n = nodeNames.length;
    const dist = new Float64Array(n); // initialized to 0 -> detects negative cycles in ALL components
    const parentNode = new Int32Array(n).fill(-1);
    const parentEdge = new Int32Array(n).fill(-1);
    let lastUpdated = -1;

    for (let iter = 0; iter < n; iter++) {
      lastUpdated = -1;
      for (let ei = 0; ei < hardEdges.length; ei++) {
        const e = hardEdges[ei];
        const nd = dist[e.u] + e.c;
        if (nd < dist[e.v]) {
          dist[e.v] = nd;
          parentNode[e.v] = e.u;
          parentEdge[e.v] = ei;
          lastUpdated = e.v;
        }
      }
      if (lastUpdated === -1) break;
    }

    if (lastUpdated !== -1) {
      // Walk back n steps to guarantee we are on the negative cycle
      let cur = lastUpdated;
      for (let i = 0; i < n; i++) cur = parentNode[cur];
      const cycleStart = cur;
      const cycleEdges = [];
      let sumWeight = 0;
      const seen = new Set();
      while (true) {
        const ei = parentEdge[cur];
        if (ei < 0 || seen.has(cur)) break;
        seen.add(cur);
        const edge = hardEdges[ei];
        cycleEdges.push({
          from: nodeNames[edge.u],
          to: nodeNames[edge.v],
          bound: edge.c,
          label: edge.label,
          priority: edge.priority,
          softness: edge.softness,
          kind: edge.kind,
          beatId: edge.beatId,
        });
        sumWeight += edge.c;
        cur = parentNode[cur];
        if (cur === cycleStart) break;
      }
      cycleEdges.reverse();
      const rankedRelax = [...cycleEdges].sort((a, b) => b.softness - a.softness);
      return {
        feasible: false,
        deficitFrames: Math.abs(sumWeight),
        conflictCycle: cycleEdges,
        relaxationOrder: rankedRelax,
        summary: `STN infeasible by ${Math.abs(sumWeight)} frame(s); softest conflicting constraints: ${rankedRelax
          .slice(0, 3)
          .map(e => e.label)
          .join(' ; ')}`,
      };
    }

    return { feasible: true, dist };
  }

  /**
   * Solve for exact integer L1-optimal timestamps via TU dual min-cost circulation (negative-cycle canceling).
   */
  function solve({ maxCycles = 50000 } = {}) {
    const feas = checkFeasibility();
    if (!feas.feasible) {
      return {
        ok: false,
        code: 'C2V_STN_INFEASIBLE',
        deficitFrames: feas.deficitFrames,
        conflictCycle: feas.conflictCycle,
        relaxationOrder: feas.relaxationOrder,
        summary: feas.summary,
      };
    }

    const n = nodeNames.length;
    // Build residual graph for dual min-cost circulation:
    // Hard arc t_v - t_u <= c   --> (u -> v, cost: +c, cap: INF_CAP)
    // Soft w*|t_b - t_a - p|    --> (a -> b, cost: +p, cap: w) and (b -> a, cost: -p, cap: w)
    const adj = Array.from({ length: n }, () => []);
    const allEdges = [];

    function addArc(u, v, cost, cap) {
      const fwdIdx = allEdges.length;
      const revIdx = fwdIdx + 1;
      const fwd = { u, v, cost, cap, rev: revIdx };
      const rev = { u: v, v: u, cost: -cost, cap: 0, rev: fwdIdx };
      allEdges.push(fwd, rev);
      adj[u].push(fwdIdx);
      adj[v].push(revIdx);
    }

    for (const e of hardEdges) {
      addArc(e.u, e.v, e.c, INF_CAP);
    }
    for (const s of softTargets) {
      addArc(s.a, s.b, s.pref, s.weight);
      addArc(s.b, s.a, -s.pref, s.weight);
    }

    // Negative-cycle canceling using Bellman-Ford on residual arcs
    let canceled = 0;
    const dist = new Float64Array(n);
    const parentNode = new Int32Array(n);
    const parentArc = new Int32Array(n);

    while (canceled < maxCycles) {
      dist.fill(0);
      parentNode.fill(-1);
      parentArc.fill(-1);
      let negNode = -1;

      for (let iter = 0; iter < n; iter++) {
        negNode = -1;
        for (let ei = 0; ei < allEdges.length; ei++) {
          const e = allEdges[ei];
          if (e.cap <= 0) continue;
          const nd = dist[e.u] + e.cost;
          if (nd < dist[e.v]) {
            dist[e.v] = nd;
            parentNode[e.v] = e.u;
            parentArc[e.v] = ei;
            negNode = e.v;
          }
        }
        if (negNode === -1) break;
      }

      if (negNode === -1) break; // Optimal circulation reached!

      // Trace back into simple negative cycle
      let cur = negNode;
      for (let i = 0; i < n; i++) cur = parentNode[cur];
      const start = cur;
      const cycleArcs = [];
      let bottleneck = INF_CAP;
      const visited = new Set();
      while (true) {
        const ai = parentArc[cur];
        if (ai < 0 || visited.has(cur)) break;
        visited.add(cur);
        cycleArcs.push(ai);
        if (allEdges[ai].cap < bottleneck) bottleneck = allEdges[ai].cap;
        cur = parentNode[cur];
        if (cur === start) break;
      }
      if (!cycleArcs.length || bottleneck <= 0 || bottleneck >= INF_CAP) {
        // Guard against numerical anomaly (should never happen since hard graph is feasible)
        break;
      }
      for (const ai of cycleArcs) {
        allEdges[ai].cap -= bottleneck;
        allEdges[allEdges[ai].rev].cap += bottleneck;
      }
      canceled++;
    }

    if (canceled >= maxCycles) {
      return {
        ok: false,
        code: 'C2V_STN_MAX_CYCLES',
        summary: `STN dual min-cost circulation exceeded maxCycles=${maxCycles}`,
      };
    }

    // Extract exact optimal integer potentials from residual graph (zero negative cycles)
    const pot = new Float64Array(n);
    for (let iter = 0; iter < n; iter++) {
      let changed = false;
      for (let ei = 0; ei < allEdges.length; ei++) {
        const e = allEdges[ei];
        if (e.cap <= 0) continue;
        const nd = pot[e.u] + e.cost;
        if (nd < pot[e.v]) {
          pot[e.v] = nd;
          changed = true;
        }
      }
      if (!changed) break;
    }

    const base = pot[originIdx];
    const times = {};
    for (let i = 0; i < n; i++) {
      const val = Math.round(pot[i] - base);
      times[nodeNames[i]] = val;
    }

    // Deterministic verification of EVERY hard constraint
    for (const e of hardEdges) {
      const diff = times[nodeNames[e.v]] - times[nodeNames[e.u]];
      if (diff > e.c) {
        throw new Error(
          `STN post-solve invariant violation: ${nodeNames[e.v]} - ${nodeNames[e.u]} = ${diff} > ${e.c} (${e.label})`
        );
      }
    }

    let l1Objective = 0;
    for (const s of softTargets) {
      const d = times[nodeNames[s.b]] - times[nodeNames[s.a]];
      l1Objective += s.weight * Math.abs(d - s.pref);
    }

    return {
      ok: true,
      times,
      l1Objective,
      cyclesCanceled: canceled,
      nodeCount: n,
      hardConstraintCount: hardEdges.length,
      softTargetCount: softTargets.length,
    };
  }

  return {
    addNode,
    addDiffUpper,
    addInterval,
    addPin,
    addSoftTarget,
    checkFeasibility,
    solve,
  };
}

/**
 * Single shared overlap clamping function used identically by plan validation,
 * STN normalization, and STN constraint compilation (prevents clamping mismatch cycles!).
 */
export function computeEffectiveOverlapFrames(prevBeatMinF, curBeatMinF, transitionIn, fps = 30) {
  if (!transitionIn || typeof transitionIn !== 'object') return 0;
  const raw = Number.isInteger(transitionIn.overlapFrames)
    ? transitionIn.overlapFrames
    : (Number.isFinite(transitionIn.durationSec) ? Math.round(transitionIn.durationSec * fps) : 0);
  if (raw <= 0) return 0;
  const maxSafe = Math.max(0, Math.floor(Math.min(Math.max(1, prevBeatMinF), Math.max(1, curBeatMinF)) * 0.45));
  return Math.min(raw, maxSafe);
}

/**
 * Build and solve a v3.0 Contract's integer-frame STN timeline with full fallback chain.
 *
 * @param {object} contract - validated v3.0 contract.json
 * @param {object} audioMeasurements - map { [narrationId]: { durationFrames, durationSec, onsetFrame, offsetFrame } }
 * @param {object} options - { prevTimeline?, changedBeatIds?, minDurByBeat?, pauseSec?, rateScale?, allowJlCut? }
 */
export function compileContractTimeline(contract, audioMeasurements = {}, options = {}) {
  const fps = Number(contract?.delivery?.fps ?? 30);
  const beats = Array.isArray(contract?.beats) ? contract.beats : [];
  if (!beats.length) {
    return { ok: false, code: 'C2V_STN_NO_BEATS', summary: 'Contract must declare at least one beat.' };
  }

  const durArr = Array.isArray(contract?.delivery?.duration_s) ? contract.delivery.duration_s : [10, 120];
  const explicitFc = Number.isInteger(contract?.delivery?.frame_count) && contract.delivery.frame_count > 0
    ? contract.delivery.frame_count
    : null;
  const totalMinF = explicitFc !== null ? explicitFc : toIntLowerFrame(Number(durArr[0]), fps);
  const totalMaxF = explicitFc !== null ? explicitFc : toIntUpperFrame(Number(durArr[1]), fps);
  const explicitMode = contract?.delivery?.durationMode;
  const isFixedDuration = explicitMode === 'fixed'
    ? true
    : (explicitMode === 'elastic' ? false : (totalMinF === totalMaxF));

  const pauseSec = Number.isFinite(options.pauseSec) ? options.pauseSec : 0.45;
  const pauseFrames = Math.max(0, toIntLowerFrame(pauseSec, fps));
  const leadFrames = Math.max(0, toIntLowerFrame(options.leadSec ?? 0.10, fps));
  const rateScale = Number.isFinite(options.rateScale) ? Math.min(1.12, Math.max(0.85, options.rateScale)) : 1.0;
  const allowJlCut = Boolean(options.allowJlCut);
  const minDurByBeat = options.minDurByBeat ?? {};
  const prevTimes = options.prevTimeline?.nodes ?? null;
  const changedSet = new Set(options.changedBeatIds ?? []);

  const stn = createStn('t0');
  const immediateConflicts = [];

  const checkInt = (res) => {
    if (res?.infeasible) immediateConflicts.push(res);
  };

  // Pin start of first beat = 0; end of last beat = t_end; total duration bounds
  checkInt(stn.addPin(`beat.${beats[0].id}.start`, 0, { label: 'video_start == 0', priority: 'P0', softness: 0 }));
  checkInt(
    stn.addInterval('t0', 't_end', totalMinF, totalMaxF, {
      label: `total_duration in [${totalMinF}, ${totalMaxF}]`,
      priority: 'P0',
      softness: 0,
      kind: 'delivery_duration',
    })
  );

  // Compute beat distance from any edited beat (for incremental L1 perturbation weighting)
  const beatDist = new Map();
  if (changedSet.size > 0) {
    const changedIdxs = beats.map((b, i) => (changedSet.has(b.id) ? i : -1)).filter(i => i >= 0);
    for (let i = 0; i < beats.length; i++) {
      let best = beats.length;
      for (const ci of changedIdxs) best = Math.min(best, Math.abs(i - ci));
      beatDist.set(beats[i].id, best);
    }
  }

  const audioMode = contract.audioPolicy?.mode ?? (contract.delivery?.audio_required ? 'narration_and_sfx' : 'silent');
  const narrationEnabled = audioMode === 'narration_and_sfx';

  // Precompute effective beat lower bounds (visual + code + measured speech + untouched prevDur) so overlap clamping
  // is exact, never truncates narrated beats without explicit minDurSec, and stays 100% consistent with normalizePlanForStn!
  const beatEffMinF = beats.map(b => {
    const vd = b.visualDur ?? {};
    const visMinF = Math.max(1, toIntLowerFrame(Number.isFinite(vd.minSec) ? vd.minSec : 1.0, fps));
    const codeMinF = Number.isInteger(minDurByBeat[b.id]) ? minDurByBeat[b.id] : 0;
    let speechFloorF = 0;
    if (narrationEnabled && b.narration?.id && audioMeasurements[b.narration.id]) {
      const m = audioMeasurements[b.narration.id];
      const rawDurF = Math.max(1, Math.ceil((m.durationFrames ?? Math.ceil(m.durationSec * fps)) / rateScale));
      const onsetOffF = Math.max(0, Math.floor((m.onsetFrame ?? 0) / rateScale));
      const offsetOffF = Math.min(rawDurF, Math.max(onsetOffF + 1, Math.ceil(((m.offsetFrame ?? rawDurF - 1) + 1) / rateScale)));
      speechFloorF = leadFrames + offsetOffF + pauseFrames;
    }
    const sNode = `beat.${b.id}.start`;
    const eNode = `beat.${b.id}.end`;
    const untouchedPrevDurF = (!isFixedDuration && prevTimes && changedSet.size > 0 && !changedSet.has(b.id) &&
      Number.isInteger(prevTimes[sNode]) && Number.isInteger(prevTimes[eNode]))
      ? Math.max(1, prevTimes[eNode] - prevTimes[sNode])
      : 0;
    return Math.max(visMinF, codeMinF, speechFloorF, untouchedPrevDurF);
  });
  const beatOverlapInF = beats.map((b, i) => (
    i === 0 ? 0 : computeEffectiveOverlapFrames(beatEffMinF[i - 1], beatEffMinF[i], b.transitionIn, fps)
  ));

  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    const sNode = `beat.${b.id}.start`;
    const eNode = `beat.${b.id}.end`;
    const overlapInF = beatOverlapInF[i];

    // Sequential adjacency or first-class NLE A/B overlap transition edge:
    //   e_{i-1} - s_i = overlapInF  <==>  s_i - e_{i-1} in [-overlapInF, -overlapInF]
    if (i > 0) {
      const prevEnd = `beat.${beats[i - 1].id}.end`;
      checkInt(
        stn.addInterval(prevEnd, sNode, -overlapInF, -overlapInF, {
          label: overlapInF > 0 ? `overlap(${beats[i - 1].id} -> ${b.id}: ${overlapInF}f)` : `seq(${beats[i - 1].id} -> ${b.id})`,
          priority: 'P0',
          softness: 0,
          beatId: b.id,
        })
      );
    }
    if (i === beats.length - 1) {
      checkInt(
        stn.addInterval(eNode, 't_end', 0, 0, {
          label: `end(${b.id}) == t_end`,
          priority: 'P0',
          softness: 0,
          beatId: b.id,
        })
      );
    }

    // Optional P0 hard pins on beat start/end (e.g. exact W0048 stroke times or chosen BPM grid beat)
    if (Number.isFinite(b.pinStartSec)) {
      checkInt(
        stn.addPin(sNode, Math.round(b.pinStartSec * fps), {
          label: `pin(${b.id}.start = ${b.pinStartSec}s)`,
          priority: 'P0',
          softness: 0,
          beatId: b.id,
        })
      );
    } else if (b.pinStartBpm && Number.isFinite(b.pinStartBpm.beatIndex) && Number.isFinite(b.pinStartBpm.bpm)) {
      const f = bpmBeatToFrame(b.pinStartBpm.beatIndex, b.pinStartBpm.bpm, fps, b.pinStartBpm.offsetSec ?? 0);
      checkInt(stn.addPin(sNode, f, { label: `bpmPin(${b.id}.start = f${f})`, priority: 'P0', softness: 0, beatId: b.id }));
    }
    if (Number.isFinite(b.pinEndSec)) {
      checkInt(
        stn.addPin(eNode, Math.round(b.pinEndSec * fps), {
          label: `pin(${b.id}.end = ${b.pinEndSec}s)`,
          priority: 'P0',
          softness: 0,
          beatId: b.id,
        })
      );
    } else if (b.pinEndBpm && Number.isFinite(b.pinEndBpm.beatIndex) && Number.isFinite(b.pinEndBpm.bpm)) {
      const f = bpmBeatToFrame(b.pinEndBpm.beatIndex, b.pinEndBpm.bpm, fps, b.pinEndBpm.offsetSec ?? 0);
      checkInt(stn.addPin(eNode, f, { label: `bpmPin(${b.id}.end = f${f})`, priority: 'P0', softness: 0, beatId: b.id }));
    }

    // Visual duration bounds + code-registered minDur feedback
    const vd = b.visualDur ?? {};
    const visMinF = Math.max(1, toIntLowerFrame(Number.isFinite(vd.minSec) ? vd.minSec : 1.0, fps));
    const codeMinF = Number.isInteger(minDurByBeat[b.id]) ? minDurByBeat[b.id] : 0;
    const beatMinF = Math.max(visMinF, codeMinF);
    const beatMaxF = Number.isFinite(vd.maxSec) ? toIntUpperFrame(vd.maxSec, fps) : totalMaxF;

    checkInt(
      stn.addInterval(sNode, eNode, beatMinF, beatMaxF, {
        label: `visualDur(${b.id})`,
        priority: codeMinF > visMinF ? 'P1' : 'P0',
        softness: 10,
        kind: 'visual_dur',
        beatId: b.id,
      })
    );

    // Optional narration measured lower bound (silent / sfx_or_music_only modes ignore narration -> identical equations!)
    let speechMinBeatF = 0;
    if (narrationEnabled && b.narration && b.narration.id) {
      const nid = b.narration.id;
      const m = audioMeasurements[nid];
      const rawDurF = m ? Math.max(1, Math.ceil((m.durationFrames ?? Math.ceil(m.durationSec * fps)) / rateScale)) : Math.max(1, Math.round(2.5 * fps));
      const onsetOffF = m ? Math.max(0, Math.floor((m.onsetFrame ?? 0) / rateScale)) : 0;
      const offsetOffF = m ? Math.min(rawDurF, Math.max(onsetOffF + 1, Math.ceil(((m.offsetFrame ?? rawDurF - 1) + 1) / rateScale))) : rawDurF;

      const ns = `nar.${nid}.start`;
      const no = `nar.${nid}.onset`;
      const ne = `nar.${nid}.end`;

      // Narration starts >= leadFrames after beat start (allow room for incoming transition overlap & prevLead)
      const prevLeadF = prevTimes && Number.isInteger(prevTimes[sNode]) && Number.isInteger(prevTimes[ns])
        ? Math.max(leadFrames, prevTimes[ns] - prevTimes[sNode])
        : null;
      const maxLeadF = Math.max(
        leadFrames,
        Math.round(0.35 * fps) + overlapInF,
        prevLeadF ?? 0
      );
      checkInt(
        stn.addInterval(sNode, ns, leadFrames, maxLeadF, {
          label: `narLead(${nid})`,
          priority: 'P1',
          softness: 40,
          kind: 'pause',
          beatId: b.id,
        })
      );
      checkInt(stn.addInterval(ns, no, onsetOffF, onsetOffF, { label: `narOnset(${nid})`, priority: 'P0', softness: 0, beatId: b.id }));
      checkInt(stn.addInterval(ns, ne, offsetOffF, offsetOffF, { label: `narDur(${nid})`, priority: 'P0', softness: 30, kind: 'narration_dur', beatId: b.id }));

      // Unless J/L-cut is enabled on this beat (or globally in fallback), narration must finish pauseFrames before beat ends!
      // P2-3 fix: For untouched beats on elastic Turn > 1, cap required trailing pause to Turn-(k-1)'s actual trailing pause
      // so fallback step changes (compress_pause -> standard) never stretch an untouched beat past Δ=0f!
      const beatAllowsJl = Boolean(b.narration.allowCrossBeat) || allowJlCut;
      if (!beatAllowsJl) {
        let reqPauseF = pauseFrames;
        if (!isFixedDuration && prevTimes && changedSet.size > 0 && !changedSet.has(b.id) &&
            Number.isInteger(prevTimes[eNode]) && Number.isInteger(prevTimes[ne])) {
          reqPauseF = Math.min(pauseFrames, Math.max(0, prevTimes[eNode] - prevTimes[ne]));
        }
        checkInt(
          stn.addInterval(ne, eNode, reqPauseF, Infinity, {
            label: `narContain(${nid} inside ${b.id} + pause ${reqPauseF}f)`,
            priority: 'P1',
            softness: 50,
            kind: 'pause_contain',
            beatId: b.id,
          })
        );
      } else {
        // Still must finish before video ends and not overlap next narration!
        checkInt(stn.addInterval(ne, 't_end', 0, Infinity, { label: `narBeforeEnd(${nid})`, priority: 'P0', softness: 10, beatId: b.id }));
      }
      // Prevent narration overlap with next narrated beat
      for (let j = i + 1; j < beats.length; j++) {
        if (beats[j].narration?.id) {
          const nextNs = `nar.${beats[j].narration.id}.start`;
          checkInt(
            stn.addInterval(ne, nextNs, Math.min(pauseFrames, Math.round(0.15 * fps)), Infinity, {
              label: `noSpeechOverlap(${nid} -> ${beats[j].narration.id})`,
              priority: 'P0',
              softness: 20,
              kind: 'speech_gap',
              beatId: b.id,
            })
          );
          break;
        }
      }
      speechMinBeatF = leadFrames + offsetOffF + pauseFrames;
    }

    // Soft L1 objective:
    //   - Elastic multi-turn re-solve (!isFixedDuration): Ripple-Invariant NLE semantics!
    //     Lock untouched beats' own duration (W=500) & relative narration lead (W=200) with ZERO
    //     absolute timestamp penalty on downstream nodes so edits ripple-shift cleanly without squeezing!
    //   - Fixed-duration re-solve (isFixedDuration): distance-weighted local absorption favoring duration preservation.
    if (prevTimes && Number.isInteger(prevTimes[sNode]) && Number.isInteger(prevTimes[eNode])) {
      const prevDur = prevTimes[eNode] - prevTimes[sNode];
      const isEdited = changedSet.size > 0 ? changedSet.has(b.id) : false;
      if (!isFixedDuration) {
        if (!isEdited) {
          stn.addSoftTarget(sNode, eNode, Math.max(beatMinF, prevDur), 500, `lockDur_${b.id}`);
          if (narrationEnabled && b.narration?.id) {
            const ns = `nar.${b.narration.id}.start`;
            if (Number.isInteger(prevTimes[ns])) {
              const prevLead = Math.max(leadFrames, prevTimes[ns] - prevTimes[sNode]);
              stn.addSoftTarget(sNode, ns, prevLead, 200, `lockNarLead_${b.narration.id}`);
            }
          }
        } else {
          const prefSec = Number.isFinite(vd.prefSec) ? vd.prefSec : Math.max(vd.minSec ?? 2.0, (speechMinBeatF / fps));
          const prefF = Math.max(beatMinF, speechMinBeatF, Math.round(prefSec * fps));
          stn.addSoftTarget(sNode, eNode, prefF, 4, `prefDur_${b.id}`);
        }
      } else {
        const dist = beatDist.get(b.id) ?? 1;
        const durW = 4 * (1 + dist);
        const nodeW = 1 + dist;
        stn.addSoftTarget(sNode, eNode, Math.max(beatMinF, prevDur), durW, `keepDur_${b.id}`);
        stn.addSoftTarget('t0', sNode, prevTimes[sNode], nodeW, `keep_${sNode}`);
        stn.addSoftTarget('t0', eNode, prevTimes[eNode], nodeW, `keep_${eNode}`);
      }
    } else {
      const prefSec = Number.isFinite(vd.prefSec) ? vd.prefSec : Math.max(vd.minSec ?? 2.0, (speechMinBeatF / fps));
      const prefF = Math.max(beatMinF, speechMinBeatF, Math.round(prefSec * fps));
      stn.addSoftTarget(sNode, eNode, prefF, 4, `prefDur_${b.id}`);
    }
  }

  // Optional custom symbolic milestones / extra conjunctive constraints declared in contract.temporalConstraints[]
  for (const tc of contract.temporalConstraints ?? []) {
    const l = tc.minSec !== undefined ? toIntLowerFrame(tc.minSec, fps) : (Number.isInteger(tc.minFrames) ? tc.minFrames : -Infinity);
    const u = tc.maxSec !== undefined ? toIntUpperFrame(tc.maxSec, fps) : (Number.isInteger(tc.maxFrames) ? tc.maxFrames : Infinity);
    checkInt(
      stn.addInterval(tc.from ?? 't0', tc.to, l, u, {
        label: tc.label ?? `${tc.to} - ${tc.from ?? 't0'}`,
        priority: tc.priority ?? 'P0',
        softness: tc.priority === 'P1' ? 35 : 5,
        kind: 'custom_constraint',
      })
    );
  }

  if (immediateConflicts.length > 0) {
    return {
      ok: false,
      code: 'C2V_STN_INT_INFEASIBLE',
      isFixedDuration,
      immediateConflicts,
      summary: `Integer-frame bound tightening infeasible on ${immediateConflicts.length} constraint(s): ${immediateConflicts
        .map(c => c.label)
        .join(' ; ')}`,
    };
  }

  const solved = stn.solve();
  if (!solved.ok) {
    return {
      ...solved,
      isFixedDuration,
    };
  }

  const nodes = solved.times;
  const totalFrames = nodes.t_end;
  const compiledBeats = beats.map(b => {
    const startFrame = nodes[`beat.${b.id}.start`];
    const endFrame = nodes[`beat.${b.id}.end`];
    const nar = narrationEnabled && b.narration?.id
      ? {
          id: b.narration.id,
          startFrame: nodes[`nar.${b.narration.id}.start`],
          onsetFrame: nodes[`nar.${b.narration.id}.onset`],
          endFrame: nodes[`nar.${b.narration.id}.end`],
          text: b.narration.text,
          rateScale,
        }
      : null;
    return {
      id: b.id,
      startFrame,
      endFrame,
      durationFrames: endFrame - startFrame,
      startSec: +(startFrame / fps).toFixed(4),
      endSec: +(endFrame / fps).toFixed(4),
      narration: nar,
    };
  });

  const compiledTransitions = [];
  for (let i = 1; i < beats.length; i++) {
    const overlapF = beatOverlapInF[i];
    if (overlapF > 0) {
      const prevB = compiledBeats[i - 1];
      const curB = compiledBeats[i];
      compiledTransitions.push({
        fromBeatId: prevB.id,
        toBeatId: curB.id,
        kind: beats[i].transitionIn?.kind ?? 'custom',
        startFrame: curB.startFrame,
        endFrame: prevB.endFrame,
        durationFrames: Math.max(0, prevB.endFrame - curB.startFrame),
        startSec: +(curB.startFrame / fps).toFixed(4),
        endSec: +(prevB.endFrame / fps).toFixed(4),
      });
    }
  }

  const beatMap = Object.fromEntries(compiledBeats.map(b => [b.id, b]));
  const narMap = Object.fromEntries(compiledBeats.filter(b => b.narration).map(b => [b.narration.id, b.narration]));

  return {
    ok: true,
    version: 'c2v-timeline-stn-v4.1',
    fps,
    totalFrames,
    durationSec: +(totalFrames / fps).toFixed(4),
    sampleRate: 48000,
    samplesPerFrame: Math.round(48000 / fps),
    isFixedDuration,
    rateScaleApplied: rateScale,
    pauseSecApplied: pauseSec,
    jlCutApplied: allowJlCut,
    l1Objective: solved.l1Objective,
    beats: compiledBeats,
    transitions: compiledTransitions,
    beatMap,
    narMap,
    nodes,
  };
}

/**
 * Solve STN with ordered fixed-duration fallback chain (Opus 5.5 §2):
 *   1. Standard solve (pause=0.45s, rate=1.0, no J/L-cut)
 *   2. Compress inter-sentence pause (pause=0.15s, lead=0.05s)
 *   3. Gentle speech rate scale up to strict 1.12x cap (pause=0.15s, rate=1.12)
 *   4. Allow J/L-cut narration across beat boundaries (pause=0.15s, rate=1.12, allowJlCut=true)
 *   5. Return actionable minimal-conflict report for LLM to shorten/drop non-P0 narration.
 */
export function solveContractTimelineWithFallback(contract, audioMeasurements = {}, options = {}) {
  const attempts = [
    { step: 'standard', pauseSec: options.pauseSec ?? 0.45, leadSec: 0.10, rateScale: 1.0, allowJlCut: false },
    { step: 'compress_pause', pauseSec: 0.15, leadSec: 0.05, rateScale: 1.0, allowJlCut: false },
    { step: 'rate_scale_1.12', pauseSec: 0.15, leadSec: 0.05, rateScale: 1.12, allowJlCut: false },
    { step: 'allow_jl_cut', pauseSec: 0.15, leadSec: 0.05, rateScale: 1.12, allowJlCut: true },
  ];

  const failedAttempts = [];
  for (const cfg of attempts) {
    const res = compileContractTimeline(contract, audioMeasurements, { ...options, ...cfg });
    if (res.ok) {
      return {
        ...res,
        fallbackStepUsed: cfg.step,
        fallbackHistory: failedAttempts,
      };
    }
    failedAttempts.push({ step: cfg.step, code: res.code, summary: res.summary, deficitFrames: res.deficitFrames ?? null });
  }

  // All automatic relaxations exhausted -> return exact conflict & actionable guidance for L1/V3
  const lastRaw = compileContractTimeline(contract, audioMeasurements, {
    ...options,
    pauseSec: 0.15,
    leadSec: 0.05,
    rateScale: 1.12,
    allowJlCut: true,
  });
  return {
    ok: false,
    code: lastRaw.code === 'C2V_STN_INT_INFEASIBLE' ? 'C2V_STN_INT_INFEASIBLE' : 'C2V_STN_FALLBACK_EXHAUSTED',
    fallbackHistory: failedAttempts,
    deficitFrames: lastRaw.deficitFrames ?? null,
    immediateConflicts: lastRaw.immediateConflicts ?? [],
    conflictCycle: lastRaw.conflictCycle ?? [],
    relaxationOrder: lastRaw.relaxationOrder?.length
      ? lastRaw.relaxationOrder
      : (lastRaw.immediateConflicts ?? []),
    guidance:
      lastRaw.code === 'C2V_STN_INT_INFEASIBLE'
        ? 'Conflicting integer-frame bounds (e.g. minSec > maxSec or tight pins); widen conflicting visualDur/pin constraints listed in immediateConflicts.'
        : 'Automatic pause compression, <=1.12x speech scaling, and J/L-cut were insufficient for hard pins / fixed duration. Shorten or drop non-P0 narration text in the conflicting beat(s) listed in relaxationOrder while preserving all P0 verbatim quotes.',
    summary: lastRaw.summary,
  };
}
