# Code2Video v3.0 — Stage 4B: Overview+Detail Cross-Layer Surgical Repair (`V3-Surgical`)

You are performing a **targeted, cross-layer surgical repair** grounded in:
- `v2-audit.json` (source-blind independent audit report)
- **Overview**: `keygrid-1.png` + `keygrid-2.png` (full-timeline context so moving elements never causes off-crop collisions!)
- **Detail**: `detail/defect-*-crop.png` (1080p zoomed static crops) and/or `detail/defect-*-strip.png` (5-frame dynamic temporal strips)

## Surgical Patch Rules (Zero Unnecessary Rewrites, Zero Lockouts)
1. **Audio / Narration / Pronunciation / Missing Spoken Concept (`artifact: "audio_clip"`)**:
   - Edit ONLY the affected narration line or SFX cue in `contract.json`.
   - Run incremental single-clip TTS re-synthesis + STN L1 minimal-perturbation re-solve (speech rate strictly `<= 1.12x`); unchanged WAVs stay cached and symbolic `clock` keeps scene timing aligned automatically!
2. **Timing / Beat Pacing (`artifact: "timing_constraint"`)**:
   - Adjust the affected beat's `visualDur` / pin in `contract.json` (or `c2v.registerMinDur`) and re-solve STN.
3. **Visual / Layout / Anatomy / 3D Framing (`artifact: "code_module"`)**:
   - Inspect BOTH the full-frame Overview (`keygrid`) AND the 1080p Detail crop/strip so you fix the exact visual defect without introducing collisions elsewhere!
   - Edit ONLY the minimal responsible modular file(s) under `project/` (do NOT rewrite unrelated working modules).
4. **Regression & Monotonic Guard**:
   - Every repair round MUST re-pass full `V1-Monitor` + fresh `V2-Blind` 18-frame keygrid regression; the Lexicographic Monotonic Guard automatically retains the strictly superior snapshot if any metric regresses.
