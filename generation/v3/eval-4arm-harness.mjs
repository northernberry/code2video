// Code2Video v3.0: Balanced 4-Arm Evaluation Harness Utilities.
// Supports:
//   - 4 Arms: `naive`, `vibevideoagent`, `naive_v1` (Naive + same V1-Monitor), `ours_v3`
//   - Balanced Latin-Square slot assignment (eliminates clip_A > clip_B > clip_C position bias!)
//   - Swapped-order dual-pass Stage-B rank aggregation (detects & cancels residual order bias)
//   - Code-enforced symmetric hard budget caps (preRenderRetries <= 3, repairRounds <= 2)
//   - Dual Strict/Eval L2 + Zero-Defect Task Rate + Worst-Case Floor + StdDev + Cost/Render Pareto metrics.

export const FOUR_ARMS = Object.freeze(['naive', 'vibevideoagent', 'naive_v1', 'ours_v3']);
export const BUDGET_CAPS = Object.freeze({ maxPreRenderRetries: 3, maxRepairRounds: 2 });

/**
 * Balanced Latin-Square slot assignment for N arms across ordered task index k = 0, 1, 2, ...
 * Over every consecutive block of N tasks, every arm appears in EVERY slot (clip_A..clip_D) EXACTLY once!
 */
export function balancedLatinSquareOrder(taskIndex, arms = FOUR_ARMS) {
  const n = arms.length;
  const block = Math.floor(taskIndex / n);
  const row = taskIndex % n;
  // Balanced Latin square row construction (Williams 1949) to also balance immediate neighbor precedence!
  const indices = [];
  for (let i = 0, h = 0, j = 0; i < n; i++) {
    let val;
    if (i < 2 || i % 2 !== 0) {
      val = j++;
    } else {
      val = n - h - 1;
      h++;
    }
    indices.push((val + row + block) % n);
  }
  if (block % 2 === 1) indices.reverse();
  return indices.map(idx => arms[idx]);
}

/**
 * Enforce symmetric hard budget caps in runner code (prevents accidental cap overruns like preRenderRetries=5).
 */
export function enforceBudgetCap({ arm, preRenderRetries = 0, repairRounds = 0 }) {
  const violations = [];
  if (preRenderRetries > BUDGET_CAPS.maxPreRenderRetries) {
    violations.push(`Arm "${arm}" exceeded hard preRenderRetries cap (${preRenderRetries} > ${BUDGET_CAPS.maxPreRenderRetries})`);
  }
  if (repairRounds > BUDGET_CAPS.maxRepairRounds) {
    violations.push(`Arm "${arm}" exceeded hard repairRounds cap (${repairRounds} > ${BUDGET_CAPS.maxRepairRounds})`);
  }
  return { ok: violations.length === 0, violations, caps: BUDGET_CAPS };
}

/**
 * Combine forward-order and reverse-order Stage-B blind rank passes into a position-debiased rank map.
 */
export function aggregateDualPassRanks(forwardRanks, reverseRanks) {
  const arms = Object.keys(forwardRanks);
  const avg = {};
  const flips = [];
  for (const a of arms) {
    const f = Number(forwardRanks[a]);
    const r = Number(reverseRanks[a]);
    avg[a] = +((f + r) / 2).toFixed(3);
    if (Math.abs(f - r) >= 1) flips.push({ arm: a, forwardRank: f, reverseRank: r });
  }
  // Convert averaged ranks back to competition ranks (1-indexed, ties preserved!)
  const sorted = [...arms].sort((a, b) => avg[a] - avg[b]);
  const finalRanks = {};
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && Math.abs(avg[sorted[i]] - avg[sorted[i - 1]]) < 1e-6) {
      finalRanks[sorted[i]] = finalRanks[sorted[i - 1]];
    } else {
      finalRanks[sorted[i]] = i + 1;
    }
  }
  return {
    finalRanks,
    meanRankByArm: avg,
    orderSensitiveFlips: flips,
    orderStable: flips.length === 0,
  };
}

/**
 * Aggregate multi-task 4-arm evaluation metrics with dual Strict/Eval L2, Zero-Defect Rate,
 * Worst-Case Floor, StdDev, and Cost/Render Pareto stats.
 */
export function summarizeFourArmEval(taskRecords, arms = FOUR_ARMS) {
  const byArm = {};
  for (const arm of arms) {
    const rows = taskRecords.map(tr => tr.arms[arm]).filter(Boolean);
    const n = rows.length;
    if (!n) {
      byArm[arm] = { n: 0 };
      continue;
    }
    const l2PassSum = rows.reduce((s, r) => s + r.l2Passed, 0);
    const l2EvalSum = rows.reduce((s, r) => s + r.l2Evaluated, 0);
    const l2TotSum = rows.reduce((s, r) => s + r.l2Total, 0);
    const l3Vals = rows.map(r => r.l3Mean);
    const l3Mean = l3Vals.reduce((s, x) => s + x, 0) / n;
    const l3Var = l3Vals.reduce((s, x) => s + (x - l3Mean) ** 2, 0) / n;
    const zeroDefectCount = rows.filter(
      r =>
        r.l1PassRate === 1 &&
        r.l2Total > 0 &&
        r.l2Passed === r.l2Total &&
        (r.criticalDefects ?? 0) === 0 &&
        (r.majorDefects ?? 0) === 0
    ).length;
    const meanRenderCount = rows.reduce((s, r) => s + (r.renderCount ?? 0), 0) / n;
    const meanWallSec = rows.reduce((s, r) => s + (r.wallSec ?? 0), 0) / n;

    byArm[arm] = {
      n,
      l1MeanPct: +((rows.reduce((s, r) => s + r.l1PassRate, 0) / n) * 100).toFixed(2),
      l2MicroEvalPct: l2EvalSum > 0 ? +((l2PassSum / l2EvalSum) * 100).toFixed(2) : 0,
      l2MicroStrictPct: l2TotSum > 0 ? +((l2PassSum / l2TotSum) * 100).toFixed(2) : 0,
      l2UnknownTotal: l2TotSum - l2EvalSum,
      zeroDefectTaskRatePct: +((zeroDefectCount / n) * 100).toFixed(2),
      zeroDefectTasks: `${zeroDefectCount}/${n}`,
      l3Mean: +l3Mean.toFixed(3),
      l3StdDev: +Math.sqrt(l3Var).toFixed(3),
      l3WorstCaseFloor: +Math.min(...l3Vals).toFixed(3),
      meanRenderCount: +meanRenderCount.toFixed(2),
      meanWallSec: +meanWallSec.toFixed(1),
    };
  }

  // Pairwise win/loss/tie matrix
  const pairwise = {};
  for (let i = 0; i < arms.length; i++) {
    for (let j = i + 1; j < arms.length; j++) {
      const a = arms[i], b = arms[j];
      let w = 0, l = 0, t = 0;
      for (const tr of taskRecords) {
        const ra = tr.ranks?.[a], rb = tr.ranks?.[b];
        if (!Number.isFinite(ra) || !Number.isFinite(rb)) continue;
        if (ra < rb) w++;
        else if (ra > rb) l++;
        else t++;
      }
      pairwise[`${a}_vs_${b}`] = [w, l, t];
    }
  }

  return { tasksEvaluated: taskRecords.length, arms: byArm, pairwise };
}
