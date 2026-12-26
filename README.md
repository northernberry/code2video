# Code2Video

**Three-Layer Decoupled 2D/3D Programmatic Video Generation (L1 / L2 / L3) + Bidirectional Causal Audio Binding + Unified Audiovisual Verification (V1-Temporal × Dual-Source V2-AV × Byte-Locked V3)** built on React, SVG, Three.js WebGL2, and Remotion.

Read the full Chinese unified methodology specification in [docs/method-overview.md](docs/method-overview.md).

---

## Architecture Overview

```text
User Prompt / Brief
  │
  ▼
[L1 · Director & Art-Direction Storyboard]   generation/rig/storyboard.mjs, director-prompt.md
  │  Pure semantics: verbatim facts, palette/medium/look-sheet, world-scale baseline,
  │  narrative arc, per-beat framing/camera/3-layer scenery/blocking, presence list,
  │  and pure-semantic narration/SFX/BGM declarations (engine: "svg" | "three").
  ├──(Phase 1: Offline TTS/SFX -> 48kHz stereo WAV -> aud_* anchors)─────────┐
  ├──(L2 projection: structure, scale, presence, rhythm, events)             ▼
  │                                          [L2 · Unified R^3 x SO(3) Solver + Bidirectional Audio]
  │                                            generation/rig/compile.mjs, audio.mjs, audio-assets.mjs
  │                                            5 orthogonal primitives (attach+layer, align, span,
  │                                            couple, reach[xy|xz|yz|vertical3d]) with exact 3x3
  │                                            SO(3) Euler('XYZ') rotation composition, zenith-smooth
  │                                            3D IK, release state inheritance, declarative camera
  │                                            (keepInFrame), and sample-exact 48kHz offline mixdown.
  └──(L3 projection: facts + art/staging)──▶ [L3 · Multi-Engine Renderer (svg | three)]
                                               generation/rig/engines/index.mjs, three-stage.mjs, package.mjs
                                               Consumes read-only rig world anchors/camera + audio envelope.
                                               Engine 'three': single WebGLRenderer + useLayoutEffect sync +
                                               near-plane segment-clipped THREE.Box3 -> SVG proxy projection.
                                               Packaged into direction.json with 10 SHA-256 hashes.
                                                 │
                                                 ▼
                                       [V1 · Whitebox, 3D/Audio Counterfactuals & V1-Temporal]
                                         generation/rig/verify/v1-whitebox.mjs
                                         V1-A: 10 SHA-256 hashes, AST firewall, 100% scanBindings,
                                               SVG text invariants, unclamped rawStageBox frustum gate,
                                               live Chrome 3D (x/y/z/w/h/d) & Node audio counterfactuals.
                                         V1-Temporal: 4x3 spatial-tile motion field (flicker/local drop,
                                               spatially-coherent step-jitter & 20fps cadence stutter,
                                               camera-pan-immune dynamic AV event acceleration response).
                                         V1-B: Final lossless-PNG concurrency=1 MP4 stereo SNR/lag + V1-Temporal.
                                                 │
                                                 ▼
                                       [V2-AV · Dual-Source Source-Blind Audiovisual Audit]
                                         generation/rig/verify/v2-visual-pack.mjs, v2-audit-prompt.md
                                         Channel A: 1080p full/overlay/entity-crop/pair-crop sheets (spatial truth).
                                         Channel B: 540p neutral-named beat_* / focus_01..N AV clips (temporal/AV truth).
                                                 │
                                                 ▼
                                       [V3 · Layer-Locked Gated Repair]
                                         generation/rig/verify/v3-repair.mjs
                                         Byte-locks L1/L2/audio for L3_drawing fixes; escalates L1/L2/L2_audio/
                                         camera frustum/audio counterfactual failures upstream; re-gates via V1.
```

---

## Repository Structure

| Path | Responsibility |
| --- | --- |
| `generation/rig/storyboard.mjs` & `director-prompt.md` | **L1** Director Storyboard schema (`engine: 'svg' | 'three'`, `audio` cues & `narration`), mechanical gates (`@id` firewall, `lookSheet`, 3D AABB proximity audit), dual L2/L3 projections, and formal request builders |
| `generation/rig/compile.mjs` & `audit.mjs` & `prompt.md` | **L2** Deterministic unified $\mathbb{R}^3 \times SO(3)$ relation solver (5 orthogonal primitives, true 3×3 `Euler('XYZ')` composition, `vertical3d` zenith-continuous IK, declarative `camera` + `keepInFrame`, 100% bit-identical 2D fallback) |
| `generation/rig/audio-assets.mjs` & `audio.mjs` | **L2 Audio** Offline-first audio resolver (Kokoro ONNX neural TTS / synth / file → canonical 48 kHz stereo WAV), idempotent `aud_*` materialization, anti-fake-event enforcement, and sample-exact stereo mixdown with cosine ducking & soft limiting |
| `generation/rig/engines/index.mjs` & `three-stage.mjs` | **L3 Multi-Engine** Engine adapter registry (`'svg'` / `'three'`), synchronous deterministic Three.js WebGL2 stage, view-space near-plane segment clipping, and live `THREE.Box3` → transparent SVG proxy (`data-c2v-scene-box3`, `data-c2v-raw-stage-box`) |
| `generation/rig/wrappers.mjs`, `package.mjs`, `writer-prompt.md`, `three-writer-prompt.md` | **L3 Packaging & Prompts** Thin bindings, 2D SVG & 3D Three.js authoring specs, and unified `direction.json` (up to 10 SHA-256 hashes) |
| `generation/rig/verify/v1-whitebox.mjs` | **V1-A / V1-Temporal / V1-B** Integrity, AST firewall, Chrome DOM & text invariants, unclamped frustum gate, live 3D & audio counterfactuals, unified 4×3 spatial-tile `verifyV1Temporal`, and V1-B rendered MP4 stereo verification |
| `generation/rig/verify/v2-visual-pack.mjs` & `v2-audit-prompt.md` | **V2-AV** Leak-free dual-source evidence pack builder (1080p crops/overlays + 540p preview & neutral `focus_01..N.mp4` clips) and strict `av_guided` audit validator |
| `generation/rig/verify/v3-repair.mjs` | **V3** Explicit-layer upstream escalation (`L2_relation`, `L2_audio`, camera frustum, audio counterfactual) and full-tree byte-locked L3 repair gate |
| `generation/rig/*.test.mjs` & `verify/*.test.mjs` | Positive & adversarial regression suites (83 tests covering 2D/3D math, Chrome WebGL2, Kokoro/audio, V1-Temporal, V2-AV & V3) |
| `src/`, `src/ffbin.mjs`, `bin/c2v.mjs`, `tests/` | Core Remotion runtime, isolated `ffmpeg`/`ffprobe` resolver, contract/clock checker, lossless-PNG renderer, and 94 unit tests |
| `scripts/relation-probe/binding/` | Unmodified DOM identity scanner (`scanBindings`) and inline `@id.part` protocol shared across 2D and 3D |
| `docs/method-overview.md` | Complete unified methodology specification, theoretical boundaries, and verification ledger |

---

## Quick Start & Verification

Requirements: **Node.js >= 22**, desktop **Chrome / Chromium** (set `C2V_CHROME` if Chrome is not at the default macOS/Linux path). Optional offline neural TTS setup: `bash scripts/setup-kokoro-tts.sh`.

```bash
npm ci --no-audit --no-fund

# 1. Core contract, clock & renderer unit tests (94 tests)
npm test

# 2. L1 Director Storyboard, L2 Relation Solver, Packaging & Binding tests
npm run test:generation

# 3. Bidirectional audio binding, offline mixdown, V1-A/V1-B & Kokoro TTS tests (16 tests)
npm run test:audio

# 4. Multi-engine Three.js WebGL2 + unified R^3 x SO(3) 3D relation & frustum tests (7 tests)
npm run test:three

# 5. Unified V1-Temporal spatial-tile continuity, V2-AV clips & V3 routing tests (3 tests)
npm run test:temporal

# 6. Live headless Chrome V1 whitebox counterfactuals, V2 pack & V3 gated repair (13 tests)
npm run test:verify

# Run everything (177+ tests)
npm run test:all
```

### Key Module Entry Points

```js
import { storyboardRequest, rigPlanRequest, sceneRequest, checkStoryboardForRequest } from './generation/rig/storyboard.mjs';
import { compileRig, diagnoseRig } from './generation/rig/compile.mjs';
import { resolveAudioManifest } from './generation/rig/audio-assets.mjs';
import { bindAudioEvents, deriveAudioPlan, compileAudioPlan, mixAudioPlan } from './generation/rig/audio.mjs';
import { rigProjectFiles } from './generation/rig/package.mjs';
import { runV1Verification, verifyV1Temporal, verifyV1RenderedAudio } from './generation/rig/verify/v1-whitebox.mjs';
import { buildV2EvidencePack, validateVisualAudit } from './generation/rig/verify/v2-visual-pack.mjs';
import { prepareL3RepairPacket, applyAndGateL3Edit } from './generation/rig/verify/v3-repair.mjs';
```

---

## Scope & Current Limitations

- **Current Scope**: 2D vector animation (`engine: "svg"`) and 3D rigid-body/mechanical/scientific PBR scenes (`engine: "three"`) with synchronized offline neural TTS/SFX/BGM, verified end-to-end via whitebox 3D/audio counterfactuals, spatial-tile temporal continuity, and dual-source audiovisual blind audit.
- **Not Yet Covered**:
  - Non-rigid fluid/cloth/smoke simulation, arbitrary rotated polygon OBB collisions (current `on_contact` / `span` use 3D AABBs), and general >2-segment 6-DOF wrist orientation IK (`vertical3d` solves 3-DOF turret + vertical 2-link IK);
  - Photorealistic pixel-diffusion video generation and multi-speaker phoneme-level lip-sync;
  - Semantic motion anomalies beyond signal-level rendering/stutter faults (handled by V2-AV multimodal audit rather than V1-Temporal).
