// Code2Video v5 Step 2 — Opt-in Thin Primitive 2: NLE Ripple-Invariant Timeline Clock
// Zero heavy contracts or boilerplate:
//   - Compiles sections with native dual-layer overlap windows (eliminating transition white-flash gaps!)
//   - Edits a single section by rigid downstream ripple shift (exact 0-frame drift on every untouched section!)
//   - Generates untouchedSections specs directly for Operator 4 (proveMultiTurnLocality)

/**
 * Create an integer-frame NLE timeline from ordered section definitions:
 *   sections: [{ id, durationSec, overlapInFrames = 0, transitionKind = 'crossfade' }]
 */
export function createRippleTimeline(sections = [], { fps = 30 } = {}) {
  const compiled = [];
  const byId = {};
  let cursor = 0;

  for (let i = 0; i < sections.length; i++) {
    const s = sections[i];
    const durFrames = Math.max(1, Number.isInteger(s.durationFrames) ? s.durationFrames : Math.round(s.durationSec * fps));
    const maxOverlap = i === 0 ? 0 : Math.floor(Math.min(compiled[i - 1].durationFrames, durFrames) * 0.45);
    const overlapIn = i === 0 ? 0 : Math.max(0, Math.min(maxOverlap, Math.round(s.overlapInFrames || 0)));
    const startFrame = Math.max(0, cursor - overlapIn);
    const endFrame = startFrame + durFrames;
    const rec = {
      id: s.id,
      startFrame,
      endFrame,
      durationFrames: durFrames,
      durationSec: Number((durFrames / fps).toFixed(4)),
      startSec: Number((startFrame / fps).toFixed(4)),
      endSec: Number((endFrame / fps).toFixed(4)),
      overlapInFrames: overlapIn,
      transitionKind: i === 0 ? 'none' : s.transitionKind || 'crossfade',
    };
    compiled.push(rec);
    byId[rec.id] = rec;
    cursor = endFrame;
  }

  return {
    version: 'c2v-ripple-clock-v5',
    fps,
    totalFrames: cursor,
    durationSec: Number((cursor / fps).toFixed(4)),
    sections: compiled,
    byId,
  };
}

/**
 * Pure ripple edit: change duration of target sectionId(s), rigidly shifting all downstream sections
 * so EVERY untouched section keeps exact durationDeltaFrames === 0!
 */
export function editRippleSection(prevTimeline, sectionId, patch = {}) {
  const updated = prevTimeline.sections.map((s) => {
    if (s.id !== sectionId) {
      return {
        id: s.id,
        durationFrames: s.durationFrames,
        overlapInFrames: s.overlapInFrames,
        transitionKind: s.transitionKind,
      };
    }
    const nextDurF =
      Number.isInteger(patch.durationFrames)
        ? patch.durationFrames
        : typeof patch.durationSec === 'number'
          ? Math.max(1, Math.round(patch.durationSec * prevTimeline.fps))
          : s.durationFrames;
    return {
      id: s.id,
      durationFrames: nextDurF,
      overlapInFrames: patch.overlapInFrames ?? s.overlapInFrames,
      transitionKind: patch.transitionKind ?? s.transitionKind,
    };
  });
  return createRippleTimeline(updated, { fps: prevTimeline.fps });
}

/**
 * Query active rendering layers at integer frame `f`.
 * During overlap windows, returns BOTH outgoing and incoming sections with smooth complementary weights
 * (prevents single-frame blank/white gaps between sections!).
 */
export function getActiveLayersAtFrame(timeline, frame) {
  const f = Math.max(0, Math.min(timeline.totalFrames - 1, Math.round(frame)));
  const active = [];
  for (let i = 0; i < timeline.sections.length; i++) {
    const s = timeline.sections[i];
    if (f < s.startFrame || f >= s.endFrame) continue;
    const localFrame = f - s.startFrame;
    const progress = s.durationFrames > 1 ? localFrame / (s.durationFrames - 1) : 1;
    let opacity = 1.0;
    let role = 'primary';

    // Incoming overlap ramp (smooth cubic ease; outgoing stays 1.0 underneath so combined alpha is ALWAYS 1.0 -> ZERO flash!)
    if (s.overlapInFrames > 0 && localFrame < s.overlapInFrames) {
      const u = (localFrame + 1) / (s.overlapInFrames + 1);
      opacity = u * u * (3 - 2 * u);
      role = 'incoming';
    }
    const next = timeline.sections[i + 1];
    if (next && next.overlapInFrames > 0 && f >= next.startFrame) {
      role = 'outgoing';
      opacity = 1.0; // Solid base layer underneath incoming crossfade -> mathematically prevents white/black bleed-through!
    }
    active.push({
      id: s.id,
      localFrame,
      localSec: Number((localFrame / timeline.fps).toFixed(4)),
      progress: Number(progress.toFixed(5)),
      opacity: Number(opacity.toFixed(4)),
      role,
      transitionKind: s.transitionKind,
    });
  }
  return active;
}

/**
 * Export untouched section pairs (excluding transition overlap fringes) for Operator 4 proveMultiTurnLocality.
 */
export function buildLocalitySpec(prevTimeline, nextTimeline, editedSectionIds = []) {
  const edited = new Set(editedSectionIds);
  const untouchedSections = [];
  for (const prev of prevTimeline.sections) {
    if (edited.has(prev.id)) continue;
    const next = nextTimeline.byId[prev.id];
    if (!next) continue;
    // Trim incoming/outgoing overlap edges using MAX overlap across prev & next timelines when adjacent section was edited!
    const prevIdx = prevTimeline.sections.findIndex((s) => s.id === prev.id);
    const nextIdx = nextTimeline.sections.findIndex((s) => s.id === next.id);
    const prevOverlapIn = prevIdx > 0 && edited.has(prevTimeline.sections[prevIdx - 1].id) ? prev.overlapInFrames : 0;
    const nextOverlapIn = nextIdx > 0 && edited.has(nextTimeline.sections[nextIdx - 1].id) ? next.overlapInFrames : 0;
    const prevNextSec = prevTimeline.sections[prevIdx + 1];
    const nextNextSec = nextTimeline.sections[nextIdx + 1];
    const prevOverlapOut = prevNextSec && edited.has(prevNextSec.id) ? prevNextSec.overlapInFrames : 0;
    const nextOverlapOut = nextNextSec && edited.has(nextNextSec.id) ? nextNextSec.overlapInFrames : 0;
    const trimInSec = Math.max(prevOverlapIn, nextOverlapIn) / prevTimeline.fps;
    const trimOutSec = Math.max(prevOverlapOut, nextOverlapOut) / prevTimeline.fps;
    untouchedSections.push({
      id: prev.id,
      prevStartSec: Number((prev.startSec + trimInSec).toFixed(4)),
      prevEndSec: Number((prev.endSec - trimOutSec).toFixed(4)),
      nextStartSec: Number((next.startSec + trimInSec).toFixed(4)),
      nextEndSec: Number((next.endSec - trimOutSec).toFixed(4)),
    });
  }
  return { untouchedSections };
}
