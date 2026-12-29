// Code2Video v3.0 Lightweight Scene Runtime (bundled into packaged projects as c2v-runtime.js).
// Zero external dependencies; works identically in Node unit tests and headless Chromium / Remotion.
//
// Exports:
//  - retime(editFrame, segments): piecewise local time-warping utility (rate in {0} U [0.25, 4], freeze, loop)
//  - invertRetime(worldFrame, segments): inverse mapping for diegetic SFX (returns smallest preimage on freeze)
//  - createClockView(timeline, frame): read-only symbolic clock facade over compiled STN timeline
//  - createC2VHooks(frame): thin instrumentation (c2v.text, c2v.param, c2v.registerMinDur, c2v.isTextAblated)

export function validateRetimeRate(rate) {
  if (!Number.isFinite(rate)) throw new Error(`retime rate must be finite, got ${rate}`);
  if (rate === 0) return 0;
  if (rate < 0.25 || rate > 4.0) {
    throw new Error(`retime rate must be 0 (freeze) or within [0.25, 4.0], got ${rate}`);
  }
  return rate;
}

/**
 * Piecewise linear local time-warping utility mapping editFrame -> worldFrame.
 * Each segment: { editStart, editEnd, rate, worldStart?, loopPeriod? }
 * - If worldStart is omitted, segments chain continuously from the prior segment's ending worldFrame.
 * - rate === 0 holds worldFrame constant (freeze-frame explanation).
 * - loopPeriod > 0 wraps output modulo loopPeriod (seamless periodic cycle clock).
 */
export function retime(editFrame, segments = []) {
  if (!Array.isArray(segments) || segments.length === 0) {
    return { worldFrame: editFrame, rate: 1, segmentIndex: -1, warped: false };
  }
  const ordered = [...segments].sort((a, b) => a.editStart - b.editStart);
  let curEdit = 0;
  let curWorld = 0;

  // Before first segment: default 1:1 normal playback (P1-5 fix: never freeze at future worldFrame!)
  if (editFrame < ordered[0].editStart) {
    return { worldFrame: editFrame, rate: 1, segmentIndex: -1, warped: false, label: null };
  }
  curEdit = ordered[0].editStart;
  curWorld = Number.isFinite(ordered[0].worldStart) ? ordered[0].worldStart : ordered[0].editStart;

  for (let i = 0; i < ordered.length; i++) {
    const seg = ordered[i];
    const rate = validateRetimeRate(seg.rate ?? 1);
    const s = seg.editStart;
    const e = seg.editEnd;
    if (s > curEdit) {
      // Inter-segment gap: advance at 1:1 normal playback
      if (editFrame < s) {
        return { worldFrame: curWorld + (editFrame - curEdit), rate: 1, segmentIndex: -1, warped: false, label: null };
      }
      curWorld += s - curEdit;
      curEdit = s;
    }
    if (Number.isFinite(seg.worldStart)) curWorld = seg.worldStart;
    if (editFrame >= s && editFrame < e) {
      let wf = curWorld + (editFrame - s) * rate;
      if (Number.isFinite(seg.loopPeriod) && seg.loopPeriod > 0) {
        wf = ((wf % seg.loopPeriod) + seg.loopPeriod) % seg.loopPeriod;
      }
      return {
        worldFrame: wf,
        rate,
        segmentIndex: i,
        warped: rate !== 1,
        label: seg.label ?? null,
      };
    }
    curWorld += Math.max(0, e - s) * rate;
    curEdit = e;
  }
  // After final segment: continue at 1:1 normal playback
  return { worldFrame: curWorld + Math.max(0, editFrame - curEdit), rate: 1, segmentIndex: -1, warped: false, label: null };
}

/**
 * Map a world-time event (e.g. diegetic impact/release) back to editFrame via smallest preimage.
 */
export function invertRetime(targetWorldFrame, segments = []) {
  if (!Array.isArray(segments) || segments.length === 0) return targetWorldFrame;
  let curWorld = Number.isFinite(segments[0].worldStart) ? segments[0].worldStart : 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const rate = validateRetimeRate(seg.rate ?? 1);
    if (Number.isFinite(seg.worldStart)) curWorld = seg.worldStart;
    const endWorld = curWorld + Math.max(0, seg.editEnd - seg.editStart) * rate;
    if (rate === 0) {
      if (Math.abs(targetWorldFrame - curWorld) < 1e-6) return seg.editStart;
    } else if (targetWorldFrame >= curWorld - 1e-6 && targetWorldFrame <= endWorld + 1e-6) {
      return seg.editStart + (targetWorldFrame - curWorld) / rate;
    }
    curWorld = endWorld;
  }
  return null;
}

/**
 * Build a read-only symbolic clock object for a scene rendering at `frame`.
 * Supports `frame === totalFrames` cleanly for seamless loop continuity checks (frame(N) == frame(0)).
 */
export function createClockView(timeline, rawFrame) {
  const totalFrames = Math.max(1, timeline?.totalFrames ?? 1);
  const fps = timeline?.fps ?? 30;
  const beats = Array.isArray(timeline?.beats) ? timeline.beats : [];
  const clamped = Math.max(0, Math.min(totalFrames - 1, rawFrame));

  let activeBeat = beats[0] ?? { id: 'default', startFrame: 0, endFrame: totalFrames, durationFrames: totalFrames };
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    if (clamped >= b.startFrame && (clamped < b.endFrame || i === beats.length - 1)) {
      activeBeat = b;
      break;
    }
  }

  const localFrame = Math.max(0, rawFrame - activeBeat.startFrame);
  const beatDur = Math.max(1, activeBeat.durationFrames ?? (activeBeat.endFrame - activeBeat.startFrame));
  const beatProgress = Math.max(0, Math.min(1, localFrame / beatDur));

  return Object.freeze({
    frame: rawFrame,
    sec: rawFrame / fps,
    fps,
    totalFrames,
    durationSec: totalFrames / fps,
    globalProgress: rawFrame / totalFrames,
    beat: activeBeat,
    beatId: activeBeat.id,
    localFrame,
    localSec: localFrame / fps,
    beatProgress,
    beats: timeline?.beatMap ?? {},
    nar: timeline?.narMap ?? {},
    nodes: timeline?.nodes ?? {},
    retime,
  });
}

/**
 * Thin runtime bridge injected into modular Scene components for:
 *  - Canvas/WebGL text registration (`c2v.text`)
 *  - Optional metamorphic probe overrides (`c2v.param`)
 *  - Animation minDur registration back to STN (`c2v.registerMinDur`)
 *  - Counterfactual text ablation query (`c2v.isTextAblated`)
 */
export function createC2VHooks(frame) {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  if (!g.__C2V_RUNTIME__) {
    g.__C2V_RUNTIME__ = {
      frame,
      texts: [],
      minDurByBeat: {},
      paramsRead: {},
    };
  }
  const rt = g.__C2V_RUNTIME__;
  if (rt.frame !== frame) {
    rt.frame = frame;
    rt.texts = [];
  }

  return {
    text(id, info = {}) {
      if (!id) return;
      rt.texts.push({
        id: String(id),
        text: String(info.text ?? ''),
        box: Array.isArray(info.box) && info.box.length === 4 ? info.box.map(Number) : null,
        opacity: Number.isFinite(info.opacity) ? info.opacity : 1,
        fontSize: Number.isFinite(info.fontSize) ? info.fontSize : 18,
      });
    },
    param(name, defaultValue) {
      const overrides = g.__C2V_PARAM_OVERRIDES__;
      const val = overrides && Object.hasOwn(overrides, name) ? overrides[name] : defaultValue;
      rt.paramsRead[name] = val;
      return val;
    },
    registerMinDur(beatId, frames) {
      if (beatId && Number.isFinite(frames) && frames > 0) {
        const f = Math.ceil(frames);
        rt.minDurByBeat[beatId] = Math.max(rt.minDurByBeat[beatId] ?? 0, f);
      }
    },
    isTextAblated() {
      return Boolean(g.__C2V_HIDE_TEXT__);
    },
  };
}
