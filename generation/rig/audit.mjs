// Rest-pose constrained-edge BBox margin auditor (countermeasure for Failure Mode F1).
// Ensures SVG art drawn inside <RigEntity> actually touches every edge used in align/span constraints.

const EDGE_MAP = {
  top: ['top'],
  bottom: ['bottom'],
  left: ['left'],
  right: ['right'],
  front: ['front'],
  back: ['back'],
  topLeft: ['top', 'left'],
  topRight: ['top', 'right'],
  bottomLeft: ['bottom', 'left'],
  bottomRight: ['bottom', 'right'],
};

export function constrainedEdges(rigSpec) {
  const map = new Map();
  const add = (entity, edges) => {
    if (!edges?.length) return;
    if (!map.has(entity)) map.set(entity, new Set());
    for (const ed of edges) map.get(entity).add(ed);
  };
  const fromRef = ref => {
    if (typeof ref !== 'string' || ref.startsWith('self.')) return;
    const idx = ref.lastIndexOf('.');
    if (idx > 0) add(ref.slice(0, idx), EDGE_MAP[ref.slice(idx + 1)]);
  };

  for (const r of rigSpec.relations ?? []) {
    if (r.type === 'align') {
      fromRef(r.target);
      fromRef(r.ref);
    } else if (r.type === 'span') {
      add(r.entity, r.axis === 'y' ? ['top', 'bottom'] : r.axis === 'z' ? ['front', 'back'] : ['left', 'right']);
      fromRef(r.startAnchor);
      fromRef(r.endAnchor);
    }
  }
  for (const ev of rigSpec.events ?? []) {
    if (ev.on_contact) {
      fromRef(ev.on_contact.a);
      fromRef(ev.on_contact.b);
    }
  }
  return map;
}

// measuredBBoxes: Record<entityId, { x, y, width, height }> measured in local rest coordinates [0..rest.w] x [0..rest.h]
export function auditRestMargins(rigSpec, measuredBBoxes, { maxRelError = 0.03, maxPxError = 4 } = {}) {
  const entities = new Map((rigSpec.entities ?? []).map(e => [e.id, e]));
  const needed = constrainedEdges(rigSpec);
  const violations = [];

  for (const [eid, edges] of needed) {
    const spec = entities.get(eid);
    const rw = spec?.rest?.w ?? 0;
    const rh = spec?.rest?.h ?? 0;
    if (!spec || spec.point === true || (rw === 0 && rh === 0)) continue;
    const box = measuredBBoxes?.[eid];
    if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite)) {
      violations.push({ entity: eid, edge: [...edges].sort().join(','), reason: 'missing-bbox' });
      continue;
    }
    const rd = spec?.rest?.d ?? 0;
    const expected = box.origin === 'center'
      ? { left: -rw / 2, right: rw / 2, top: -rh / 2, bottom: rh / 2, back: -rd / 2, front: rd / 2 }
      : { left: 0, right: rw, top: 0, bottom: rh, back: 0, front: rd };
    const hasDepthBox = Number.isFinite(box.z) && Number.isFinite(box.depth);
    const actual = {
      left: box.x, right: box.x + box.width,
      top: box.y, bottom: box.y + box.height,
      ...(hasDepthBox ? { back: box.z, front: box.z + box.depth } : {}),
    };
    for (const edge of edges) {
      if ((edge === 'front' || edge === 'back') && !hasDepthBox) continue;
      const dim = (edge === 'left' || edge === 'right') ? rw : (edge === 'front' || edge === 'back') ? rd : rh;
      const tol = Math.max(maxPxError, dim * maxRelError);
      const gapPx = Math.abs(actual[edge] - expected[edge]);
      if (gapPx > tol) {
        violations.push({ entity: eid, edge, expected: expected[edge], actual: actual[edge], gapPx, tolerancePx: tol });
      }
    }
  }

  if (violations.length) {
    const err = new Error(
      `C2V_REST_MARGIN_MISMATCH: ${violations.length} constrained edge(s) deviate from rest box (${violations.map(v => `${v.entity}.${v.edge}`).join(', ')})`
    );
    err.code = 'C2V_REST_MARGIN_MISMATCH';
    err.violations = violations;
    throw err;
  }
  return { ok: true, checkedEntities: needed.size };
}

// Browser-side DOM collector for auditRestMargins (reads explicit data-c2v-origin, zero heuristics).
// Pass directly into page.evaluate(collectRestBBoxesFromSvg, svgSelector).
export function collectRestBBoxesFromSvg(svgSelector = '[data-c2v-id="scene-root"]') {
  const stage = document.getElementById('remotion-canvas') ?? document;
  const svg = stage.querySelector(svgSelector);
  if (!svg) throw new Error(`collectRestBBoxesFromSvg: missing ${svgSelector}`);
  const out = {};
  for (const g of svg.querySelectorAll('g[data-c2v-managed]')) {
    const managed = g.getAttribute('data-c2v-managed') ?? '';
    if (managed === 'reach') continue;
    const ownId = g.getAttribute('data-c2v-id');
    const part = g.getAttribute('data-c2v-part');
    const owner = ownId || g.closest('[data-c2v-id]')?.getAttribute('data-c2v-id');
    if (!owner) continue;
    const fullId = part ? `${owner}.${part}` : owner;
    const b = g.getBBox();
    out[fullId] = {
      x: b.x,
      y: b.y,
      width: b.width,
      height: b.height,
      origin: g.getAttribute('data-c2v-origin') ?? 'topLeft',
    };
  }
  return out;
}

const TIME_EXPR_RE = /^([A-Za-z][A-Za-z0-9_-]{0,63}(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})?)(?:\+(\d+))?$/;

function resolveTimeBound(bound, compiledEvents, frames, isEnd) {
  if (bound === undefined || bound === null) return isEnd ? frames : 0;
  if (Number.isInteger(bound)) return bound;
  if (typeof bound === 'string' && compiledEvents) {
    const m = bound.match(TIME_EXPR_RE);
    if (m && compiledEvents[m[1]] !== undefined) {
      const val = compiledEvents[m[1]] + (m[2] !== undefined ? Number(m[2]) : 0);
      return isEnd ? Math.min(frames, val) : val;
    }
  }
  return bound;
}

function normalizeWindow(when, compiledEvents, frames) {
  if (!when) return frames !== null ? [0, frames] : [0, null];
  return [
    resolveTimeBound(when[0], compiledEvents, frames, false),
    resolveTimeBound(when[1], compiledEvents, frames, true),
  ];
}

function coversFullClip(windows, frames) {
  if (!windows.length) return false;
  if (windows.some(([s, e]) => s === 0 && (e === frames || (frames === null && e === null)))) return true;
  if (!Number.isInteger(frames)) return false;
  const numeric = [];
  for (const [s, e] of windows) {
    if (!Number.isInteger(s) || !Number.isInteger(e)) return false;
    numeric.push([s, e]);
  }
  numeric.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  let coveredEnd = 0;
  for (const [s, e] of numeric) {
    if (s > coveredEnd) return false;
    if (e > coveredEnd) coveredEnd = e;
    if (coveredEnd >= frames) return true;
  }
  return coveredEnd >= frames;
}

// Structured L2 -> L3 writer summary contract:
// - Deduplicates reach limbs from entities ONLY when reach covers full clip [0, frames) with no independent FK driver;
//   dual-window FK/IK entities stay in `entities` annotated with `ikWindows`, and `reachLimbs` carry `when` windows.
// - Exposes `attachLayers` ({ id, child, parent, layer, when }) for deterministic 2D front/behind occlusion ordering.
// - Preserves exact custom anchor definitions ({u, v} / {dx, dy}) for interior/bearing alignment.
// - Derives explicit `extractedParts` per host entity from the L2 relation graph so Layer 3 never redraws extracted limbs/parts.
export function summarizeRigForWriter(rigSpec, compiledRig = null) {
  const constrained = Object.fromEntries([...constrainedEdges(rigSpec).entries()].map(([k, v]) => [k, [...v]]));
  const frames = Number.isInteger(compiledRig?.frames)
    ? compiledRig.frames
    : (Number.isInteger(rigSpec.frames) ? rigSpec.frames : null);
  const compiledEvents = compiledRig?.events ?? null;

  const fkDrivenEntities = new Set();
  for (const d of rigSpec.drivers ?? []) {
    if (typeof d.target === 'string') {
      const idx = d.target.lastIndexOf('.');
      if (idx > 0) fkDrivenEntities.add(d.target.slice(0, idx));
    }
  }

  const reachLimbs = [];
  const reachWindowsByLimb = new Map();
  for (const r of rigSpec.relations ?? []) {
    if (r.type !== 'reach') continue;
    const when = normalizeWindow(r.when, compiledEvents, frames);
    reachLimbs.push({
      id: r.limb,
      rootAnchor: r.rootAnchor,
      targetAnchor: r.targetAnchor,
      L1: r.L1,
      L2: r.L2,
      bend: r.bend ?? 'cw',
      ...(r.plane ? { plane: r.plane } : {}),
      when,
    });
    (reachWindowsByLimb.get(r.limb) ?? reachWindowsByLimb.set(r.limb, []).get(r.limb)).push(when);
  }

  const dedupedLimbIds = new Set();
  for (const [limbId, windows] of reachWindowsByLimb) {
    if (coversFullClip(windows, frames) && !fkDrivenEntities.has(limbId)) {
      dedupedLimbIds.add(limbId);
    }
  }

  const attachLayers = [];
  for (const r of rigSpec.relations ?? []) {
    if (r.type !== 'attach' || !r.layer) continue;
    attachLayers.push({
      id: r.id,
      child: r.child,
      parent: r.parent,
      layer: r.layer,
      when: normalizeWindow(r.when, compiledEvents, frames),
    });
  }

  const allPartsByOwner = new Map();
  const addOwnerPart = (id) => {
    const dot = id.indexOf('.');
    const owner = dot > 0 ? id.slice(0, dot) : id;
    const list = allPartsByOwner.get(owner) ?? allPartsByOwner.set(owner, []).get(owner);
    if (!list.includes(id)) list.push(id);
  };
  for (const e of rigSpec.entities ?? []) {
    if (dedupedLimbIds.has(e.id)) continue;
    addOwnerPart(e.id);
  }
  for (const l of reachLimbs) {
    addOwnerPart(l.id);
  }

  const multiPartGroups = {};
  const standaloneEntities = [];
  for (const [owner, list] of allPartsByOwner) {
    if (list.length > 1 || list.some(x => x.includes('.'))) multiPartGroups[owner] = list;
    else standaloneEntities.push(owner);
  }

  // Direct children attached to or reaching from each entity (e.g. paw/eyes/blush on body, BAG_T/right_arm on torso)
  const directChildren = new Map();
  const addChild = (parentId, childId) => {
    if (!parentId || !childId || parentId === childId) return;
    if (!directChildren.has(parentId)) directChildren.set(parentId, new Set());
    directChildren.get(parentId).add(childId);
  };
  for (const r of rigSpec.relations ?? []) {
    if (r.type === 'attach') addChild(r.parent, r.child);
    else if (r.type === 'reach' && typeof r.rootAnchor === 'string') {
      const idx = r.rootAnchor.lastIndexOf('.');
      if (idx > 0) addChild(r.rootAnchor.slice(0, idx), r.limb);
    }
  }

  const entities = (rigSpec.entities ?? [])
    .filter(e => !dedupedLimbIds.has(e.id))
    .map(e => {
      const dot = e.id.indexOf('.');
      const owner = dot > 0 ? e.id.slice(0, dot) : e.id;
      const isHostBody = dot < 0 || /\.(body|torso|shoulder)$/.test(e.id);
      const extracted = new Set(directChildren.get(e.id) ?? []);
      if (isHostBody && multiPartGroups[owner]) {
        for (const member of multiPartGroups[owner]) {
          if (member !== e.id) extracted.add(member);
        }
      }
      const rest = e.rest
        ? {
            w: e.rest.w ?? 0,
            h: e.rest.h ?? 0,
            ...(e.rest.d > 0 ? { d: e.rest.d } : {}),
          }
        : { w: 0, h: 0 };
      const isPoint = Boolean(e.point || (rest.w === 0 && rest.h === 0 && !(rest.d > 0)));
      const ikWindows = reachWindowsByLimb.get(e.id);
      return {
        id: e.id,
        rest,
        point: isPoint,
        initialVisible: e.visible !== false,
        initialState: e.state ?? null,
        anchors: e.anchors ?? {},
        extractedParts: [...extracted],
        ...(ikWindows ? { ikWindows } : {}),
      };
    });

  const stateChanges = {};
  for (const sc of rigSpec.stateChanges ?? []) {
    (stateChanges[sc.target] ??= []).push({
      at: sc.at,
      state: sc.state ?? null,
      visible: sc.visible ?? null,
    });
  }

  return {
    resolvedEvents: compiledRig?.events ?? null,
    multiPartGroups,
    standaloneEntities,
    entities,
    reachLimbs,
    attachLayers,
    constrainedEdges: constrained,
    stateChanges,
    ...(rigSpec.camera
      ? {
          camera: {
            declarative: true,
            fov: rigSpec.camera.fov ?? 38,
            keepInFrame: [...(rigSpec.camera.keepInFrame ?? [])],
          },
        }
      : {}),
  };
}
