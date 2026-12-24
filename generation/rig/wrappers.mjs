// Route A thin SVG wrappers (zero JSX syntax so they run directly in Node tests and Remotion).
// Applies exact solver transforms and emits DOM bindings natively compatible with
// scripts/relation-probe/binding/scan.mjs (unique parent data-c2v-id via <RigGroup>, nested data-c2v-part children).

import React from 'react';

const RigGroupContext = React.createContext(null);

export function splitEntityId(id) {
  const dot = id.indexOf('.');
  return dot > 0
    ? { 'data-c2v-id': id.slice(0, dot), 'data-c2v-part': id.slice(dot + 1) }
    : { 'data-c2v-id': id };
}

function bindingAttrs(id, parentGroup, explicitPart) {
  const dot = id.indexOf('.');
  const owner = dot > 0 ? id.slice(0, dot) : id;
  const part = explicitPart ?? (dot > 0 ? id.slice(dot + 1) : null);
  if (parentGroup === owner) {
    return part ? { 'data-c2v-part': part } : {};
  }
  return part
    ? { 'data-c2v-id': owner, 'data-c2v-part': part }
    : { 'data-c2v-id': owner };
}

export function entityTransform(e) {
  const sx = e.scaleX, sy = e.scaleY;
  const scalePart = (sx === 1 && sy === 1) ? '' : ` scale(${sx}, ${sy})`;
  if (!e.rotation) return `translate(${e.x}, ${e.y})${scalePart}`;
  const { x: wx, y: wy } = e.pivotWorld;
  const { lx: px, ly: py } = e.pivotLocal;
  return `translate(${wx}, ${wy}) rotate(${e.rotation}) translate(${-px}, ${-py})${scalePart}`;
}

// Unique semantic entity container (data-c2v-id="<id>") wrapping multi-part RigEntity/RigPin/RigLimb children.
// Keeps scanBindings() strictly locating 1 owner per entity and 1 part per owner.part with zero entity_multiple errors.
export function RigGroup({ id, rig, children, ...rest }) {
  if (rig?.entities?.[id]?.visible === false) return null;
  return React.createElement(
    RigGroupContext.Provider,
    { value: id },
    React.createElement('g', { ...rest, 'data-c2v-id': id }, children)
  );
}

export function RigEntity({ id, rig, part, children, ...rest }) {
  const e = rig?.entities?.[id];
  if (!e) throw new Error(`RigEntity: unknown entity "${id}"`);
  if (e.visible === false) return null;
  const parentGroup = React.useContext(RigGroupContext);
  return React.createElement(
    'g',
    {
      ...rest,
      ...bindingAttrs(id, parentGroup, part),
      'data-c2v-managed': e.managed.join(','),
      'data-c2v-origin': 'topLeft',
      transform: entityTransform(e),
    },
    children
  );
}

// Pin decorative/facial parts to a host entity's solved surface anchor WITHOUT inheriting squash/stretch scale.
// Standalone pinned entities (no `host`) inherit their own solved rotation by default unless inheritRotation={false}.
export function RigPin({ id, host, anchor = 'center', rig, part, inheritRotation, children, ...rest }) {
  let pt, rot = 0, managed = ['x', 'y'];
  if (host) {
    const h = rig?.entities?.[host];
    if (!h || !h.anchors?.[anchor]) throw new Error(`RigPin: unknown anchor "${host}.${anchor}"`);
    if (h.visible === false) return null;
    pt = h.anchors[anchor];
    if (inheritRotation === true) rot = h.rotation;
  } else {
    const e = rig?.entities?.[id];
    if (!e) throw new Error(`RigPin: unknown entity "${id}"`);
    if (e.visible === false) return null;
    pt = e.anchors[anchor] ?? { x: e.x, y: e.y };
    if (inheritRotation !== false) rot = e.rotation;
    managed = e.managed;
  }
  const parentGroup = React.useContext(RigGroupContext);
  const transform = rot ? `translate(${pt.x}, ${pt.y}) rotate(${rot})` : `translate(${pt.x}, ${pt.y})`;
  return React.createElement(
    'g',
    {
      ...rest,
      ...bindingAttrs(id, parentGroup, part),
      'data-c2v-managed': managed.join(','),
      'data-c2v-origin': 'center',
      transform,
    },
    children
  );
}

// 2-link analytical IK limb wrapper: passes solved { root, joint, end, L1, L2, angle1, angle2 } to render(limb).
export function RigLimb({ id, rig, part, render, children, ...rest }) {
  const limb = rig?.limbs?.[id];
  if (!limb) throw new Error(`RigLimb: unknown limb "${id}"`);
  if (limb.visible === false) return null;
  const parentGroup = React.useContext(RigGroupContext);
  const content = typeof render === 'function' ? render(limb) : (typeof children === 'function' ? children(limb) : children);
  return React.createElement(
    'g',
    {
      ...rest,
      ...bindingAttrs(id, parentGroup, part),
      'data-c2v-managed': 'reach',
    },
    content
  );
}
