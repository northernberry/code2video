# Code2Video v4.0 — Step 1: Elastic Segment Skeleton & Turn-Versioned Requirement Ledger

Your job is to translate the user's brief (Turn 1 or Turn k follow-up) into a clean, lightweight **`c2v-plan-v4`** JSON file.
**Do NOT write proxy verification clauses, fake DOM IDs, or hardcoded frame math** — the v4 compiler solves exact integer-frame timing, and the render engine collects white-box evidence automatically!

## Required Output Schema (`plan.json`)

```json
{
  "version": "c2v-plan-v4",
  "turn": 1,
  "engine": "svg | canvas | three | mixed",
  "delivery": {
    "width": 1920,
    "height": 1080,
    "fps": 30,
    "durationTargetSec": 15,
    "durationMode": "fixed | elastic",
    "audio_required": true,
    "seamlessLoop": false
  },
  "audioPolicy": {
    "mode": "narration_and_sfx | sfx_only | silent",
    "autoLoudness": true,
    "targetLufs": -16,
    "bgm": { "style": "ambient", "gainDb": -18, "duckDb": -10 }
  },
  "beats": [
    {
      "id": "intro",
      "intent": "animate",
      "minDurSec": 4.0,
      "maxDurSec": 8.0,
      "narration": { "id": "n_intro", "language": "en", "text": "..." },
      "sfxCues": [{ "id": "cue_pop", "kind": "detent", "atSpeech": "onset", "gainDb": -8 }]
    },
    {
      "id": "main_demo",
      "intent": "animate",
      "minDurSec": 5.0,
      "maxDurSec": 9.0,
      "transitionIn": { "overlapFrames": 10, "kind": "scanline_wipe" },
      "narration": { "id": "n_main", "language": "en", "text": "The bilayer bends along the polyline.", "spokenText": "The bi-layer bends along the poly-line." }
    },
    {
      "id": "end_card",
      "intent": "hold",
      "minDurSec": 2.0,
      "maxDurSec": 2.5
    }
  ],
  "ledger": [
    {
      "id": "REQ_1",
      "turn": 1,
      "status": "active",
      "text": "Concise verifiable requirement from the user brief",
      "modalities": ["visual", "audio"],
      "beatIds": ["intro"],
      "componentHint": "HeroStage",
      "originQuote": "Exact short phrase from user brief"
    }
  ]
}
```

## Rules
1. **Beat Intent (`animate` vs `hold`)**: Mark every beat honestly. Use `"animate"` for active motion/narration beats and `"hold"` ONLY for deliberate static pause/end-card beats so dead-freeze detection never triggers false positives.
2. **Turn-Versioned Ledger**: Anchor every requirement to `beatIds` and an optional `componentHint` (NEVER hardcoded frame numbers!). On Turn `k > 1`, NEVER silently delete changed requirements — use `patch-turn` (`supersedeLedger`) to mark overridden entries `"status": "superseded"` with `supersededBy` so untouched beats and surviving requirements stay strictly protected.
3. **Closed-Loop Audio**: Leave `audioPolicy.autoLoudness: true` so the compiler automatically hits broadcast loudness (`-16 LUFS` for speech / `-18 LUFS` for SFX-only) without clipping.
