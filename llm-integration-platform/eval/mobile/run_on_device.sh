#!/usr/bin/env bash
# Benchmark a GGUF model on a connected Android phone with llama-bench.
#
# Requirements (on this machine):
#   - adb (platform-tools) on PATH or ADB=/path/to/adb
#   - USB debugging enabled on the phone, and the phone authorized for this computer
#   - an Android arm64 build of llama-bench (built with the Android NDK from llama.cpp), passed as BENCH_BIN
#
# Usage:
#   BENCH_BIN=/path/to/llama-bench-android-arm64 ./eval/mobile/run_on_device.sh /path/to/model.gguf [threads]
#
# Writes eval/results/mobile/<device>-<timestamp>.json with device info and the benchmark output.
set -euo pipefail

ADB="${ADB:-adb}"
MODEL="${1:?usage: run_on_device.sh model.gguf [threads]}"
THREADS="${2:-4}"
BENCH_BIN="${BENCH_BIN:?set BENCH_BIN to an arm64 llama-bench binary}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
OUT_DIR="$ROOT/eval/results/mobile"
REMOTE=/data/local/tmp/nexus-eval
mkdir -p "$OUT_DIR"

state="$("$ADB" get-state 2>/dev/null || true)"
if [[ "$state" != "device" ]]; then
  echo "No authorized Android device found (adb state: '${state:-none}')." >&2
  echo "Connect the phone by USB, enable USB debugging, accept the prompt, then re-run." >&2
  "$ADB" devices >&2 || true
  exit 2
fi

model_name="$(basename "$MODEL")"
device="$("$ADB" shell getprop ro.product.model | tr -d '\r' | tr ' ' '_')"
soc="$("$ADB" shell getprop ro.soc.model 2>/dev/null | tr -d '\r' || true)"
android="$("$ADB" shell getprop ro.build.version.release | tr -d '\r')"
ram_kb="$("$ADB" shell grep MemTotal /proc/meminfo | tr -s ' ' | cut -d' ' -f2 | tr -d '\r')"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
out="$OUT_DIR/${device}-${stamp}.json"

"$ADB" shell "mkdir -p $REMOTE" >/dev/null
"$ADB" push "$BENCH_BIN" "$REMOTE/llama-bench" >/dev/null
"$ADB" shell "chmod 755 $REMOTE/llama-bench"
"$ADB" push "$MODEL" "$REMOTE/$model_name" >/dev/null

# Prompt processing (512 tokens) and token generation (128 tokens), 3 repetitions, JSON output.
bench_json="$("$ADB" shell "$REMOTE/llama-bench -m $REMOTE/$model_name -t $THREADS -p 512 -n 128 -r 3 -o json" | tr -d '\r')"

python3 - "$out" "$device" "$soc" "$android" "$ram_kb" "$model_name" "$THREADS" "$stamp" <<'PY' <<<"$bench_json"
import json, sys
out, device, soc, android, ram_kb, model, threads, stamp = sys.argv[1:9]
raw = sys.stdin.read()
try:
    bench = json.loads(raw[raw.index('['):])
except Exception as e:
    bench = {"parse_error": str(e), "raw": raw[-2000:]}
doc = {
    "timestamp_utc": stamp,
    "device": {"model": device.replace('_', ' '), "soc": soc, "android": android, "ram_kb": int(ram_kb or 0)},
    "model": model,
    "threads": int(threads),
    "llama_bench": bench,
}
json.dump(doc, open(out, "w"), indent=2)
print("wrote", out)
PY
"$ADB" shell "rm -rf $REMOTE" >/dev/null || true
