# Binaries (not in git)

| What | How to get it |
|---|---|
| Desktop `llama-server` (`nexus-desktop-v2/bin/<platform>/`) | `npm run update-llama-cpp -- b11972` (downloads from ggml-org and verifies SHA-256) |
| Web platform llama.cpp (`llm-integration-platform/runtime/llama-cpp/`) | Fetched automatically on first GGUF inference |
| Android llama.cpp | Fetched by CMake during the build |
| Android `abtest` flavor libraries | Not distributed; that flavor is for internal benchmarking and is not needed |
| Prebuilt client apps | [Releases](https://github.com/qpiai/nexus/releases) |
