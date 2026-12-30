// Code2Video v5 Step 3 — Unit & Adversarial Negative-Case Tests for Diffusion Model Tooling
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from 'playwright-core';
import { resolveChromePath } from '../rig/verify/v1-whitebox.mjs';
import { decodePngRgba } from '../v3/v1-monitor.mjs';
import {
  checkImageTextLeak,
  closeOcrWorker,
  encodePngRgba,
  generateLevel4BoundedClip,
  lookupCachedAsset,
  prepareDiffusionRequest,
  registerGeneratedAsset,
  removeSolidBackdropToRgbaPng,
} from './diffusion-tool.mjs';

function makeSolidSpritePng(width, height, bgRgb, fgRgb) {
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      const inCircle = Math.hypot(x - width / 2, y - height / 2) < Math.min(width, height) * 0.28;
      // Add an interior pixel matching bgRgb to test flood-fill does NOT punch holes inside the subject!
      const innerSpot = Math.hypot(x - width / 2, y - height / 2) < 8;
      const rgb = inCircle ? (innerSpot ? bgRgb : fgRgb) : bgRgb;
      rgba[o] = rgb[0]; rgba[o + 1] = rgb[1]; rgba[o + 2] = rgb[2]; rgba[o + 3] = 255;
    }
  }
  return encodePngRgba(width, height, rgba);
}

test('Diffusion L2: chroma extraction clears enclosed pure green-screen holes while preserving non-chroma white interiors and muted greens', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'c2v-v5-diff-l2-'));
  try {
    // 1. Chroma green screen: exterior green + enclosed pure #00FF00 center hole (e.g. gap between arms/legs) MUST clear,
    //    while orange ring body AND muted olive-green detail [95, 130, 85] stay opaque!
    const srcGreen = join(tmp, 'sprite_green.png');
    const dstGreen = join(tmp, 'sprite_green_rgba.png');
    const w = 120, h = 120;
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const o = (y * w + x) * 4;
        const d = Math.hypot(x - w / 2, y - h / 2);
        let rgb = [0, 255, 0];
        if (d < 34) rgb = [220, 90, 40]; // orange body
        if (Math.hypot(x - 42, y - 60) < 5) rgb = [95, 130, 85]; // muted natural olive detail inside body
        if (d < 10) rgb = [0, 255, 0]; // enclosed pure chroma-green hole
        rgba[o] = rgb[0]; rgba[o + 1] = rgb[1]; rgba[o + 2] = rgb[2]; rgba[o + 3] = 255;
      }
    }
    writeFileSync(srcGreen, encodePngRgba(w, h, rgba));
    const gMetrics = removeSolidBackdropToRgbaPng(srcGreen, dstGreen, { keyMode: 'green' });
    assert.ok(gMetrics.transparentCoverage > 0.65, `Expected exterior+hole green removed, got ${gMetrics.transparentCoverage}`);
    assert.ok(gMetrics.interiorChromaHolePx > 200, `Expected enclosed chroma-green hole cleared, got ${gMetrics.interiorChromaHolePx}`);

    const outGreen = decodePngRgba(readFileSyncHelper(dstGreen));
    assert.equal(outGreen.rgba[(2 * w + 2) * 4 + 3], 0, 'exterior corner must be transparent');
    assert.equal(outGreen.rgba[(60 * w + 80) * 4 + 3], 255, 'subject body must stay opaque');
    assert.equal(outGreen.rgba[(60 * w + 42) * 4 + 3], 255, 'muted olive detail inside subject must stay opaque');
    assert.equal(outGreen.rgba[(60 * w + 60) * 4 + 3], 0, 'enclosed pure chroma-green hole must be removed');

    // 2. Non-chroma white backdrop: interior white highlight/eyeball MUST stay opaque (border BFS only)!
    const srcWhite = join(tmp, 'sprite_white.png');
    const dstWhite = join(tmp, 'sprite_white_rgba.png');
    writeFileSync(srcWhite, makeSolidSpritePng(120, 120, [255, 255, 255], [40, 80, 180]));
    const wMetrics = removeSolidBackdropToRgbaPng(srcWhite, dstWhite, { keyMode: 'white' });
    assert.equal(wMetrics.interiorChromaHolePx, 0, 'white backdrop must not punch interior white highlights');
    const outWhite = decodePngRgba(readFileSyncHelper(dstWhite));
    assert.equal(outWhite.rgba[(2 * 120 + 2) * 4 + 3], 0, 'exterior white corner must be transparent');
    assert.equal(outWhite.rgba[(60 * 120 + 40) * 4 + 3], 255, 'blue body must stay opaque');
    assert.equal(outWhite.rgba[(60 * 120 + 60) * 4 + 3], 255, 'interior white highlight must stay opaque');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

import { readFileSync as readFileSyncHelper } from 'node:fs';

test('Diffusion L3 + Cache + Real OCR Text-Free Guard: caches identically, invalidates on 1px control change, rejects leaked text', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'c2v-v5-diff-l3-'));
  const browser = await chromium.launch({ executablePath: resolveChromePath(), headless: true });
  try {
    const ctrlA = join(tmp, 'ctrl_a.png');
    const ctrlB = join(tmp, 'ctrl_b.png');
    writeFileSync(ctrlA, makeSolidSpritePng(160, 90, [240, 240, 240], [40, 40, 40]));
    writeFileSync(ctrlB, makeSolidSpritePng(160, 90, [240, 240, 240], [41, 40, 40])); // 1-channel pixel change!

    const cleanArt = join(tmp, 'clean_art.png');
    const textLeakArt = join(tmp, 'text_leak.png');
    writeFileSync(cleanArt, makeSolidSpritePng(320, 180, [230, 210, 180], [90, 120, 160]));

    // Render real high-contrast leaked text PNG via headless Chrome for true OCR negative-case testing!
    const page = await browser.newPage({ viewport: { width: 480, height: 180 } });
    await page.setContent(`<html><body style="margin:0;background:#fff;display:flex;align-items:center;justify-content:center;height:180px;font:700 44px sans-serif;color:#111;">1889 STARRY NIGHT</body></html>`);
    await page.screenshot({ path: textLeakArt });

    const cacheDir = join(tmp, 'cache');

    // 1. Clean artwork passes OCR & registers into deterministic cache
    const req1 = prepareDiffusionRequest({
      cacheDir,
      logicalId: 'shot_08_bg',
      level: 'L3',
      prompt: 'Post-Impressionist swirling night sky oil painting',
      controlImagePath: ctrlA,
      seed: 101,
    });
    assert.equal(req1.cacheHit, false);
    assert.ok(req1.effectivePrompt.includes('STRICTLY NO text'));

    const rec = await registerGeneratedAsset({
      cacheDir,
      logicalId: 'shot_08_bg',
      spec: req1.spec,
      sourceImagePath: cleanArt,
      verifyTextFree: true,
      strictTextFree: true,
    });
    assert.equal(rec.ocrReport.clean, true);

    // 2. Identical request hits cache (zero drift!)
    const reqHit = prepareDiffusionRequest({
      cacheDir,
      logicalId: 'shot_08_bg',
      level: 'L3',
      prompt: 'Post-Impressionist swirling night sky oil painting',
      controlImagePath: ctrlA,
      seed: 101,
    });
    assert.equal(reqHit.cacheHit, true);
    assert.equal(reqHit.record.fileSha256, rec.fileSha256);

    // 3. Changing control image by 1 pixel invalidates assetKey -> cache MISS!
    const reqMiss = prepareDiffusionRequest({
      cacheDir,
      logicalId: 'shot_08_bg',
      level: 'L3',
      prompt: 'Post-Impressionist swirling night sky oil painting',
      controlImagePath: ctrlB,
      seed: 101,
    });
    assert.equal(reqMiss.cacheHit, false);
    assert.notEqual(reqMiss.assetKey, req1.assetKey);

    // 4. ADVERSARIAL NEGATIVE CASE: generated image with leaked text MUST be rejected by OCR guard!
    const leakCheck = await checkImageTextLeak(textLeakArt);
    assert.equal(leakCheck.clean, false, `Expected OCR guard to catch leaked text, got ${JSON.stringify(leakCheck)}`);
    await assert.rejects(
      () =>
        registerGeneratedAsset({
          cacheDir,
          logicalId: 'bad_leak',
          spec: reqMiss.spec,
          sourceImagePath: textLeakArt,
          verifyTextFree: true,
          strictTextFree: true,
        }),
      (err) => err.code === 'DIFFUSION_TEXT_LEAK'
    );

    // 5. Level 4 fail-closed honesty: unconfigured provider MUST throw UNCONFIGURED_VIDEO_DIFFUSION_PROVIDER!
    assert.throws(
      () =>
        generateLevel4BoundedClip({
          cacheDir,
          logicalId: 'cat_leap_clip',
          prompt: 'Orange cat leaping onto wooden desk',
          startFramePngPath: cleanArt,
          durationSec: 1.5,
        }),
      (err) => err.code === 'UNCONFIGURED_VIDEO_DIFFUSION_PROVIDER'
    );
  } finally {
    await browser.close();
    await closeOcrWorker();
    rmSync(tmp, { recursive: true, force: true });
  }
});
