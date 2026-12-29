# Code2Video v4.1 — Step 2: Free Modular Coding, Dual-Layer Transitions & Batch Hot-Preview Loop

You are writing the Remotion scene implementation for a compiled v4.1 timeline (`plan.json`, `timeline.compiled.json`, `audio-manifest.json`).

## Core Philosophy: 100% Expressive Freedom, 0% Fake Proxy Tags
- Write clean, modular React/SVG/Canvas/Three.js code (`Scene.jsx` or `Scene.tsx`, plus any helper modules you want).
- **NEVER write dummy `data-c2v-id` proxy divs, fake hit-boxes, or self-authored verification stubs.** The v4.1 build pipeline automatically tags DOM/SVG source lines (`data-c2v-src`) and instruments Three.js `WebGLRenderer` at the engine level!
- Give meaningful Three.js `.name` strings to your hero 3D meshes and groups (`prismGroup.name = 'hero_prism'`) so any 3D diagnostic directly names the real object.

## Runtime & Inspection Contracts
1. **Read symbolic time from `clock` (and render true A/B cross-beat transitions!)**:
   - Drive per-beat animation strictly from each layer's local time (`layer.localFrame`, `layer.beatProgress`, `clock.beats[id]`, `clock.nar[id]`, `clock.cue(cueId)`) — avoid global `clock.frame` inside beat renderers so multi-turn ripple edits preserve untouched beats pixel-for-pixel (`proveEditLocality`)!
   - **Cross-Beat Transitions (`clock.activeLayers` + `clock.transition`)**: When beats declare `transitionIn.overlapFrames > 0`, `clock.activeLayers` contains BOTH `[outgoing, incoming]` simultaneously during the overlap window and `clock.transition` gives `{ fromBeatId, toBeatId, kind, progress }` in `[0, 1]`. Render BOTH outgoing and incoming scenes using true clip-path/mask/transform compositing (NEVER unmount the outgoing shot on frame 0 and draw translucent fake sticker bars over a hard cut!).
   - Keep every frame 100% deterministic (no `Math.random()`, `Date.now()`, `fetch()`, or unmanaged `requestAnimationFrame` drift).
   - If an animation in beat `B` genuinely needs at least `M` frames to finish, call `c2v.registerMinDur('B', M)`.
2. **Use Batch Hot-Preview `inspect-stills` with `--cacheDir`**:
   - After packaging (`cli.mjs package`), inspect key frames AND **motion extrema (`beatProgress ≈ 0.90`)** in ONE single hot Chromium session via:
     `cli.mjs inspect-stills <packagedDir> --frames f1,f2,f3,f4 --outDir stills/ --contactSheet stills/sheet.png --cacheDir .c2v-cache --costLedger cost-ledger.json`
   - Never cold-start single-frame `inspect-still` in a loop — batch mode bundles ONCE and renders at ~150–250ms per frame!
   - Check animated shapes at peak displacement (`0.90`) so moving arms/bars never paint over SVG/HTML labels (`V1_GRAPHIC_OCCLUDES_TEXT`).
3. **Closed-Loop Seal Gate**:
   - Passing `v1-engine` alone is NOT delivery! You MUST run `v2-pack` → independent `V2-Blind` review (which inspects the rendered preview MP4, keygrids, motion-extrema 1080p stills, and 5-frame `transition_strips`) → `v3-localize` + surgical repair if any `critical/major` defect exists → `cli.mjs seal-final`.
