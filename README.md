# Code2Video

**Programmatic 2D/3D Video Generation, White-Box Counterfactual Verification, Source-Provenance Surgical Repair, and 3-Invariant Multi-Turn Editing** built on React, SVG, Three.js WebGL2, and Remotion.

- **Latest Release (v4.1)**: Four minimal first-principles axioms in `generation/v4/` + `generation/v3/stn.mjs` — see [docs/v4.1-architecture.md](docs/v4.1-architecture.md).
- **Previous Paradigm (v2 Rig)**: Declarative $\mathbb{R}^3 \times SO(3)$ L1/L2/L3 relation solver & V-Edit in `generation/rig/` — see [docs/method-overview.md](docs/method-overview.md).

---

## v4.1 Architecture Overview

```text
User Brief / Natural-Language Multi-Turn Edit
  │
  ▼
[Axiom 1 · Elastic/Fixed STN Timeline & Turn Ledger]   generation/v3/stn.mjs, generation/v4/timeline-ledger.mjs
  │  Shared single-source transition overlap (computeEffectiveOverlapFrames),
  │  explicit durationMode ("elastic" | "fixed"), closed-loop BS.1770 loudness,
  │  and incremental WAV caching across multi-turn edits.
  ▼
[Native React / SVG / Three.js Scene Authoring]        generation/v4/runtime.mjs, package.mjs
  │  Full expressive freedom for the LLM; zero rigid template lock-in.
  │  Build-time AST JSX source provenance (data-c2v-src="file:line"),
  │  determinism AST firewall, and SHA-256 content-hashed Remotion bundle cache.
  ▼
[Axiom 2 · V1-Engine White-Box & Counterfactual Probes] generation/v4/hot-inspector.mjs, three-hook-loader.cjs
  │  Zero-extra-render counterfactual graphic-over-text occlusion detection
  │  (opaque foreground erasure + background contrast collapse < 0.85x WCAG),
  │  live Three.js WebGL2 / EffectComposer blowout & frustum probes,
  │  BS.1770 audio / dead-freeze / loop MAD telemetry, and 3-invariant edit locality
  │  (Δdur = 0f, ΔnarLead = 0f, MAD = 0 on untouched beats).
  ▼
[Axiom 3 & 4 · V2-Blind -> V3-Surgical -> Cryptographic seal-final] generation/v4/v2-v3-surgical.mjs, cli.mjs
     Source-blind evidence pack (18-frame keygrids, 1080p stills, dual-layer
     transition strips, 540p preview MP4, scrubbed flight recorder) ->
     provenance-ranked (file, line) localization -> 10-check cryptographic
     delivery-receipt.json & itemized cost-ledger.json.
```

---

## v4.1 Paired 4-Task Blind Verification Summary

All 4 tasks passed **10/10 cryptographic `seal-final` checks** and were blind-evaluated in both forward and reverse slot orders by an independent multimodal judge (`Gemini Carbon High`):

| Task | Domain | Official Rubric (`v4.1_sealed`) | Dual-Order Blind Comparative (Mean / 100) | Wall Time (`v4.1` vs Baselines) |
| :--- | :--- | :--- | :--- | :--- |
| `VVB_D0099` | 65s 4D-printing explainer (TTS + SFX) | **`26 / 26` (100%)**, L3 **`4.74`** | **#1 `v4.1_sealed` (`95.5`)** > `vibevideoagent` (`87.5`) > `ours_v4.0` (`79.5`) | **`876.4s`** (**2.5×** faster than v4.0, **2.4×** faster than vva) |
| `MT_01_4D_Hinge_Natural` | 3-turn pure natural-language editing (0 leaked `beat_id`s) | Turn 2 & Turn 3: **`Δdur = 0f`**, **`ΔnarLead = 0f`**, **`MAD = 0.000000`** | **#1 `v4.1_turn3` (`93.0`)** > `ours_v4.0_turn3` (`90.0`) | **`1579.8s`** cumulative (3 turns, `10` bundle & `22` TTS cache hits) |
| `FV_cat_and_coffee` | 15s 13 art eras + 12 dual-layer transitions + audio | **`84 / 86` (`97.7%`)**, Temporal **`12/12` (`100%`)** | #1 `vibevideoagent` (`91.0`) > **#2 `v4.1_sealed` (`88.0`)** > `v4.1_r0` (`81.5`) > `ours_v4.0` (`77.5`) | **`689.8s`** (**2.3×** faster than v4.0, **2.8×** faster than vva) |
| `VVB_W0063` | 8s 60fps Three.js 3D + postprocess + 120 BPM music | **`87 / 88` (`98.9%`)**, L3 **`4.64`** (`AQ 4.8`) | #1 `vibevideoagent` (`92.5`) > **#2 `v4.1_sealed` (`90.0`)** > `ours_v3` (`77.0`) | **`474.4s`** (**6.8×** faster than v3, **3.7×** faster than vva) |

- **9-Case Historical Replay Probe**: `9/9 CLEAN` — reduced `D0099` false-positive advisories from `98 → 4` (`V1_HTML_OVERFLOW: 53 → 0`) while catching both previously missed real graphic-over-text occlusions (`f521`, `f807`) with `0` false positives.
- **Paired V2+V3 Ablation (`FV_cat_and_coffee`)**: Frozen pre-repair `v4.1_r0` (`81.5`) vs sealed `v4.1_sealed` (`88.0`) confirms a **`+6.5`-point** blind gain from a single `V2-Blind → V3-Surgical` pass (`V1` advisories `14 → 0`).

---

## Repository Structure

| Path | Responsibility |
| :--- | :--- |
| `generation/v4/timeline-ledger.mjs` & `generation/v3/stn.mjs` | **v4.1 Axiom 1**: Elastic/fixed STN solver, shared `computeEffectiveOverlapFrames`, turn-versioned ledger, BS.1770 loudness, incremental TTS WAV cache |
| `generation/v4/hot-inspector.mjs` & `three-hook-loader.cjs` | **v4.1 Axiom 2**: Zero-extra-render counterfactual graphic-over-text occlusion probe, Three.js WebGL2/`EffectComposer` blowout & frustum inspector, 3-invariant `proveEditLocality` |
| `generation/v4/provenance-plugin.mjs`, `provenance-loader.cjs`, `package.mjs`, `runtime.mjs` | **v4.1 Axiom 3**: Build-time AST JSX source provenance (`data-c2v-src`), determinism firewall, SHA-256 content-hashed bundle cache |
| `generation/v4/v2-v3-surgical.mjs`, `cli.mjs`, `prompts/` | **v4.1 Axiom 4**: Source-blind V2 evidence packer, provenance defect localizer (`v3-localize`), 10-check cryptographic `seal-final` receipt & `cost-ledger.json` |
| `generation/v4/v4.test.mjs` | **v4.1 Automated Suite**: 15 positive & adversarial E2E/unit tests (incl. Three.js offscreen postprocess, locality, tampering rejection) |
| `generation/v3/` | **v3 Contract & STN Substrate**: Shared STN solver, contract helpers, and v3 regression tests (`v3.test.mjs`) |
| `generation/rig/` | **v2 Declarative Rig Engine**: Unified $\mathbb{R}^3 \times SO(3)$ L1/L2/L3 relation solver, Kokoro ONNX TTS/audio mixer, V1-Temporal/V2-AV, and `V-Edit` |
| `src/`, `src/ffbin.mjs`, `bin/c2v.mjs`, `tests/` | Core Remotion runtime, isolated `ffmpeg`/`ffprobe` resolver, contract/clock checker, lossless-PNG renderer, and 94 unit tests |
| `docs/v4.1-architecture.md` & `docs/method-overview.md` | Full v4.1 architecture & verification record, plus historical v2 rig methodology specification |

---

## Quick Start & Verification

Requirements: **Node.js >= 22**, desktop **Chrome / Chromium** (set `C2V_CHROME` if Chrome is not at the default macOS/Linux path). Optional offline neural TTS setup: `bash scripts/setup-kokoro-tts.sh`.

```bash
npm ci --no-audit --no-fund

# v4.1 End-to-End & Adversarial Suite (15 tests: STN, provenance, graphic occlusion, 3D hook, locality, cryptographic seal)
npm run test:v4

# v3 STN & Contract Suite
npm run test:v3

# Core & v2 Rig Suites (core, generation, edit, audio, three, temporal, verify)
npm run test:all
```

### v4.1 CLI Subcommands (`generation/v4/cli.mjs`)

```bash
node generation/v4/cli.mjs compile-plan   --plan plan.json --out work/
node generation/v4/cli.mjs package        --plan work/compiled-plan.json --src scenes/ --out project/
node generation/v4/cli.mjs inspect-stills --project project/ --frames 0,90,180 --out work/stills/
node generation/v4/cli.mjs v1-engine      --project project/ --out work/v1-report.json
node generation/v4/cli.mjs v2-pack        --project project/ --v1 work/v1-report.json --out work/v2_pack/
node generation/v4/cli.mjs v3-localize    --v1 work/v1-report.json --audit work/v2-audit.json --out work/v3-loc.json
node generation/v4/cli.mjs patch-turn     --prev work/turn1/ --patch patch.json --out work/turn2/
node generation/v4/cli.mjs prove-locality --prev prev_project/ --next next_project/ --edited beat_id --out locality.json
node generation/v4/cli.mjs seal-final     --project project/ --v1 work/v1-report.json --audit work/v2-audit.json --out final.mp4
```

---

## Scope & Current Limitations

- **Verified Strengths**: Native React/SVG 2D & Three.js WebGL2 3D programmatic video generation, exact dual-layer A/B transitions, offline neural TTS/SFX/BGM with BS.1770 loudness control, deterministic graphic-over-text & 3D blowout white-box probes, AST source-line localization, cryptographic delivery sealing, and mathematically verified 3-invariant natural-language multi-turn editing (`Δdur = 0f`, `ΔnarLead = 0f`, `MAD = 0`).
- **Known Limitations**:
  - Stage-gated batch audit (`r0 → V2-Blind → V3-Surgical`) prioritizes structural hygiene and wall-clock efficiency over high-frequency visual/lighting iteration, leaving a small `2.5–3.0` point craft gap on ultra-dense painterly SVG (`FV_cat_and_coffee`) and 3D lighting fill balance (`VVB_W0063`) compared to multi-render exploratory loops.
  - Non-rigid fluid/cloth physics, photorealistic diffusion synthesis, and phoneme-level multi-speaker lip-sync remain out of scope for pure programmatic rendering.
