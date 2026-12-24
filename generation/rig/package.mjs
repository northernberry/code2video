// Thin packaging wrapper for the Layer 1 (storyboard) + Layer 2 (rig) + Layer 3 (Route A Scene.jsx) pipeline.
// Produces standard project.json, entry.jsx (passing frame, beat, style, rig), and unified direction.json
// with SHA-256 hashes of brief, storyboard, rigPlan, compile.mjs, and wrappers.mjs plus receipt-only compiledEvents.

import { readFileSync } from 'node:fs';
import { digest } from '../../src/contracts.mjs';
import { publicAuthorBrief, checkAuthorResponse } from '../../src/author.mjs';
import { checkStoryboard, auditRigAgainstStoryboard } from './storyboard.mjs';
import { compileRig } from './compile.mjs';

export function rigProjectFiles(brief, storyboard, rigPlan, sceneCode) {
  checkStoryboard(brief, storyboard);
  const compiled = compileRig(rigPlan);
  auditRigAgainstStoryboard(storyboard, rigPlan, compiled);
  if (typeof sceneCode !== 'string' || !sceneCode.trim()) {
    throw new Error('Missing trusted scene');
  }

  const { width, height, fps, frame_count: frames } = brief.delivery;
  const compileSrc = readFileSync(new URL('./compile.mjs', import.meta.url), 'utf8');
  const wrappersSrc = readFileSync(new URL('./wrappers.mjs', import.meta.url), 'utf8');
  const publicBrief = publicAuthorBrief(brief);

  const briefJson = JSON.stringify(publicBrief);
  const storyboardJson = JSON.stringify(storyboard);
  const rigPlanJson = JSON.stringify(rigPlan);

  const direction = {
    version: 'rig-direction-v1',
    brief: publicBrief,
    storyboard,
    rigPlan,
    hashes: {
      brief: digest(briefJson),
      storyboard: digest(storyboardJson),
      rigPlan: digest(rigPlanJson),
      compiler: digest(compileSrc),
      wrappers: digest(wrappersSrc),
    },
    compiledEvents: {
      receiptOnly: true,
      note: 'Receipt only — verifier must independently recompute events from rigPlan and compiler.',
      events: { ...compiled.events },
    },
  };

  const spec = { id: 'FirstDraft', width, height, fps, durationInFrames: frames };
  const entry =
    "import React from 'react';\n" +
    "import { registerRoot, Composition, useCurrentFrame } from 'remotion';\n" +
    "import { compileRig } from './rig-compile.js';\n" +
    "import Scene from './Scene.jsx';\n" +
    "import direction from './direction.json';\n" +
    `const spec = ${JSON.stringify(spec)};\n` +
    'const sampleRig = compileRig(direction.rigPlan);\n' +
    'function Draft() {\n' +
    '  const frame = useCurrentFrame();\n' +
    '  const beat = direction.storyboard.beats.find(b => frame >= b.start && frame < b.end);\n' +
    '  return <Scene frame={frame} beat={beat} style={direction.storyboard.style} rig={sampleRig(frame)} />;\n' +
    '}\n' +
    'registerRoot(() => <Composition {...spec} component={Draft} />);\n';

  return {
    project: {
      version: 1,
      entry: 'entry.jsx',
      composition: 'FirstDraft',
      ...(brief.assets?.length ? { publicDir: 'public' } : {}),
    },
    files: {
      'entry.jsx': entry,
      'Scene.jsx': sceneCode,
      'direction.json': JSON.stringify(direction),
      'rig-compile.js': compileSrc,
      'rig-wrappers.js': wrappersSrc,
    },
    editable: ['Scene.jsx'],
  };
}

// Only the task owner supplies executable requirements.
// Open creative briefs use rigProjectFiles without constructing a verifier contract.
export function packageRigScene(brief, storyboard, rigPlan, sceneCode) {
  const { width, height, fps, frame_count: frames } = brief.delivery;
  const rules = brief.requirements ?? [];
  if (!rules.length) throw new Error('No approved rules: cannot issue a contract');
  const objects = rules
    .filter(r => ['visible_interval', 'visible_windows'].includes(r.rule.type))
    .map(r => r.rule.id);
  const response = {
    ...rigProjectFiles(brief, storyboard, rigPlan, sceneCode),
    coverage: Object.fromEntries(rules.map((r, i) => [r.id, i])),
    contract: {
      version: '0.1-frame',
      master_clock: { fps, frames },
      stage: { width, height },
      objects,
      constraints: rules.map(r => r.rule),
      declared_overlaps: brief.declared_overlaps ?? [],
    },
  };
  checkAuthorResponse(brief, response);
  return response;
}
