#!/usr/bin/env python3
"""Offline cross-platform neural TTS runner using sherpa-onnx + Kokoro v1.1-zh.

Runs identically on macOS (Apple Silicon / Intel) and Linux (x86_64 / arm64 ECS) on CPU,
with zero runtime network calls and zero dependencies beyond `sherpa-onnx` + Python stdlib.
"""

import argparse
import json
import os
import re
import struct
import sys
import wave

import sherpa_onnx


def normalize_en_symbols(text: str) -> str:
    # Expand common broadcast/stat symbols so English TTS speaks them naturally with zero OOV.
    t = text.replace("—", ", ").replace("–", " to ")
    t = re.sub(r"(\d+(?:\.\d+)?)\s*%", r"\1 percent", t)
    t = re.sub(r"\+(\d+(?:\.\d+)?)", r"plus \1", t)
    t = re.sub(r"\bMVP\b", "M V P", t)
    return t

# Kokoro v1.1-zh (103 speakers) canonical default mapping.
# 0..1: af_maple, af_sol | 2: bf_vale | 3..57: zf_* (Chinese female) | 58..102: zm_* (Chinese male)
NAMED_VOICES = {
    "af_maple": 0,
    "af_sol": 1,
    "bf_vale": 2,
    "zf_001": 3,
    "zf_002": 4,
    "zf_003": 5,
    "zf_004": 6,
    "zf_005": 7,
    "zf_006": 8,
    "zf_007": 9,
    "zf_008": 10,
    "zm_009": 58,
    "zm_010": 59,
    "zm_011": 60,
    "zm_012": 61,
}

DEFAULT_ZH_SID = 3   # zf_001 (warm Mandarin female)
DEFAULT_EN_SID = 0   # af_maple (natural US English female)


def resolve_speaker(language: str, voice: str | None) -> tuple[int, str]:
    if voice is not None and str(voice).strip() != "":
        v = str(voice).strip()
        if v.isdigit():
            sid = int(v)
            return sid, f"sid_{sid}"
        low = v.lower()
        if low in NAMED_VOICES:
            return NAMED_VOICES[low], low
        if low in ("zh_female", "zh", "chinese", "female_zh"):
            return DEFAULT_ZH_SID, "zf_001"
        if low in ("zh_male", "male_zh"):
            return 58, "zm_009"
        if low in ("en_female", "en", "english", "female_en"):
            return DEFAULT_EN_SID, "af_maple"
        if low in ("en_gb", "british"):
            return 2, "bf_vale"
        raise ValueError(f"Unknown Kokoro voice '{v}' (use integer sid 0..102 or named voice like zf_001 / zm_009 / af_maple / af_sol / bf_vale)")

    lang = (language or "en").lower()[:2]
    if lang == "zh":
        return DEFAULT_ZH_SID, "zf_001"
    return DEFAULT_EN_SID, "af_maple"


def find_model_files(model_dir: str, language: str = "en", voice_name: str = "") -> dict:
    model_fp32 = os.path.join(model_dir, "model.onnx")
    model_int8 = os.path.join(model_dir, "model.int8.onnx")
    if os.path.isfile(model_fp32):
        model_path = model_fp32
        model_file = "model.onnx"
    elif os.path.isfile(model_int8):
        model_path = model_int8
        model_file = "model.int8.onnx"
    else:
        raise FileNotFoundError(f"Missing model.onnx or model.int8.onnx in {model_dir}")

    voices_path = os.path.join(model_dir, "voices.bin")
    tokens_path = os.path.join(model_dir, "tokens.txt")
    for p in (voices_path, tokens_path):
        if not os.path.isfile(p):
            raise FileNotFoundError(f"Missing required Kokoro file: {p}")

    ver_str = getattr(sherpa_onnx, "__version__", "0.0.0")
    try:
        major_ver = int(str(ver_str).split(".")[0])
    except Exception:
        major_ver = 0

    lang = (language or "en").lower()[:2]
    is_zh = lang == "zh"

    data_dir = os.path.join(model_dir, "espeak-ng-data")
    dict_dir = os.path.join(model_dir, "dict")
    en_lex = "lexicon-gb-en.txt" if voice_name.startswith("bf_") else "lexicon-us-en.txt"

    # Strictly isolate language-specific lexicons and text-normalization FSTs:
    # Passing number-zh.fst / lexicon-zh.txt during English synthesis converts Arabic digits
    # (e.g. 65, 7.0, 35.1, 2015) into Mandarin words inside English sentences.
    if is_zh:
        lexicon_candidates = (
            os.path.join(model_dir, en_lex),
            os.path.join(model_dir, "lexicon-zh.txt"),
        )
        rule_fst_candidates = (
            os.path.join(model_dir, "phone-zh.fst"),
            os.path.join(model_dir, "date-zh.fst"),
            os.path.join(model_dir, "number-zh.fst"),
        )
        lexicon_mode = "zh_en"
    else:
        lexicon_candidates = (os.path.join(model_dir, en_lex),)
        rule_fst_candidates = ()
        lexicon_mode = "en_only"

    lexicons = [p for p in lexicon_candidates if os.path.isfile(p)]
    rule_fsts = [p for p in rule_fst_candidates if os.path.isfile(p)]

    # sherpa-onnx >= 2.0 deprecates data_dir & dict_dir in favor of lexicons directly
    return {
        "model_path": model_path,
        "model_file": model_file,
        "voices_path": voices_path,
        "tokens_path": tokens_path,
        "data_dir": "" if major_ver >= 2 else (data_dir if os.path.isdir(data_dir) else ""),
        "dict_dir": "" if (major_ver >= 2 or not is_zh) else (dict_dir if os.path.isdir(dict_dir) else ""),
        "lexicon": ",".join(lexicons),
        "rule_fsts": ",".join(rule_fsts),
        "lang": "" if is_zh else "en",
        "lexicon_mode": lexicon_mode,
        "rule_fsts_used": [os.path.basename(p) for p in rule_fsts],
    }


def write_mono_wav16(out_path: str, samples, sample_rate: int) -> int:
    n = len(samples)
    buf = bytearray(n * 2)
    for i, s in enumerate(samples):
        if s > 1.0:
            v = 32767
        elif s < -1.0:
            v = -32767
        else:
            v = int(round(s * 32767.0))
        struct.pack_into("<h", buf, i * 2, v)
    with wave.open(out_path, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(buf)
    return n


def main() -> int:
    ap = argparse.ArgumentParser(description="Synthesize speech offline via sherpa-onnx Kokoro v1.1-zh")
    ap.add_argument("--model-dir", required=True)
    ap.add_argument("--text", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--language", default="en")
    ap.add_argument("--voice", default="")
    ap.add_argument("--speed", type=float, default=1.0)
    ap.add_argument("--threads", type=int, default=min(4, os.cpu_count() or 2))
    args = ap.parse_args()

    text = args.text.strip()
    if not text:
        raise ValueError("Empty narration text")
    if (args.language or "en").lower()[:2] != "zh":
        text = normalize_en_symbols(text)

    speed = max(0.7, min(1.5, float(args.speed)))
    sid, voice_name = resolve_speaker(args.language, args.voice or None)
    files = find_model_files(args.model_dir, args.language, voice_name)

    kokoro_cfg = sherpa_onnx.OfflineTtsKokoroModelConfig(
        model=files["model_path"],
        voices=files["voices_path"],
        tokens=files["tokens_path"],
        lexicon=files["lexicon"],
        data_dir=files["data_dir"],
        dict_dir=files["dict_dir"],
        lang=files["lang"],
    )
    tts_cfg = sherpa_onnx.OfflineTtsConfig(
        model=sherpa_onnx.OfflineTtsModelConfig(
            kokoro=kokoro_cfg,
            num_threads=max(1, args.threads),
            provider="cpu",
        ),
        rule_fsts=files["rule_fsts"],
        max_num_sentences=1,
    )
    if not tts_cfg.validate():
        raise RuntimeError("Invalid sherpa-onnx OfflineTtsConfig for Kokoro model")

    tts = sherpa_onnx.OfflineTts(tts_cfg)
    if sid < 0 or sid >= tts.num_speakers:
        raise ValueError(f"Speaker sid={sid} out of range [0, {tts.num_speakers})")

    audio = tts.generate(text, sid=sid, speed=speed)
    if not audio.samples or len(audio.samples) == 0:
        raise RuntimeError("Kokoro TTS generated 0 audio samples")

    n = write_mono_wav16(args.out, audio.samples, audio.sample_rate)
    meta = {
        "provider": "kokoro_onnx",
        "sherpaVersion": getattr(sherpa_onnx, "__version__", "unknown"),
        "modelFile": files["model_file"],
        "modelDir": os.path.basename(os.path.abspath(args.model_dir)),
        "sid": sid,
        "voice": voice_name,
        "lexiconMode": files["lexicon_mode"],
        "ruleFstsUsed": files["rule_fsts_used"],
        "sampleRate": int(audio.sample_rate),
        "numSamples": n,
        "durationSec": round(n / float(audio.sample_rate), 4),
        "speed": speed,
    }
    print(json.dumps(meta, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"KOKORO_TTS_ERROR: {exc}", file=sys.stderr)
        sys.exit(1)
