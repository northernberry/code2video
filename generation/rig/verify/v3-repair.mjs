// V3: L1/L2-locked directed L3 repair packet routing & full single-snapshot re-verification gate.
// Enforces MVP Spec §9: byte-locks every file except Scene.jsx, escalates non-L3 defects upstream,
// and re-runs full V1 (integrity + scanBindings + automatic counterfactual probes) on each new snapshot without rollback.

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { digest } from '../../../src/contracts.mjs';
import { summarizeRigForWriter } from '../audit.mjs';
import { projectStoryboardForL3 } from '../storyboard.mjs';
import { runV1Verification, verifyV1Integrity } from './v1-whitebox.mjs';
import { validateVisualAudit } from './v2-visual-pack.mjs';

export const LOCKED_PROJECT_FILES = Object.freeze([
  'direction.json',
  'entry.jsx',
  'project.json',
  'rig-compile.js',
  'rig-wrappers.js',
]);

export const EDITABLE_L3_FILES = Object.freeze(['Scene.jsx']);

const SAFE_LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

function hashDirectoryFiles(rootDir) {
  const out = {};
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const rel = relative(rootDir, full).split(sep).join('/');
        out[rel] = digest(readFileSync(full));
      }
    }
  }
  walk(rootDir);
  return out;
}

function v3Error(code, message, detail = {}) {
  const err = new Error(`${code}: ${message}`);
  err.code = code;
  err.detail = detail;
  return err;
}

// ============================================================================
// V3.1: Triage V1 + V2 Findings & Assemble L1/L2-Locked L3 Repair Packet
// ============================================================================
export function prepareL3RepairPacket(projectDir, v1Result = null, v2Audit = null, { manifest = null } = {}) {
  // 1. Always verify frozen baseline integrity on disk (never trust stale receipts)
  const integrity = verifyV1Integrity(projectDir);
  const frozenHashes = hashDirectoryFiles(projectDir);

  const escalated = [];
  const advisoryNonL3 = [];
  const l3V1Diagnostics = [];
  const l3VisualIssues = [];
  const bindingIdentityMismatches = [];

  if (!integrity.ok) {
    for (const d of integrity.diagnostics) {
      escalated.push({
        source: 'V1_integrity',
        severity: d.severity ?? 'critical',
        suspectedLayer: d.layer ?? 'L1_L2_integrity',
        code: d.code,
        reason: 'Frozen L1/L2 project integrity check failed; cannot safely dispatch to L3 Scene.jsx repair.',
        detail: d,
      });
    }
  }

  // 2. Validate V2 visual audit JSON strictly before accepting any visual findings
  if (v2Audit !== null && v2Audit !== undefined) {
    const check = validateVisualAudit(v2Audit, { manifest });
    if (!check.ok) {
      throw v3Error(
        'V3_INVALID_V2_AUDIT',
        `Rejected invalid V2 visual audit report (${check.errors.length} schema/location error(s))`,
        { errors: check.errors }
      );
    }

    for (const issue of v2Audit.issues ?? []) {
      const isL3Scope = issue.suspectedLayer === 'L3_drawing' || issue.suspectedLayer === 'binding_only';
      if (isL3Scope) {
        l3VisualIssues.push(issue);
      } else if (issue.severity === 'critical' || issue.severity === 'major') {
        escalated.push({
          source: 'V2_visual_audit',
          id: issue.id,
          severity: issue.severity,
          category: issue.category,
          sourceAuthority: issue.sourceAuthority,
          suspectedLayer: issue.suspectedLayer,
          targetIds: issue.targetIds,
          frames: issue.frames,
          evidenceImage: issue.evidenceImage ?? null,
          ...(issue.evidenceClip ? { evidenceClip: issue.evidenceClip } : {}),
          ...(issue.timeRangeSec ? { timeRangeSec: issue.timeRangeSec } : {}),
          observation: issue.observation,
          expected: issue.expected,
          reason: `Non-L3 ${issue.severity} defect (${issue.suspectedLayer}) must be escalated upstream rather than patched in L3 Scene.jsx.`,
        });
      } else {
        advisoryNonL3.push(issue);
      }
    }

    for (const checkItem of v2Audit.bindingIdentityCheck ?? []) {
      if (checkItem.status === 'binding_mismatch') {
        bindingIdentityMismatches.push(checkItem);
      }
    }
  }

  // 3. Triage V1 runtime diagnostics (DOM / counterfactual / audioCounterfactual / temporal)
  const v1Diags = [
    ...(v1Result?.dom?.diagnostics ?? []),
    ...(v1Result?.counterfactual?.diagnostics ?? []),
    ...(v1Result?.audioCounterfactual?.diagnostics ?? []),
    ...(v1Result?.videoCheck?.diagnostics ?? []),
    ...(v1Result?.temporal?.diagnostics ?? []),
  ];
  for (const d of v1Diags) {
    // Explicit upstream layer (e.g. L2_relation for V1_DOM_CAMERA_FRUSTUM_CLIP, L2_audio for audio counterfactuals)
    // ALWAYS escalates upstream rather than being forced into byte-locked L3 Scene.jsx repair!
    const hasExplicitUpstreamLayer = Boolean(d.layer && d.layer !== 'L3_drawing' && d.layer !== 'binding_only');
    const isL3Diagnostic =
      !hasExplicitUpstreamLayer &&
      (d.layer === 'L3_drawing' ||
        d.code?.startsWith('V1_DOM_') ||
        d.code === 'V1_SVG_NAN_ATTRIBUTE' ||
        d.code?.startsWith('V1_COUNTERFACTUAL_') ||
        d.code?.startsWith('V1B_TEMPORAL_') ||
        d.code === 'V1B_VIDEO_FLICKER' ||
        d.code === 'V1B_AV_EVENT_FROZEN_VISUAL');

    if (isL3Diagnostic) {
      if (d.code === 'V1_COUNTERFACTUAL_NO_PROBE') {
        escalated.push({
          source: 'V1_counterfactual',
          severity: d.severity ?? 'major',
          suspectedLayer: d.layer ?? 'L2_relation',
          code: d.code,
          reason: 'Rig dependency graph yielded no valid perturbation probe; inspect L2 rig.',
          detail: d,
        });
      } else {
        l3V1Diagnostics.push(d);
      }
    } else {
      escalated.push({
        source: d.code?.startsWith('V1_AUDIO_') ? 'V1_audio_counterfactual' : 'V1',
        severity: d.severity ?? 'critical',
        suspectedLayer: d.layer ?? 'L2_relation',
        code: d.code,
        reason: 'Upstream L1/L2 V1 diagnostic cannot be patched in L3 Scene.jsx.',
        detail: d,
      });
    }
  }

  // 4. Build writer-facing rig summary (summarizeRigForWriter) and authoritative L3 storyboard projection
  const rigSummary =
    integrity.direction?.rigPlan && integrity.compiled
      ? summarizeRigForWriter(integrity.direction.rigPlan, integrity.compiled)
      : null;

  // `brief` + `l3Storyboard` form the authoritative read-only view for V3 L3 repair (raw `storyboard` retained for compatibility).
  const l3Storyboard =
    integrity.direction?.storyboard && typeof integrity.direction.storyboard === 'object'
      ? projectStoryboardForL3(integrity.direction.storyboard)
      : null;

  const totalL3Items = l3V1Diagnostics.length + l3VisualIssues.length + bindingIdentityMismatches.length;
  let routingDecision = 'no_repair_needed';
  if (escalated.length > 0) routingDecision = 'escalate_upstream';
  else if (totalL3Items > 0) routingDecision = 'repair_l3';

  return {
    version: 'v3-l3-repair-packet-v1',
    routingDecision,
    hasEscalations: escalated.length > 0,
    canRepairInL3: escalated.length === 0 && totalL3Items > 0,
    editableFiles: [...EDITABLE_L3_FILES],
    lockedFiles: [...LOCKED_PROJECT_FILES],
    frozenHashes,
    brief: integrity.direction?.brief ?? null,
    storyboard: integrity.direction?.storyboard ?? null,
    l3Storyboard,
    rigSummary,
    l3Issues: {
      v1Diagnostics: l3V1Diagnostics,
      visualIssues: l3VisualIssues,
      bindingIdentityMismatches,
    },
    escalated,
    advisoryNonL3,
    constraints: [
      'ONLY Scene.jsx may be modified; direction.json, entry.jsx, project.json, rig-compile.js, and rig-wrappers.js are strictly SHA-256 locked.',
      'All rendered entities, parts, and limbs must remain driven by rig.entities, rig.limbs, and rig.events without hardcoded world coordinates or frame constants.',
      'Preserve 100% scanBindings() located coverage for onstage entities/parts, 0 offstage DOM leaks, and 0 SVG NaN/Infinity/undefined attributes.',
    ],
  };
}

// ============================================================================
// V3.2: Isolated Snapshot Application, Byte-Lock Gate & Full V1 Re-Verification
// ============================================================================
export async function applyAndGateL3Edit(
  baseProjectDir,
  newSceneCode,
  workDir,
  { versionLabel = 'l3-edit-1', v1Options = {}, preGateHook = null } = {}
) {
  if (typeof versionLabel !== 'string' || !SAFE_LABEL_RE.test(versionLabel)) {
    throw v3Error('V3_INVALID_VERSION_LABEL', `Invalid versionLabel: ${versionLabel}`);
  }
  if (!existsSync(join(baseProjectDir, 'project.json')) || !existsSync(join(baseProjectDir, 'Scene.jsx'))) {
    throw v3Error('V3_INVALID_BASE_PROJECT', `Base project missing required files: ${baseProjectDir}`);
  }

  const baselineHashes = hashDirectoryFiles(baseProjectDir);

  // Support either direct Scene.jsx string OR a structured file-map patch (to enforce strict rejection of unauthorized file edits!)
  let sceneText = null;
  const unauthorizedFiles = [];
  if (typeof newSceneCode === 'string') {
    sceneText = newSceneCode;
  } else if (newSceneCode && typeof newSceneCode === 'object' && !Array.isArray(newSceneCode)) {
    const fileMap =
      newSceneCode.files && typeof newSceneCode.files === 'object' && !Array.isArray(newSceneCode.files)
        ? newSceneCode.files
        : newSceneCode;
    for (const relPath of Object.keys(fileMap)) {
      const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
      if (norm !== 'Scene.jsx') {
        unauthorizedFiles.push(norm);
      } else {
        sceneText = fileMap[relPath];
      }
    }
  }

  if (unauthorizedFiles.length > 0) {
    const violations = unauthorizedFiles.map(file => ({
      code: 'V3_UNAUTHORIZED_FILE_EDIT',
      severity: 'critical',
      layer: 'L1_L2_lock_gate',
      file,
      message: `Unauthorized edit attempt targeting locked file "${file}" (only Scene.jsx is editable in V3 L3 repair)`,
    }));
    return {
      ok: false,
      gateVerdict: 'rejected',
      versionLabel,
      snapshotDir: null,
      sceneChanged: false,
      lockedFilesIntact: false,
      unauthorizedFiles,
      baselineHashes,
      snapshotHashes: null,
      v1: null,
      violations,
    };
  }

  if (typeof sceneText !== 'string' || !sceneText.trim()) {
    return {
      ok: false,
      gateVerdict: 'rejected',
      versionLabel,
      snapshotDir: null,
      sceneChanged: false,
      lockedFilesIntact: true,
      unauthorizedFiles: [],
      baselineHashes,
      snapshotHashes: null,
      v1: null,
      violations: [
        {
          code: 'V3_INVALID_SCENE_CODE',
          severity: 'critical',
          layer: 'L3_drawing',
          message: 'Scene.jsx edit payload must be a non-empty string',
        },
      ],
    };
  }

  // Copy baseProjectDir cleanly into isolated workDir/<versionLabel>/ (baseProjectDir is NEVER mutated)
  await mkdir(workDir, { recursive: true });
  const snapshotDir = join(workDir, versionLabel);
  if (existsSync(snapshotDir)) {
    await rm(snapshotDir, { recursive: true, force: true });
  }
  await cp(baseProjectDir, snapshotDir, { recursive: true });
  await writeFile(join(snapshotDir, 'Scene.jsx'), sceneText, 'utf8');

  // Optional test/integration hook (runs before byte-lock check so tampered snapshots are caught deterministically)
  if (typeof preGateHook === 'function') {
    await preGateHook(snapshotDir);
  }

  // Hard byte-lock gate: EVERY file except Scene.jsx MUST have identical SHA-256 to baseProjectDir (and no extra/missing files!)
  const snapshotHashes = hashDirectoryFiles(snapshotDir);
  const tamperedFiles = [];

  for (const locked of LOCKED_PROJECT_FILES) {
    if (!Object.hasOwn(baselineHashes, locked) || !Object.hasOwn(snapshotHashes, locked)) {
      tamperedFiles.push({ file: locked, reason: 'missing_locked_file', expected: baselineHashes[locked] ?? null, actual: snapshotHashes[locked] ?? null });
    } else if (baselineHashes[locked] !== snapshotHashes[locked]) {
      tamperedFiles.push({ file: locked, reason: 'sha256_mismatch', expected: baselineHashes[locked], actual: snapshotHashes[locked] });
    }
  }

  const allPaths = new Set([...Object.keys(baselineHashes), ...Object.keys(snapshotHashes)]);
  for (const rel of [...allPaths].sort()) {
    if (rel === 'Scene.jsx' || LOCKED_PROJECT_FILES.includes(rel)) continue;
    if (baselineHashes[rel] !== snapshotHashes[rel]) {
      tamperedFiles.push({
        file: rel,
        reason: !Object.hasOwn(baselineHashes, rel) ? 'unauthorized_new_file' : !Object.hasOwn(snapshotHashes, rel) ? 'deleted_file' : 'sha256_mismatch',
        expected: baselineHashes[rel] ?? null,
        actual: snapshotHashes[rel] ?? null,
      });
    }
  }

  if (tamperedFiles.length > 0) {
    const violations = tamperedFiles.map(t => ({
      code: 'V3_LOCKED_FILE_TAMPERED',
      severity: 'critical',
      layer: 'L1_L2_lock_gate',
      file: t.file,
      reason: t.reason,
      expected: t.expected,
      actual: t.actual,
      message: `Locked file "${t.file}" violated byte-lock invariant (${t.reason})`,
    }));
    return {
      ok: false,
      gateVerdict: 'rejected',
      versionLabel,
      snapshotDir,
      sceneChanged: snapshotHashes['Scene.jsx'] !== baselineHashes['Scene.jsx'],
      lockedFilesIntact: false,
      unauthorizedFiles: tamperedFiles.map(t => t.file),
      baselineHashes,
      snapshotHashes,
      v1: null,
      violations,
    };
  }

  // Full single-snapshot V1 re-verification (MVP Spec §9: no partial checks, no rollback)
  const v1 = await runV1Verification(snapshotDir, v1Options);
  const sceneChanged = snapshotHashes['Scene.jsx'] !== baselineHashes['Scene.jsx'];

  return {
    ok: v1.ok,
    gateVerdict: v1.ok ? 'pass' : 'fail',
    versionLabel,
    snapshotDir,
    sceneChanged,
    noOp: !sceneChanged,
    lockedFilesIntact: true,
    unauthorizedFiles: [],
    baselineHashes,
    snapshotHashes,
    v1,
    violations: v1.diagnostics,
  };
}
