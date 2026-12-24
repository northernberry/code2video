# Code2Video

**Three-Layer Decoupled Generation (L1 / L2 / L3) + Three-Layer Whitebox & Blind Verification (V1 / V2 / V3)** for controllable, causally editable 2D programmatic vector animation built on React, SVG, and Remotion.

Read the full Chinese method overview in [docs/method-overview.md](docs/method-overview.md).

---

## Architecture Overview

```text
User Prompt / Brief
  │
  ▼
[L1 · Director & Art-Direction Storyboard]   generation/rig/storyboard.mjs, director-prompt.md
  │  Pure semantics: verbatim facts, palette/medium/look-sheet, unified world-scale baseline,
  │  narrative arc, per-beat framing/camera/3-layer scenery/blocking/transitions, presence list.
  │  Zero pixel coordinates, zero physics parameters, zero code.
  ├──(L2 projection: structure, scale, presence, rhythm)──▶ [L2 · Cross-Object Relation Solver]
  │                                                           generation/rig/compile.mjs, audit.mjs, prompt.md
  │                                                           5 orthogonal primitives (attach+layer, align, span,
  │                                                           couple, 2-link reach IK) + compile-time events,
  │                                                           2D contact overlap, same-frame handoff convergence,
  │                                                           and release-state inheritance.
  └──(L3 projection: authoritative facts + art/staging)───▶ [L3 · World-Anchor Native SVG Renderer]
                                                              generation/rig/writer-prompt.md, package.mjs, wrappers.mjs
                                                              Freehand native SVG driven by read-only rig anchors,
                                                              velocities, depth layers & events + thin DOM tags.
                                                                │
                                                                ▼
                                                      [V1 · Whitebox Programmatic Audit & Counterfactual Probes]
                                                        generation/rig/verify/v1-whitebox.mjs
                                                        5-way SHA-256 hashes, recomputed events, 100% Chrome DOM
                                                        binding scan, zero offstage leaks/NaNs, and automated
                                                        counterfactual anchor perturbation probes (with camera-inverse
                                                        compensation & 0 px control-group drift).
                                                                │  (auto-cropped single-entity & interacting-pair sheets)
                                                                ▼
                                                      [V2 · Binding-Guided Source-Blind Visual Audit]
                                                        generation/rig/verify/v2-visual-pack.mjs, v2-audit-prompt.md
                                                        Stateless VLM auditor with zero access to source/rig/history;
                                                        audits full frames + DOM-guided close-up crops and tags
                                                        suspected responsible layer (L1 / L2 / L3).
                                                                │
                                                                ▼
                                                      [V3 · Layer-Locked Gated Repair]
                                                        generation/rig/verify/v3-repair.mjs
                                                        Byte-locks upstream L1/L2 for drawing-only fixes; escalates
                                                        to L2+L3 for relational defects; every edit must re-pass V1.
                                                        Final MP4 exported via lossless PNG frames (zero chroma flicker).
```

---

## Repository Structure

| Path | Responsibility |
| --- | --- |
| `generation/rig/storyboard.mjs` & `director-prompt.md` | **L1** Director Storyboard schema, mechanical gates (`@id` staging firewall, `lookSheet`, `relaxedHandoffs` audit), dual L2/L3 projections, and formal `rigPlanRequest` / `sceneRequest` builders |
| `generation/rig/compile.mjs` & `audit.mjs` & `prompt.md` | **L2** Deterministic 2D cross-object relation compiler (5 orthogonal primitives + events + state inheritance + diagnostics) and writer-facing rig summary |
| `generation/rig/wrappers.mjs` & `package.mjs` & `writer-prompt.md` | **L3** Optional thin wrappers, world-anchor native SVG authoring rules, and unified `direction.json` + 5-way SHA-256 packaging |
| `generation/rig/verify/v1-whitebox.mjs` | **V1** Headless Chrome integrity audit, DOM binding scan, and automated counterfactual perturbation probes |
| `generation/rig/verify/v2-visual-pack.mjs` & `v2-audit-prompt.md` | **V2** Leak-free visual evidence pack builder (full frames, single-entity crops, interacting-pair crops, binding overlays) and audit validator |
| `generation/rig/verify/v3-repair.mjs` | **V3** Layer-routing triage and byte-locked L3 repair gate |
| `generation/rig/rig.test.mjs` & `verify/verify.test.mjs` | Full positive and adversarial negative regression suites (54 tests including live headless Chrome probes) |
| `src/`, `bin/c2v.mjs`, `tests/` | Core Remotion runtime, contract/clock checker, PNG-default renderer (`src/render-jobs.mjs`), and 94 unit tests |
| `scripts/relation-probe/binding/` | Unmodified DOM identity scanner (`scanBindings`) and inline `@id.part` protocol shared between generation and verification |
| `docs/method-overview.md` | Complete method architecture, boundaries, and limitations |

---

## Quick Start & Verification

Requirements: **Node.js >= 22**, desktop **Chrome / Chromium** (set `C2V_CHROME` if Chrome is not at the default macOS/Linux path).

```bash
npm ci --no-audit --no-fund

# 1. Core contract, clock & renderer unit tests (94 tests)
npm test

# 2. L1 Director Storyboard, L2 Relation Solver, Packaging & Binding tests
npm run test:generation

# 3. Live headless Chrome V1 whitebox counterfactual probes, V2 evidence pack & V3 gated repair
npm run test:verify

# Run everything
npm run test:all
```

### Key Modules Entry Points

```js
import { storyboardRequest, rigPlanRequest, sceneRequest, checkStoryboardForRequest } from './generation/rig/storyboard.mjs';
import { compileRig, diagnoseRig } from './generation/rig/compile.mjs';
import { rigProjectFiles } from './generation/rig/package.mjs';
import { runV1Verification } from './generation/rig/verify/v1-whitebox.mjs';
import { buildV2EvidencePack, validateVisualAudit } from './generation/rig/verify/v2-visual-pack.mjs';
import { prepareL3RepairPacket, applyAndGateL3Edit } from './generation/rig/verify/v3-repair.mjs';
```

---

## Scope & Current Limitations

- **Current Scope**: 2D programmatic vector animation (narrative illustration, graphic storytelling, UI/product walkthroughs, educational diagrams) rendered via React/SVG + Remotion.
- **Not Yet Covered**:
  - Photorealistic diffusion video or 3D/4D engines (Blender / Three.js);
  - Audio/TTS master-clock synchronization and external image/asset generation pipelines;
  - Non-rigid cloth/fluid dynamics, multi-segment (>2) chains, arbitrary rotated polygon collisions, and multi-agent crowd avoidance.
