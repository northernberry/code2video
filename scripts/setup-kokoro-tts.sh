#!/usr/bin/env bash
# Cross-platform one-time offline setup for sherpa-onnx + Kokoro v1.1-zh (103 zh/en neural speakers).
# Works identically on macOS (arm64/x86_64) and Linux (x86_64/arm64 ECS).
# After setup, synthesis runs 100% offline on CPU with zero network calls.
#
# Optional env vars:
#   C2V_TTS_CACHE_DIR   Default: ~/.cache/code2video
#   HF_ENDPOINT         Set e.g. https://hf-mirror.com for faster mirror download
#   KOKORO_QUANTIZED=1  Download smaller INT8 model (~140 MB) instead of FP32 (~330 MB)

set -euo pipefail

CACHE_DIR="${C2V_TTS_CACHE_DIR:-$HOME/.cache/code2video}"
VENV_DIR="$CACHE_DIR/tts-venv"
if [[ "${KOKORO_QUANTIZED:-0}" == "1" ]]; then
  MODEL_NAME="kokoro-int8-multi-lang-v1_1"
else
  MODEL_NAME="kokoro-multi-lang-v1_1"
fi
MODEL_DIR="$CACHE_DIR/tts/$MODEL_NAME"

mkdir -p "$CACHE_DIR/tts"

echo "[1/2] Installing sherpa-onnx (<2.0 for built-in espeak-ng English OOV support) into isolated venv: $VENV_DIR"
if command -v uv >/dev/null 2>&1; then
  uv venv "$VENV_DIR"
  uv pip install --python "$VENV_DIR/bin/python" "sherpa-onnx<2.0"
else
  python3 -m venv "$VENV_DIR"
  "$VENV_DIR/bin/pip" install --upgrade pip "sherpa-onnx<2.0"
fi

echo "[2/2] Downloading $MODEL_NAME into $MODEL_DIR"
if command -v uvx >/dev/null 2>&1; then
  uvx --from huggingface_hub hf download "csukuangfj/$MODEL_NAME" --local-dir "$MODEL_DIR"
else
  ARCHIVE="$CACHE_DIR/tts/$MODEL_NAME.tar.bz2"
  URL="https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/$MODEL_NAME.tar.bz2"
  curl -fSL -C - -o "$ARCHIVE" "$URL"
  tar -xjf "$ARCHIVE" -C "$CACHE_DIR/tts"
  rm -f "$ARCHIVE"
fi

echo ""
echo "Kokoro offline TTS setup complete!"
echo "Auto-detected by code2video, or export explicitly (e.g. inside an offline Linux ECS container):"
echo "  export C2V_TTS_PYTHON=\"$VENV_DIR/bin/python\""
echo "  export C2V_TTS_KOKORO_DIR=\"$MODEL_DIR\""
