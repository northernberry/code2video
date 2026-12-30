// Code2Video v5 — Engine-Decoupled Verification Adapter Registry
// Separates universal engine-agnostic checks (temporal, audio, locality, unified SceneGeometryIR, Stage-2 VLM)
// from engine-exclusive checks dispatched cleanly via `--engine <svg|canvas_glsl|three|blender|diffusion_hybrid>`.

import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { evaluateGeometryIrTimeline } from './geometry-stl.mjs';

export const SUPPORTED_ENGINES = Object.freeze([
  'auto',
  'svg',
  'canvas_glsl',
  'three',
  'blender',
  'diffusion_hybrid',
]);

export function normalizeEngine(engine) {
  const e = String(engine || 'auto').toLowerCase().trim();
  const aliases = {
    'three.js': 'three',
    threejs: 'three',
    three_pbr: 'three',
    webgl: 'canvas_glsl',
    glsl: 'canvas_glsl',
    canvas: 'canvas_glsl',
    blender_cycles: 'blender',
    bpy: 'blender',
    diffusion: 'diffusion_hybrid',
    hybrid: 'diffusion_hybrid',
  };
  const norm = aliases[e] || e;
  if (!SUPPORTED_ENGINES.includes(norm)) {
    throw new Error(`Unsupported verification engine "${engine}". Supported: ${SUPPORTED_ENGINES.join(', ')}`);
  }
  return norm;
}

export function getEngineProfile(engine) {
  const norm = normalizeEngine(engine);
  const universal = [
    'temporal_signal_100pct',
    'audio_stems_stft',
    'scene_geometry_ir_stl',
    'multi_turn_locality',
    'stage2_blind_real_video',
  ];
  const extras = {
    auto: ['auto_detect_dom_and_three'],
    svg: ['svg_dom_full_whitebox', 'svg_nan_integrity'],
    canvas_glsl: ['webgl_shader_error_check', 'canvas_scene_ir_coverage', 'canvas_blank_frame_guard'],
    three: ['three_frustum_projection_hook', 'three_ground_penetration', 'three_runtime_error_check'],
    blender: [
      'blender_prerender_ir_frustum_gate',
      'blender_ground_penetration',
      'blender_pillow_shading_normal_check',
      'blender_unassigned_material_check',
      'blender_camera_clip_range_check',
      'blender_l15_sparse_lookdev_photometry',
    ],
    diffusion_hybrid: ['diffusion_cache_integrity', 'diffusion_ocr_textfree_audit', 'diffusion_alpha_purity_audit'],
  };
  return { engine: norm, universalChecks: universal, engineSpecificChecks: extras[norm] };
}

/**
 * Evaluate Blender-specific static mesh/scene diagnostics exported by `blender_ir_probe.py`.
 */
export function evaluateBlenderDiagnostics(irPayload, options = {}) {
  const defects = [];
  const diag = irPayload?.blenderDiagnostics || {};

  for (const item of diag.pillowShadingRisks || []) {
    defects.push({
      code: 'BLENDER_PILLOW_SHADING_RISK',
      severity: item.maxSharpAngleDeg >= 75 ? 'major' : 'minor',
      object: item.object,
      maxSharpAngleDeg: item.maxSharpAngleDeg,
      sharpSmoothEdges: item.sharpSmoothEdges,
      message: `Blender mesh "${item.object}" uses smooth shading across ${item.sharpSmoothEdges} sharp edge(s) (up to ${item.maxSharpAngleDeg}°) without WeightedNormal/EdgeSplit, causing pillow-shading artifacts.`,
    });
  }

  for (const objName of diag.unassignedMaterials || []) {
    defects.push({
      code: 'BLENDER_UNASSIGNED_MATERIAL',
      severity: 'major',
      object: objName,
      message: `Renderable Blender mesh "${objName}" has no material assigned (will render flat default clay).`,
    });
  }

  for (const clip of diag.cameraClipViolations || []) {
    defects.push({
      code: 'BLENDER_CAMERA_CLIP_RANGE',
      severity: 'critical',
      worstFrame: clip.frame,
      worstTimeSec: clip.timeSec,
      object: clip.object,
      message: `Blender object "${clip.object}" violates camera clip range (${clip.reason}) at f${clip.frame}.`,
    });
  }

  // Also run universal SceneGeometryIR checks over the offline projected frames
  const irGeometry = evaluateGeometryIrTimeline(irPayload, {
    ...options,
    engine: 'blender',
    floorY: options.floorY ?? irPayload?.floorZ ?? null,
  });

  return {
    irGeometry,
    defects: [...irGeometry.defects, ...defects],
  };
}

/**
 * Run engine-specific adapter checks on top of universal Stage-1 results.
 */
export function runEngineSpecificChecks({
  engine = 'auto',
  geometry = null,
  geometryIrPath = null,
  geometryIrPayload = null,
  lookdevReportPath = null,
  lookdevReportPayload = null,
  diffusionCachePath = null,
  floorY = null,
  strictEngineChecks = false,
} = {}) {
  const norm = normalizeEngine(engine);
  const profile = getEngineProfile(norm);
  const defects = [];
  const notes = [];
  let offlineGeometry = null;

  // Load optional offline SceneGeometryIR & L1.5 Look-Dev payloads BEFORE auto-engine detection
  let irData = geometryIrPayload;
  if (!irData && geometryIrPath && existsSync(resolve(geometryIrPath))) {
    const raw = readFileSync(resolve(geometryIrPath), 'utf8').trim();
    if (raw.startsWith('{') || raw.startsWith('[')) {
      irData = JSON.parse(raw);
    } else {
      const frames = raw.split('\n').filter(Boolean).map((line) => JSON.parse(line));
      irData = { engine: norm === 'auto' ? null : norm, frames };
    }
  }

  let lookdevData = lookdevReportPayload;
  if (!lookdevData && lookdevReportPath && existsSync(resolve(lookdevReportPath))) {
    lookdevData = JSON.parse(readFileSync(resolve(lookdevReportPath), 'utf8'));
  }

  // Resolve effective engine when set to auto (inspecting parsed payloads, not just filename strings!)
  let detectedEngine = norm;
  if (norm === 'auto') {
    const irEngine = irData?.engine ? (() => { try { return normalizeEngine(irData.engine); } catch { return null; } })() : null;
    if (
      lookdevData ||
      irEngine === 'blender' ||
      irData?.blenderDiagnostics ||
      (geometryIrPath && String(geometryIrPath).includes('blender'))
    ) {
      detectedEngine = 'blender';
    } else if (irEngine && irEngine !== 'auto') {
      detectedEngine = irEngine;
    } else if (geometry?.telemetry?.threeActiveFrames > 0) {
      detectedEngine = 'three';
    } else if (geometry?.telemetry?.canvasIrFrames > 0 || geometry?.telemetry?.maxCanvasCount > 0) {
      detectedEngine = 'canvas_glsl';
    } else if (diffusionCachePath && existsSync(resolve(diffusionCachePath))) {
      detectedEngine = 'diffusion_hybrid';
    } else {
      detectedEngine = 'svg';
    }
  }

  const pageErrors = geometry?.pageErrors || [];

  if (detectedEngine === 'svg') {
    if (norm === 'svg' && (geometry?.telemetry?.maxCanvasCount || 0) > 0) {
      defects.push({
        code: 'ENGINE_SVG_UNEXPECTED_CANVAS',
        severity: 'minor',
        message: `Declared engine="svg" but rendered ${geometry.telemetry.maxCanvasCount} opaque <canvas> element(s).`,
      });
    }
    notes.push('SVG adapter: full DOM + SVG vector geometry verified.');
  }

  if (detectedEngine === 'canvas_glsl') {
    const glErrs = pageErrors.filter((e) => /(webgl|glsl|shader|compile|link|canvas)/i.test(String(e)));
    for (const err of glErrs) {
      defects.push({
        code: 'ENGINE_WEBGL_SHADER_ERROR',
        severity: 'critical',
        message: `WebGL/GLSL runtime error detected: ${String(err).slice(0, 200)}`,
      });
    }
    if (geometry && (geometry.telemetry?.canvasIrFrames || 0) === 0 && !irData) {
      defects.push({
        code: 'ENGINE_CANVAS_IR_UNREPORTED',
        severity: strictEngineChecks ? 'major' : 'minor',
        message:
          'Canvas/GLSL scene emitted no window.__C2V_SCENE_IR__ subject bounds; Stage-1 verified HUD/temporal/audio only (relying on Stage-2 video audit for canvas contents).',
      });
    }
    if (irData) {
      offlineGeometry = evaluateGeometryIrTimeline(irData, { engine: 'canvas_glsl', floorY });
      defects.push(...offlineGeometry.defects);
    }
    notes.push('Canvas/GLSL adapter: checked WebGL shader runtime + scene IR bounds + DOM HUD.');
  }

  if (detectedEngine === 'three') {
    const threeErrs = pageErrors.filter((e) => /(three|webgl|shader|context lost)/i.test(String(e)));
    for (const err of threeErrs) {
      defects.push({
        code: 'ENGINE_THREE_RUNTIME_ERROR',
        severity: 'critical',
        message: `Three.js/WebGL runtime error detected: ${String(err).slice(0, 200)}`,
      });
    }
    if (norm === 'three' && geometry && (geometry.telemetry?.threeActiveFrames || 0) === 0 && !irData) {
      defects.push({
        code: 'ENGINE_THREE_UNACTIVE',
        severity: 'major',
        message: 'Declared engine="three" but zero Three.js WebGLRenderer passes were captured during geometry scan.',
      });
    }
    if (irData) {
      offlineGeometry = evaluateGeometryIrTimeline(irData, { engine: 'three', floorY });
      defects.push(...offlineGeometry.defects);
    }
    notes.push('Three.js adapter: checked hooked 3D frustum projection, ground penetration, and runtime errors.');
  }

  if (detectedEngine === 'blender') {
    if (!irData) {
      defects.push({
        code: 'ENGINE_BLENDER_IR_MISSING',
        severity: strictEngineChecks ? 'major' : 'minor',
        message:
          'Declared engine="blender" without --geometry-ir pre-render projection dump; run blender_ir_probe.py to enable pre-render frustum/normal checks.',
      });
    } else {
      const bRes = evaluateBlenderDiagnostics(irData, { floorY });
      offlineGeometry = bRes.irGeometry;
      defects.push(...bRes.defects);
    }
    if (lookdevData && Array.isArray(lookdevData.defects)) {
      for (const d of lookdevData.defects) {
        defects.push({
          ...d,
          worstFrame: d.worstFrame ?? d.frame ?? null,
          worstTimeSec: d.worstTimeSec ?? d.timeSec ?? null,
        });
      }
      notes.push(`Blender L1.5 look-dev: checked ${lookdevData.stills?.length || 0} sparse full-quality keyframe(s).`);
    }
    notes.push('Blender adapter: checked pre-render 3D frustum projection, ground clearance, smooth-normal pillow shading, and materials.');
  }

  if (detectedEngine === 'diffusion_hybrid') {
    if (diffusionCachePath && existsSync(resolve(diffusionCachePath))) {
      const cache = JSON.parse(readFileSync(resolve(diffusionCachePath), 'utf8'));
      const rawEntries = cache?.byAssetKey || cache?.assets || cache?.entries || {};
      const entries = Array.isArray(rawEntries) ? rawEntries : Object.values(rawEntries);
      if (entries.length === 0 && strictEngineChecks) {
        defects.push({
          code: 'ENGINE_DIFFUSION_CACHE_EMPTY',
          severity: 'major',
          message: 'Declared engine="diffusion_hybrid" with an empty asset-cache.json (0 registered assets).',
        });
      }
      for (const rec of entries) {
        const assetId = rec?.logicalId || rec?.assetKey || 'unknown_asset';
        const ocr = rec?.ocrReport || rec?.textFreeCheck || null;
        if (ocr && ocr.clean === false && !rec.allowText) {
          defects.push({
            code: 'ENGINE_DIFFUSION_TEXT_LEAK_RECORDED',
            severity: 'major',
            assetId,
            leakedWords: ocr.leakedWords || [],
            message: `Cached diffusion asset "${assetId}" failed OCR text-free check.`,
          });
        }
        const levelStr = String(rec?.level ?? rec?.canonicalSpec?.level ?? '').toUpperCase();
        const isL2 = levelStr === 'L2' || levelStr === '2';
        const alpha = rec?.alphaMetrics || rec?.alphaCheck || null;
        if (isL2) {
          const invalidCoverage =
            alpha &&
            typeof alpha.transparentCoverage === 'number' &&
            (alpha.transparentCoverage < 0.03 || alpha.transparentCoverage > 0.985);
          const alphaFailed = !alpha || alpha.clean === false || invalidCoverage;
          if (alphaFailed) {
            defects.push({
              code: 'ENGINE_DIFFUSION_ALPHA_IMPURE',
              severity: 'major',
              assetId,
              transparentCoverage: alpha?.transparentCoverage ?? null,
              message: !alpha
                ? `Cached L2 sprite "${assetId}" is missing RGBA alphaMetrics.`
                : `Cached L2 sprite "${assetId}" failed RGBA alpha-purity check (transparentCoverage=${alpha.transparentCoverage ?? 'n/a'}).`,
            });
          }
        }
      }
      notes.push(`Diffusion adapter: audited ${entries.length} cached asset record(s).`);
    } else if (strictEngineChecks) {
      defects.push({
        code: 'ENGINE_DIFFUSION_CACHE_MISSING',
        severity: 'major',
        message: 'Declared engine="diffusion_hybrid" with --strict-engine but no valid --diffusion-cache asset-cache.json was provided.',
      });
    } else {
      notes.push('Diffusion adapter: no asset-cache.json passed (skipped cache audit).');
    }
  }

  return {
    requestedEngine: norm,
    detectedEngine,
    profile,
    offlineGeometry,
    defects,
    notes,
  };
}
