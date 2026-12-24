// V2: Binding-guided visual evidence pack builder + anti-circularity visual audit validator.
// Zero new npm deps, zero LLM API calls: uses Playwright Chromium (page.screenshot + HTML <canvas>).
// Strictly isolates manifest.json from Scene.jsx and rigPlan math formulas.

import { chromium } from 'playwright-core';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readJSON } from '../../../src/contracts.mjs';
import { publicAuthorBrief } from '../../../src/author.mjs';
import { compileRig } from '../compile.mjs';
import { extractStoryboardIdentities } from '../storyboard.mjs';
import { scanBindings } from '../../../scripts/relation-probe/binding/scan.mjs';
import {
  openProjectCaptureSession,
  resolveChromePath,
  selectVerificationFrames,
} from './v1-whitebox.mjs';

const TIME_EXPR_RE = /^([A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})?)(?:\+(\d+))?$/;

function ownerOf(key) {
  const dot = key.indexOf('.');
  return dot > 0 ? key.slice(0, dot) : key;
}

function refEntity(ref) {
  if (typeof ref !== 'string' || ref.startsWith('self.')) return null;
  const idx = ref.lastIndexOf('.');
  return idx > 0 ? ref.slice(0, idx) : null;
}

function resolveTimeBound(bound, events, frames, isEnd) {
  if (bound === undefined || bound === null) return isEnd ? frames : 0;
  if (Number.isInteger(bound)) return bound;
  if (typeof bound === 'string' && events) {
    const m = bound.match(TIME_EXPR_RE);
    if (m && Number.isInteger(events[m[1]])) {
      const val = events[m[1]] + (m[2] !== undefined ? Number(m[2]) : 0);
      return isEnd ? Math.min(frames, val) : val;
    }
  }
  return null;
}

function isWindowActiveAt(when, frame, events, frames) {
  if (!when) return true;
  const s = resolveTimeBound(when[0], events, frames, false);
  const e = resolveTimeBound(when[1], events, frames, true);
  if (s === null || e === null) return false;
  return frame >= s && frame < e;
}

function padFrame(frame, totalFrames) {
  const digits = Math.max(3, String(Math.max(0, totalFrames - 1)).length);
  return String(frame).padStart(digits, '0');
}

function padTwo(n) {
  return String(n).padStart(2, '0');
}

function clipBoxToStage(box, stageW, stageH) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return null;
  const x0 = Math.max(0, box[0]);
  const y0 = Math.max(0, box[1]);
  const x1 = Math.min(stageW, box[0] + box[2]);
  const y1 = Math.min(stageH, box[1] + box[3]);
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 2 || h < 2) return null;
  return { x0, y0, x1, y1, w, h };
}

function expandAndClipCrop(rect, stageW, stageH, { padRatio = 0.25, minPadPx = 28 } = {}) {
  const padX = Math.max(minPadPx, rect.w * padRatio);
  const padY = Math.max(minPadPx, rect.h * padRatio);
  const x0 = Math.max(0, Math.floor(rect.x0 - padX));
  const y0 = Math.max(0, Math.floor(rect.y0 - padY));
  const x1 = Math.min(stageW, Math.ceil(rect.x1 + padX));
  const y1 = Math.min(stageH, Math.ceil(rect.y1 + padY));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < 2 || h < 2) return null;
  return { x: x0, y: y0, w, h };
}

function extractActiveCrossOwnerPairsAtFrame(rigPlan, compiled, frame, declaredEntitiesSet) {
  const totalFrames = compiled.frames;
  const events = compiled.events;
  const pairs = new Map();

  const register = (a, b) => {
    if (!a || !b) return;
    const oa = ownerOf(a);
    const ob = ownerOf(b);
    if (oa === ob) return;
    if (!declaredEntitiesSet.has(oa) || !declaredEntitiesSet.has(ob)) return;
    const sorted = [oa, ob].sort();
    const key = `${sorted[0]}::${sorted[1]}`;
    if (!pairs.has(key)) pairs.set(key, sorted);
  };

  for (const r of rigPlan.relations ?? []) {
    if (!isWindowActiveAt(r.when, frame, events, totalFrames)) continue;
    if (r.type === 'attach') {
      register(r.child, r.parent);
    } else if (r.type === 'align') {
      register(refEntity(r.target), refEntity(r.ref));
    } else if (r.type === 'span') {
      register(r.entity, refEntity(r.startAnchor));
      register(r.entity, refEntity(r.endAnchor));
    } else if (r.type === 'couple') {
      register(refEntity(r.target), refEntity(r.source));
    } else if (r.type === 'reach') {
      register(r.limb, refEntity(r.rootAnchor));
      register(r.limb, refEntity(r.targetAnchor));
    }
  }

  return [...pairs.values()];
}

function chunkArray(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function renderGridSheetOnCanvas(canvasPage, frameDataUrls, tiles, options) {
  const neededFrames = [...new Set(tiles.map(t => t.frame))];
  const subsetImages = Object.fromEntries(neededFrames.map(f => [String(f), frameDataUrls.get(f)]));
  const dataUrl = await canvasPage.evaluate(
    async ({ images, tiles: tileSpecs, opts }) => {
      const {
        cols,
        tileW,
        tileH,
        headerH = 34,
        gap = 12,
        outerPad = 14,
        bg = '#12151C',
        tileBg = '#1C212B',
        headerBg = '#0D1017',
      } = opts;

      const loaded = new Map();
      await Promise.all(
        Object.entries(images).map(
          ([k, src]) =>
            new Promise((resolve, reject) => {
              const img = new Image();
              img.onload = () => {
                loaded.set(k, img);
                resolve();
              };
              img.onerror = () => reject(new Error(`Failed to decode image for frame ${k}`));
              img.src = src;
            })
        )
      );

      const rows = Math.max(1, Math.ceil(tileSpecs.length / cols));
      const cellW = tileW;
      const cellH = tileH + headerH;
      const canvasW = outerPad * 2 + cols * cellW + (cols - 1) * gap;
      const canvasH = outerPad * 2 + rows * cellH + (rows - 1) * gap;

      const canvas = document.getElementById('c');
      canvas.width = canvasW;
      canvas.height = canvasH;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, canvasW, canvasH);

      const PALETTE = [
        '#FF6B6B', '#4ECDC4', '#FFD166', '#A78BFA', '#38BDF8',
        '#F472B6', '#34D399', '#FB923C', '#C084FC', '#22D3EE',
      ];
      const colorForKey = key => {
        const owner = key.includes('.') ? key.slice(0, key.indexOf('.')) : key;
        let hash = 0;
        for (let i = 0; i < owner.length; i++) hash = (hash * 31 + owner.charCodeAt(i)) >>> 0;
        return PALETTE[hash % PALETTE.length];
      };

      for (let i = 0; i < tileSpecs.length; i++) {
        const t = tileSpecs[i];
        const col = i % cols;
        const row = Math.floor(i / cols);
        const x = outerPad + col * (cellW + gap);
        const y = outerPad + row * (cellH + gap);

        // Header bar
        ctx.fillStyle = headerBg;
        ctx.fillRect(x, y, cellW, headerH);
        ctx.fillStyle = '#F3F6FA';
        ctx.font = '600 15px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';
        ctx.textBaseline = 'middle';
        ctx.fillText(t.label, x + 10, y + headerH / 2, cellW - 20);

        // Image area
        const bodyY = y + headerH;
        ctx.fillStyle = tileBg;
        ctx.fillRect(x, bodyY, tileW, tileH);

        const img = loaded.get(String(t.frame));
        if (img) {
          const sx = t.crop ? t.crop.x : 0;
          const sy = t.crop ? t.crop.y : 0;
          const sw = t.crop ? t.crop.w : img.width;
          const sh = t.crop ? t.crop.h : img.height;

          const scale = Math.min(tileW / sw, tileH / sh);
          const dw = sw * scale;
          const dh = sh * scale;
          const dx = x + (tileW - dw) / 2;
          const dy = bodyY + (tileH - dh) / 2;

          ctx.drawImage(img, sx, sy, sw, sh, dx, dy, dw, dh);

          // Optional overlay boxes for binding identity verification sheet
          if (Array.isArray(t.overlays) && t.overlays.length > 0) {
            ctx.save();
            ctx.beginPath();
            ctx.rect(dx, dy, dw, dh);
            ctx.clip();

            for (const ov of t.overlays) {
              const [bx, by, bw, bh] = ov.box;
              const rx = dx + (bx - sx) * scale;
              const ry = dy + (by - sy) * scale;
              const rw = bw * scale;
              const rh = bh * scale;
              const colHex = colorForKey(ov.key);
              const isPart = ov.key.includes('.');

              ctx.strokeStyle = colHex;
              ctx.lineWidth = isPart ? 1.5 : 2.0;
              ctx.setLineDash(isPart ? [3, 3] : [7, 4]);
              ctx.strokeRect(rx, ry, rw, rh);
              ctx.setLineDash([]);

              // Compact readable label pill clamped inside tile
              ctx.font = '600 11px ui-monospace, SFMono-Regular, Menlo, monospace';
              const textW = ctx.measureText(ov.key).width;
              const pillW = textW + 8;
              const pillH = 15;
              const lx = Math.max(dx + 2, Math.min(dx + dw - pillW - 2, rx + (isPart ? 4 : 0)));
              const ly = Math.max(dy + 2, Math.min(dy + dh - pillH - 2, isPart ? ry + rh - pillH - 2 : ry - pillH - 1));

              ctx.fillStyle = 'rgba(13, 16, 23, 0.84)';
              ctx.fillRect(lx, ly, pillW, pillH);
              ctx.fillStyle = colHex;
              ctx.textBaseline = 'middle';
              ctx.fillText(ov.key, lx + 4, ly + pillH / 2);
            }
            ctx.restore();
          }
        }

        // Crisp cell border
        ctx.strokeStyle = '#2E3646';
        ctx.lineWidth = 1;
        ctx.strokeRect(x + 0.5, y + 0.5, cellW - 1, cellH - 1);
      }

      return canvas.toDataURL('image/png');
    },
    { images: subsetImages, tiles, opts: options }
  );

  const prefix = 'data:image/png;base64,';
  if (!dataUrl.startsWith(prefix)) throw new Error('Canvas failed to export PNG');
  return Buffer.from(dataUrl.slice(prefix.length), 'base64');
}

// ============================================================================
// V2 Visual Evidence Pack Builder
// ============================================================================
export async function buildV2EvidencePack(projectDir, v1Result, outDir, { frames = null, chromePath } = {}) {
  const direction = v1Result?.integrity?.direction ?? readJSON(join(projectDir, 'direction.json'));
  const compiled = v1Result?.integrity?.compiled ?? compileRig(direction.rigPlan);
  const identities = extractStoryboardIdentities(direction.storyboard);
  const declaredEntitiesSet = new Set(identities.entities);
  const declaredKeys = identities.keys;
  const totalFrames = compiled.frames;

  const targetFrames = frames
    ? [...new Set(frames)].sort((a, b) => a - b)
    : (v1Result?.frames?.length ? [...v1Result.frames] : selectVerificationFrames(direction, compiled));

  mkdirSync(join(outDir, 'full'), { recursive: true });
  mkdirSync(join(outDir, 'crops'), { recursive: true });
  mkdirSync(join(outDir, 'overlays'), { recursive: true });

  // Index V1 DOM samples if already available
  const v1SampleByFrame = new Map((v1Result?.dom?.samples ?? []).map(s => [s.frame, s]));

  const browser = await chromium.launch({ executablePath: resolveChromePath(chromePath), headless: true });
  try {
    const session = await openProjectCaptureSession(projectDir, { chromePath, browser });
    const frameDataUrls = new Map();
    const frameBoxesByFrame = new Map();
    const fullEntries = [];
    let stage = { width: direction.brief.delivery.width, height: direction.brief.delivery.height };
    let clock = { fps: compiled.fps, frames: totalFrames };

    try {
      const cap = await session.captureFrames(targetFrames, {
        inspectFrame: async (page, frame, meta) => {
          const pngBuf = await page.screenshot({ type: 'png' });
          const relFullPath = `full/f${padFrame(frame, totalFrames)}.png`;
          writeFileSync(join(outDir, relFullPath), pngBuf);
          frameDataUrls.set(frame, `data:image/png;base64,${pngBuf.toString('base64')}`);

          const existing = v1SampleByFrame.get(frame);
          let bindings;
          if (existing?.bindings) {
            bindings = existing.bindings;
          } else {
            bindings = await page.evaluate(scanBindings, declaredKeys);
          }

          // Map scanBindings boxes to stage coordinates
          const rect = await page.evaluate(() => {
            const st = document.getElementById('remotion-canvas')?.getBoundingClientRect();
            return st ? { x: st.x, y: st.y, w: st.width, h: st.height } : null;
          });
          const sx = rect?.w ? meta.width / rect.w : 1;
          const sy = rect?.h ? meta.height / rect.h : 1;
          const ox = rect?.x ?? 0;
          const oy = rect?.y ?? 0;

          const boxes = {};
          for (const b of bindings) {
            if (b.status === 'located' && Array.isArray(b.box)) {
              boxes[b.key] = [
                (b.box[0] - ox) * sx,
                (b.box[1] - oy) * sy,
                b.box[2] * sx,
                b.box[3] * sy,
              ];
            }
          }
          frameBoxesByFrame.set(frame, boxes);

          const beat = direction.storyboard.beats.find(b => frame >= b.start && frame < b.end);
          fullEntries.push({
            frame,
            beatId: beat?.id ?? null,
            fullImage: relFullPath,
          });
          return { relFullPath };
        },
      });
      stage = cap.stage;
      clock = cap.clock;
    } finally {
      await session.close();
    }

    const canvasPage = await browser.newPage();
    try {
      await canvasPage.setContent('<!doctype html><html><body style="margin:0;background:#12151C"><canvas id="c"></canvas></body></html>');

      // 1. Full contact sheet (full-contact-sheet.png)
      const fullCols = targetFrames.length <= 9 ? 3 : 4;
      const fullTiles = fullEntries.map(e => ({
        frame: e.frame,
        label: `[f=${padFrame(e.frame, totalFrames)}] ${e.beatId ?? ''}`.trim(),
        crop: null,
      }));
      const contactSheetBuf = await renderGridSheetOnCanvas(canvasPage, frameDataUrls, fullTiles, {
        cols: fullCols,
        tileW: 480,
        tileH: Math.round((480 * stage.height) / stage.width),
        headerH: 32,
        gap: 10,
        outerPad: 12,
      });
      writeFileSync(join(outDir, 'full-contact-sheet.png'), contactSheetBuf);

      // 2. Binding-guided single-entity high-res crops (crops/entities-sheet-*.png, max 9 tiles per sheet)
      const entityCropTiles = [];
      for (const e of fullEntries) {
        const boxes = frameBoxesByFrame.get(e.frame) ?? {};
        for (const entityId of identities.entities) {
          const rawBox = boxes[entityId];
          if (!rawBox) continue;
          const clipped = clipBoxToStage(rawBox, stage.width, stage.height);
          if (!clipped) continue;
          const crop = expandAndClipCrop(clipped, stage.width, stage.height, { padRatio: 0.25, minPadPx: 28 });
          if (!crop) continue;
          entityCropTiles.push({
            frame: e.frame,
            beatId: e.beatId,
            targetId: entityId,
            label: `[f=${padFrame(e.frame, totalFrames)}] ${entityId} (${e.beatId ?? 'beat'})`,
            crop,
          });
        }
      }

      const entitySheets = [];
      const entityChunks = chunkArray(entityCropTiles, 9);
      for (let i = 0; i < entityChunks.length; i++) {
        const chunk = entityChunks[i];
        const relPath = `crops/entities-sheet-${padTwo(i + 1)}.png`;
        const buf = await renderGridSheetOnCanvas(canvasPage, frameDataUrls, chunk, {
          cols: Math.min(3, chunk.length),
          tileW: 420,
          tileH: 420,
          headerH: 34,
          gap: 12,
          outerPad: 14,
        });
        writeFileSync(join(outDir, relPath), buf);
        entitySheets.push({
          path: relPath,
          tileCount: chunk.length,
          tiles: chunk.map((t, slot) => ({
            slot: slot + 1,
            frame: t.frame,
            beatId: t.beatId,
            targetId: t.targetId,
          })),
        });
      }

      // 3. Cross-subject interaction pair crops (crops/pairs-sheet-*.png, max 9 tiles per sheet)
      const directPairTiles = [];
      const stageWideSupportPairTiles = [];
      const stageWideThreshold = stage.width * 0.85;

      for (const e of fullEntries) {
        const boxes = frameBoxesByFrame.get(e.frame) ?? {};
        const activePairs = extractActiveCrossOwnerPairsAtFrame(direction.rigPlan, compiled, e.frame, declaredEntitiesSet);
        for (const [a, b] of activePairs) {
          const rawA = boxes[a];
          const rawB = boxes[b];
          if (!rawA || !rawB) continue;
          const clipA = clipBoxToStage(rawA, stage.width, stage.height);
          const clipB = clipBoxToStage(rawB, stage.width, stage.height);
          if (!clipA || !clipB) continue;

          const aWide = clipA.w >= stageWideThreshold;
          const bWide = clipB.w >= stageWideThreshold;
          if (!aWide && !bWide) {
            const unionRect = {
              x0: Math.min(clipA.x0, clipB.x0),
              y0: Math.min(clipA.y0, clipB.y0),
              x1: Math.max(clipA.x1, clipB.x1),
              y1: Math.max(clipA.y1, clipB.y1),
            };
            unionRect.w = unionRect.x1 - unionRect.x0;
            unionRect.h = unionRect.y1 - unionRect.y0;
            const crop = expandAndClipCrop(unionRect, stage.width, stage.height, { padRatio: 0.25, minPadPx: 28 });
            if (!crop) continue;
            directPairTiles.push({
              frame: e.frame,
              beatId: e.beatId,
              targetIds: [a, b],
              label: `[f=${padFrame(e.frame, totalFrames)}] ${a} + ${b} (${e.beatId ?? 'beat'})`,
              crop,
            });
          } else if (aWide !== bWide) {
            // Local contact crop for entity resting against a stage-wide surface (used if no direct pairs exist)
            const focal = aWide ? clipB : clipA;
            const surface = aWide ? clipA : clipB;
            const localUnion = {
              x0: focal.x0,
              x1: focal.x1,
              y0: Math.min(focal.y0, surface.y0),
              y1: Math.min(stage.height, Math.max(focal.y1, surface.y0 + 60)),
            };
            localUnion.w = localUnion.x1 - localUnion.x0;
            localUnion.h = localUnion.y1 - localUnion.y0;
            const crop = expandAndClipCrop(localUnion, stage.width, stage.height, { padRatio: 0.25, minPadPx: 28 });
            if (!crop) continue;
            stageWideSupportPairTiles.push({
              frame: e.frame,
              beatId: e.beatId,
              targetIds: [a, b],
              label: `[f=${padFrame(e.frame, totalFrames)}] ${a} + ${b} (${e.beatId ?? 'beat'})`,
              crop,
            });
          }
        }
      }

      const chosenPairTiles = directPairTiles.length > 0 ? directPairTiles : stageWideSupportPairTiles;
      const pairSheets = [];
      const pairChunks = chunkArray(chosenPairTiles, 9);
      for (let i = 0; i < pairChunks.length; i++) {
        const chunk = pairChunks[i];
        const relPath = `crops/pairs-sheet-${padTwo(i + 1)}.png`;
        const buf = await renderGridSheetOnCanvas(canvasPage, frameDataUrls, chunk, {
          cols: Math.min(3, chunk.length),
          tileW: 420,
          tileH: 420,
          headerH: 34,
          gap: 12,
          outerPad: 14,
        });
        writeFileSync(join(outDir, relPath), buf);
        pairSheets.push({
          path: relPath,
          tileCount: chunk.length,
          tiles: chunk.map((t, slot) => ({
            slot: slot + 1,
            frame: t.frame,
            beatId: t.beatId,
            targetIds: t.targetIds,
          })),
        });
      }

      // 4. Binding identity overlay verification sheet (overlays/overlay-sheet.png)
      const overlayTiles = fullEntries.map(e => {
        const boxes = frameBoxesByFrame.get(e.frame) ?? {};
        const overlays = [];
        for (const k of declaredKeys) {
          const box = boxes[k];
          if (!box) continue;
          const clipped = clipBoxToStage(box, stage.width, stage.height);
          if (!clipped) continue;
          overlays.push({ key: k, box: [clipped.x0, clipped.y0, clipped.w, clipped.h] });
        }
        return {
          frame: e.frame,
          label: `[f=${padFrame(e.frame, totalFrames)}] ${e.beatId ?? ''} (overlay)`.trim(),
          crop: null,
          overlays,
        };
      });
      const overlayBuf = await renderGridSheetOnCanvas(canvasPage, frameDataUrls, overlayTiles, {
        cols: fullCols,
        tileW: 600,
        tileH: Math.round((600 * stage.height) / stage.width),
        headerH: 32,
        gap: 10,
        outerPad: 12,
      });
      writeFileSync(join(outDir, 'overlays/overlay-sheet.png'), overlayBuf);

      // 5. Anti-circularity manifest.json: ONLY public brief, beat time windows, and image paths.
      // STRICTLY NO Scene.jsx source code and NO rigPlan mathematical definitions/formulas!
      const manifest = {
        version: 'v2-visual-pack-v1',
        brief: publicAuthorBrief(direction.brief),
        clock,
        stage,
        beats: direction.storyboard.beats.map(b => ({
          id: b.id,
          start: b.start,
          end: b.end,
          copy: b.copy,
          present: [...b.present],
        })),
        sampledFrames: fullEntries,
        evidence: {
          fullOnly: {
            contactSheet: 'full-contact-sheet.png',
            frames: fullEntries.map(e => e.fullImage),
          },
          bindingGuided: {
            contactSheet: 'full-contact-sheet.png',
            entitySheets,
            pairSheets,
            overlaySheet: 'overlays/overlay-sheet.png',
            declaredIdentities: {
              entities: [...identities.entities],
              parts: [...identities.parts],
            },
          },
        },
      };
      writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

      return {
        ok: true,
        outDir,
        manifestPath: join(outDir, 'manifest.json'),
        manifest,
        counts: {
          fullFrames: fullEntries.length,
          entityCrops: entityCropTiles.length,
          entitySheets: entitySheets.length,
          pairCrops: chosenPairTiles.length,
          pairSheets: pairSheets.length,
          overlayFrames: overlayTiles.length,
        },
      };
    } finally {
      await canvasPage.close();
    }
  } finally {
    await browser.close();
  }
}

// ============================================================================
// V2 Blind Visual Audit JSON Validator
// ============================================================================
export const V2_AUDIT_ENUMS = Object.freeze({
  mode: ['full_only', 'binding_guided'],
  verdict: ['pass', 'fail', 'needs_review'],
  severity: ['critical', 'major', 'minor'],
  category: [
    'brief_violation',
    'visual_coherence',
    'binding_mismatch',
    'anatomy_prop',
    'occlusion',
    'continuity',
    'typography_loop',
  ],
  sourceAuthority: ['brief', 'visual_coherence', 'author_commitment'],
  suspectedLayer: ['L3_drawing', 'L2_relation', 'L1_event', 'binding_only', 'unknown'],
  bindingStatus: ['confirmed', 'binding_mismatch', 'unclear'],
});

const VAGUE_TARGET_IDS = new Set(['all', 'everything', 'scene', 'video', 'whole', 'general', 'unknown', 'n/a', 'none']);
const IMAGE_PATH_RE = /\.(png|jpe?g|webp)$/i;

export function validateVisualAudit(report, { manifest = null } = {}) {
  const errors = [];
  const fail = (path, code, message) => errors.push({ path, code, message });

  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    fail('$', 'V2_AUDIT_INVALID_TYPE', 'Visual audit report must be a JSON object');
    return { ok: false, errors };
  }

  if (!V2_AUDIT_ENUMS.mode.includes(report.mode)) {
    fail('mode', 'V2_AUDIT_INVALID_ENUM', `mode must be one of ${V2_AUDIT_ENUMS.mode.join(', ')}`);
  }
  if (!V2_AUDIT_ENUMS.verdict.includes(report.verdict)) {
    fail('verdict', 'V2_AUDIT_INVALID_ENUM', `verdict must be one of ${V2_AUDIT_ENUMS.verdict.join(', ')}`);
  }

  if (!Array.isArray(report.issues)) {
    fail('issues', 'V2_AUDIT_MISSING_FIELD', 'issues must be an array');
  }

  if (!Array.isArray(report.bindingIdentityCheck)) {
    fail('bindingIdentityCheck', 'V2_AUDIT_MISSING_FIELD', 'bindingIdentityCheck must be an array');
  } else {
    if (report.mode === 'binding_guided' && report.bindingIdentityCheck.length === 0) {
      fail(
        'bindingIdentityCheck',
        'V2_AUDIT_EMPTY_BINDING_CHECK',
        'binding_guided mode requires non-empty bindingIdentityCheck[] verified against overlays/overlay-sheet.png'
      );
    }
    report.bindingIdentityCheck.forEach((entry, idx) => {
      const p = `bindingIdentityCheck[${idx}]`;
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        fail(p, 'V2_AUDIT_INVALID_BINDING_CHECK', 'bindingIdentityCheck entry must be an object');
        return;
      }
      if (typeof entry.key !== 'string' || !entry.key.trim()) {
        fail(`${p}.key`, 'V2_AUDIT_MISSING_FIELD', 'bindingIdentityCheck entry requires non-empty key');
      }
      if (!V2_AUDIT_ENUMS.bindingStatus.includes(entry.status)) {
        fail(
          `${p}.status`,
          'V2_AUDIT_INVALID_ENUM',
          `bindingIdentityCheck status must be one of ${V2_AUDIT_ENUMS.bindingStatus.join(', ')}`
        );
      }
      if (!Array.isArray(entry.frames) || entry.frames.length === 0 || !entry.frames.every(f => Number.isInteger(f) && f >= 0)) {
        fail(`${p}.frames`, 'V2_AUDIT_UNLOCATED_BINDING', 'bindingIdentityCheck requires non-empty array of non-negative integer frames');
      }
      if (typeof entry.evidenceImage !== 'string' || !IMAGE_PATH_RE.test(entry.evidenceImage.trim())) {
        fail(`${p}.evidenceImage`, 'V2_AUDIT_UNLOCATED_BINDING', 'bindingIdentityCheck requires concrete image path evidenceImage');
      }
      if (entry.status !== 'confirmed' && (typeof entry.note !== 'string' || entry.note.trim().length < 4)) {
        fail(`${p}.note`, 'V2_AUDIT_MISSING_FIELD', 'non-confirmed bindingIdentityCheck requires explanatory note');
      }
    });
  }

  const seenIssueIds = new Set();
  const knownImages = manifest
    ? new Set([
        manifest.evidence?.fullOnly?.contactSheet,
        ...(manifest.evidence?.fullOnly?.frames ?? []),
        manifest.evidence?.bindingGuided?.overlaySheet,
        ...(manifest.evidence?.bindingGuided?.entitySheets ?? []).map(s => s.path),
        ...(manifest.evidence?.bindingGuided?.pairSheets ?? []).map(s => s.path),
      ].filter(Boolean))
    : null;

  let hasBlockingIssue = false;
  if (Array.isArray(report.issues)) {
    report.issues.forEach((issue, idx) => {
      const p = `issues[${idx}]`;
      if (!issue || typeof issue !== 'object' || Array.isArray(issue)) {
        fail(p, 'V2_AUDIT_INVALID_ISSUE', 'Issue entry must be an object');
        return;
      }

      if (typeof issue.id !== 'string' || !issue.id.trim()) {
        fail(`${p}.id`, 'V2_AUDIT_MISSING_FIELD', 'Issue requires non-empty string id');
      } else if (seenIssueIds.has(issue.id)) {
        fail(`${p}.id`, 'V2_AUDIT_DUPLICATE_ID', `Duplicate issue id: ${issue.id}`);
      } else {
        seenIssueIds.add(issue.id);
      }

      if (!V2_AUDIT_ENUMS.severity.includes(issue.severity)) {
        fail(`${p}.severity`, 'V2_AUDIT_INVALID_ENUM', `severity must be one of ${V2_AUDIT_ENUMS.severity.join(', ')}`);
      } else if (issue.severity === 'critical' || issue.severity === 'major') {
        hasBlockingIssue = true;
      }

      if (!V2_AUDIT_ENUMS.category.includes(issue.category)) {
        fail(`${p}.category`, 'V2_AUDIT_INVALID_ENUM', `category must be one of ${V2_AUDIT_ENUMS.category.join(', ')}`);
      }

      if (!V2_AUDIT_ENUMS.sourceAuthority.includes(issue.sourceAuthority)) {
        fail(
          `${p}.sourceAuthority`,
          'V2_AUDIT_INVALID_ENUM',
          `sourceAuthority must be one of ${V2_AUDIT_ENUMS.sourceAuthority.join(', ')}`
        );
      }

      if (
        !Array.isArray(issue.targetIds) ||
        issue.targetIds.length === 0 ||
        issue.targetIds.some(t => typeof t !== 'string' || !t.trim() || VAGUE_TARGET_IDS.has(t.trim().toLowerCase()))
      ) {
        fail(
          `${p}.targetIds`,
          'V2_AUDIT_UNLOCATED_ISSUE',
          'Issue requires non-empty concrete targetIds[] (vague placeholders like "all"/"scene"/"video" are forbidden)'
        );
      }

      if (!Array.isArray(issue.frames) || issue.frames.length === 0 || !issue.frames.every(f => Number.isInteger(f) && f >= 0)) {
        fail(
          `${p}.frames`,
          'V2_AUDIT_UNLOCATED_ISSUE',
          'Issue requires non-empty array of non-negative integer frame numbers'
        );
      }

      if (typeof issue.evidenceImage !== 'string' || !IMAGE_PATH_RE.test(issue.evidenceImage.trim())) {
        fail(
          `${p}.evidenceImage`,
          'V2_AUDIT_UNLOCATED_ISSUE',
          'Issue requires concrete evidenceImage path ending in .png/.jpg/.webp'
        );
      } else if (knownImages && !knownImages.has(issue.evidenceImage.trim())) {
        fail(
          `${p}.evidenceImage`,
          'V2_AUDIT_UNKNOWN_IMAGE',
          `evidenceImage "${issue.evidenceImage}" is not listed in pack manifest`
        );
      }

      if (typeof issue.observation !== 'string' || issue.observation.trim().length < 8) {
        fail(`${p}.observation`, 'V2_AUDIT_VAGUE_TEXT', 'Issue requires concrete pixel observation (>= 8 chars)');
      }
      if (typeof issue.expected !== 'string' || issue.expected.trim().length < 8) {
        fail(`${p}.expected`, 'V2_AUDIT_VAGUE_TEXT', 'Issue requires concrete expected visual requirement (>= 8 chars)');
      }

      if (!V2_AUDIT_ENUMS.suspectedLayer.includes(issue.suspectedLayer)) {
        fail(
          `${p}.suspectedLayer`,
          'V2_AUDIT_INVALID_ENUM',
          `suspectedLayer must be one of ${V2_AUDIT_ENUMS.suspectedLayer.join(', ')}`
        );
      }
    });
  }

  if (report.verdict === 'pass' && hasBlockingIssue) {
    fail('verdict', 'V2_AUDIT_VERDICT_CONFLICT', 'verdict cannot be "pass" when critical or major issues are present');
  }

  return { ok: errors.length === 0, errors };
}
