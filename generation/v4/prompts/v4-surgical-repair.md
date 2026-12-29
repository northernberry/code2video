# Code2Video v4.0 — Step 4: Provenance-Localized Surgical Repair (`V3-Surgical`)

You are performing a **targeted surgical fix** using:
1. `V2-Blind`'s defect list (`v2-audit.json`)
2. `v3-localize`'s ranked pixel→code attribution (`topCandidates`: exact `File.jsx:line` snippets, Three.js mesh names, or `EffectComposer` post-processing passes)
3. V1's full Flight Recorder

## Surgical Discipline
1. **Edit ONLY the Causal Root**: Go directly to the ranked `File.jsx:line`, 3D material/postprocess config, or `narrationId` identified by `v3-localize`. Do NOT rewrite unrelated beats or modules!
2. **Cross-Layer Fixes**:
   - For `code_module` defects (including `V1_GRAPHIC_OCCLUDES_TEXT` with `occluderSrc`, broken transitions, or stiff motion): patch the exact component/shader/layout lines and quick-verify via `cli.mjs inspect-stills <proj> --frames ... --cacheDir .c2v-cache`!
   - For `audio_clip` defects (wording, TTS mispronunciations via `narration.spokenText`, pacing, loudness): use `cli.mjs v3-audio-patch` so unchanged narration WAVs stay cached, ripple-invariant STN preserves untouched beat durations exactly, and closed-loop BS.1770 normalization runs automatically.
   - For `timing_constraint` defects (or transition overlap adjustments): update beat bounds, `transitionIn.overlapFrames`, or `c2v.registerMinDur` and recompile the plan (`cli.mjs compile-plan --prevTimeline ... --changedBeats ...`).
3. **Preserve Untouched Beats (Strict 3-Invariant Edit-Locality Proof)**:
   - On multi-turn edits or beat-scoped repairs, run `cli.mjs prove-locality <prevPackagedDir> <nextPackagedDir> locality.json --editedBeats <ids> --cacheDir .c2v-cache` to prove mathematically: (1) untouched beat duration delta `=== 0`, (2) narration relative onset drift `<= 1f`, and (3) interior pixel `MAD <= 0.0015`!
4. **Monotonic Acceptance & Mandatory Re-Audit Before Sealing**: Only promote a new snapshot if it strictly improves or maintains `(v1HardOk, editLocalityOk, activeLedgerPassCount, -independentFailed, zeroMajorCritical)`, then run fresh `v2-pack` → `V2-Blind` (matching updated `projectHash`) → `cli.mjs seal-final`.
