// Code2Video v4.0 — Minimal Read-Only Symbolic Clock & Runtime Utilities.
// Zero dummy proxy tags required! Exposes:
//   - createV4ClockView(timeline, frame): single read-only source of truth with `beat.intent` ("animate"|"hold")
//     and sample-accurate `clock.cue(id)` + `clock.retime(frame, segments)`.
//   - createV4Hooks(frame): thin hooks ONLY for code-driven `registerMinDur(beatId, minFrames)` feedback
//     and optional `<canvas>` 2D text registration (`c2v.text` + `c2v.isTextAblated()`).

export function retime(editFrame, segments = []) {
  const f = Number(editFrame);
  if (!Number.isFinite(f)) return 0;
  if (!Array.isArray(segments) || segments.length === 0) return f;

  const sorted = [...segments].sort((a, b) => a.editStart - b.editStart);
  let world = sorted[0].worldStart !== undefined ? Number(sorted[0].worldStart) : Number(sorted[0].editStart);
  let cursor = Number(sorted[0].editStart);

  if (f < cursor) {
    return +(world - (cursor - f)).toFixed(6);
  }

  for (const seg of sorted) {
    const s = Number(seg.editStart);
    const e = Number(seg.editEnd);
    if (!Number.isFinite(s) || !Number.isFinite(e) || e < s) {
      throw new Error(`V4_RETIME_RANGE: editEnd (${e}) must be >= editStart (${s})`);
    }
    const rate = Number(seg.rate ?? 1);
    if (!(rate === 0 || (rate >= 0.25 && rate <= 4.0))) {
      throw new Error(`V4_RETIME_RATE: rate ${rate} must be 0 or in [0.25, 4.0]`);
    }
    if (s > cursor) {
      if (f < s) return +(world + (f - cursor)).toFixed(6);
      world += s - cursor;
      cursor = s;
    }
    if (f < e) {
      let local = (f - s) * rate;
      if (Number.isFinite(seg.loopPeriod) && seg.loopPeriod > 0 && rate > 0) {
        local = ((local % seg.loopPeriod) + seg.loopPeriod) % seg.loopPeriod;
      }
      return +(world + local).toFixed(6);
    }
    world += (e - s) * rate;
    cursor = e;
  }
  return +(world + (f - cursor)).toFixed(6);
}

export function createV4ClockView(timeline, rawFrame) {
  const fps = Number(timeline?.fps ?? 30);
  const totalFrames = Number(timeline?.totalFrames ?? 1);
  const frame = Math.max(0, Number(rawFrame ?? 0));
  const clamped = Math.min(Math.max(0, totalFrames - 1), frame);
  const beats = timeline?.beats ?? [];
  const transitions = timeline?.transitions ?? [];

  const beatMap = {};
  const narMap = {};
  for (const b of beats) {
    beatMap[b.id] = Object.freeze({
      id: b.id,
      intent: b.intent ?? 'animate',
      startFrame: b.startFrame,
      endFrame: b.endFrame,
      durationFrames: b.durationFrames,
      startSec: +(b.startFrame / fps).toFixed(4),
      endSec: +(b.endFrame / fps).toFixed(4),
      narration: b.narration ? Object.freeze({ ...b.narration }) : null,
    });
    if (b.narration?.id) {
      narMap[b.narration.id] = Object.freeze({ ...b.narration, beatId: b.id });
    }
  }

  // First-class NLE A/B overlap support:
  //   - Outside transition overlap: activeBeats has 1 beat (`role: 'primary'`, `transition: null`).
  //   - Inside transition overlap [inBeat.startFrame, outBeat.endFrame): activeBeats has 2 beats
  //     (`[outgoing, incoming]`) and `clock.transition` exposes exact normalized progress in [0, 1]!
  const activeBeats = beats.filter(b => clamped >= b.startFrame && clamped < b.endFrame);
  const fallbackBeat = beats[beats.length - 1] ?? { id: 'main', startFrame: 0, endFrame: totalFrames, durationFrames: totalFrames, intent: 'animate' };
  const effectiveActive = activeBeats.length > 0 ? activeBeats : [fallbackBeat];
  const primaryBeat = effectiveActive[effectiveActive.length - 1];

  const activeLayers = Object.freeze(
    effectiveActive.map((b, idx) => {
      const lf = Math.max(0, frame - b.startFrame);
      const dur = Math.max(1, b.durationFrames ?? (b.endFrame - b.startFrame));
      const role = effectiveActive.length === 1 ? 'primary' : (idx === 0 ? 'outgoing' : 'incoming');
      return Object.freeze({
        beatId: b.id,
        beat: beatMap[b.id] ?? Object.freeze({ ...b }),
        role,
        localFrame: lf,
        localSec: +(lf / fps).toFixed(4),
        beatProgress: Math.max(0, Math.min(1, lf / dur)),
      });
    })
  );

  let transition = null;
  if (effectiveActive.length >= 2) {
    const outB = effectiveActive[0];
    const inB = effectiveActive[effectiveActive.length - 1];
    const tStart = inB.startFrame;
    const tEnd = outB.endFrame;
    const tDur = Math.max(1, tEnd - tStart);
    const tLocal = Math.max(0, Math.min(tDur, frame - tStart));
    const tMeta = transitions.find(t => t.fromBeatId === outB.id && t.toBeatId === inB.id);
    transition = Object.freeze({
      fromBeatId: outB.id,
      toBeatId: inB.id,
      kind: tMeta?.kind ?? 'custom',
      startFrame: tStart,
      endFrame: tEnd,
      localFrame: tLocal,
      durationFrames: tDur,
      progress: Math.max(0, Math.min(1, tLocal / tDur)),
    });
  }

  const localFrame = Math.max(0, frame - primaryBeat.startFrame);
  const beatDur = Math.max(1, primaryBeat.durationFrames ?? (primaryBeat.endFrame - primaryBeat.startFrame));
  const beatProgress = Math.max(0, Math.min(1, localFrame / beatDur));
  const cues = timeline?.cues ?? {};

  return Object.freeze({
    frame,
    sec: +(frame / fps).toFixed(4),
    fps,
    totalFrames,
    durationSec: +(totalFrames / fps).toFixed(4),
    progress: Math.max(0, Math.min(1, frame / Math.max(1, totalFrames))),
    beat: beatMap[primaryBeat.id] ?? Object.freeze({ ...primaryBeat }),
    beatId: primaryBeat.id,
    beatIntent: primaryBeat.intent ?? 'animate',
    localFrame,
    beatProgress,
    activeLayers,
    transition,
    transitions: Object.freeze(transitions.map(t => Object.freeze({ ...t }))),
    beats: Object.freeze(beatMap),
    nar: Object.freeze(narMap),
    cues: Object.freeze({ ...cues }),
    cue(cueId) {
      return cues[cueId] ?? null;
    },
    inBeat(id) {
      const b = beatMap[id];
      return Boolean(b && clamped >= b.startFrame && clamped < b.endFrame);
    },
    inTransition(fromId = null, toId = null) {
      if (!transition) return false;
      if (fromId && transition.fromBeatId !== fromId) return false;
      if (toId && transition.toBeatId !== toId) return false;
      return true;
    },
    retime(f, segments) {
      return retime(f, segments);
    },
  });
}

export function createV4Hooks(frame) {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  if (!g.__C2V_V4_RT__) {
    g.__C2V_V4_RT__ = { frame: -1, texts: [], minDurByBeat: {} };
  }
  const rt = g.__C2V_V4_RT__;
  // Always clear per-render texts so same-frame re-renders (e.g. ablation toggle) never duplicate boxes!
  rt.frame = frame;
  rt.texts = [];
  return Object.freeze({
    text(id, spec) {
      if (spec && typeof spec === 'object') {
        const key = String(id);
        const idx = rt.texts.findIndex(t => t.id === key);
        const entry = { id: key, ...spec };
        if (idx >= 0) rt.texts[idx] = entry;
        else rt.texts.push(entry);
      }
    },
    registerMinDur(beatId, minFrames) {
      if (typeof beatId === 'string' && Number.isFinite(minFrames) && minFrames > 0) {
        const rounded = Math.ceil(minFrames);
        rt.minDurByBeat[beatId] = Math.max(rt.minDurByBeat[beatId] ?? 0, rounded);
      }
    },
    isTextAblated() {
      return Boolean(g.__C2V_HIDE_TEXT__);
    },
  });
}
