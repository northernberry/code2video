// Multi-engine adapter registry for Code2Video L3 rendering backends.
// Shared spine (L1 Director Storyboard, L2 Relation Compiler, Bidirectional Audio, V2 Visual Audit, V3 Repair)
// stays engine-agnostic; each engine supplies its L3 runtime module, AST import whitelist, and writer prompt.

import { fileURLToPath } from 'node:url';

export const DEFAULT_ENGINE = 'svg';
export const SUPPORTED_ENGINES = Object.freeze(['svg', 'three']);

const BASE_SCENE_IMPORTS = Object.freeze([
  'react',
  'remotion',
  './rig-wrappers.js',
  './rig-wrappers.mjs',
]);

const ENGINE_ADAPTERS = Object.freeze({
  svg: Object.freeze({
    id: 'svg',
    label: 'React + Native SVG (2D)',
    allowedSceneImports: new Set(BASE_SCENE_IMPORTS),
    runtimeFile: null,
    writerPromptPath: fileURLToPath(new URL('../writer-prompt.md', import.meta.url)),
  }),
  three: Object.freeze({
    id: 'three',
    label: 'Three.js WebGL2 + 2D SVG HUD (3D)',
    allowedSceneImports: new Set([
      ...BASE_SCENE_IMPORTS,
      'three',
      './rig-three.js',
      './rig-three.mjs',
    ]),
    runtimeFile: Object.freeze({
      fileName: 'rig-three.js',
      hashKey: 'threeStage',
      sourcePath: fileURLToPath(new URL('../three-stage.mjs', import.meta.url)),
    }),
    writerPromptPath: fileURLToPath(new URL('../three-writer-prompt.md', import.meta.url)),
  }),
});

export function resolveEngine(engine) {
  if (engine === undefined || engine === null || engine === '') return DEFAULT_ENGINE;
  if (typeof engine !== 'string' || !Object.hasOwn(ENGINE_ADAPTERS, engine)) {
    const err = new Error(
      `C2V_UNSUPPORTED_ENGINE: Unsupported render engine "${engine}" (supported: ${SUPPORTED_ENGINES.join(', ')})`
    );
    err.code = 'C2V_UNSUPPORTED_ENGINE';
    err.detail = { engine, supported: [...SUPPORTED_ENGINES] };
    throw err;
  }
  return engine;
}

export function getEngineAdapter(engine) {
  return ENGINE_ADAPTERS[resolveEngine(engine)];
}
