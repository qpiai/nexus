#!/usr/bin/env bash
# Build the signed release APK and (optionally) publish it to the Nexus server.
# One-time setup (about 2.3 GB): JDK 17 (Temurin), Android cmdline-tools, then
#   sdkmanager "platform-tools" "platforms;android-35" "build-tools;35.0.0" "ndk;27.2.12479018" "cmake;3.22.1"
# and a llama.cpp checkout at the pinned commit (see app/src/main/cpp/CMakeLists.txt):
#   git init llama.cpp && cd llama.cpp && git remote add origin https://github.com/ggml-org/llama.cpp.git \
#     && git fetch --depth 1 origin cf24317bea431b807dc93319d74c61bed6e20aff && git checkout FETCH_HEAD
# Required env: JAVA_HOME ANDROID_HOME NEXUS_LLAMA_CPP_SOURCE.
# Signing: NEXUS_KEYSTORE (default ~/.nexus-signing/nexus-release.jks), password in ~/.nexus-signing/pass.txt.
# Back the keystore up: an app update only installs over an app signed with the same key.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${JAVA_HOME:?}" "${ANDROID_HOME:?}" "${NEXUS_LLAMA_CPP_SOURCE:?}"
export ANDROID_SDK_ROOT="$ANDROID_HOME" PATH="$JAVA_HOME/bin:$PATH"
export NEXUS_KEYSTORE="${NEXUS_KEYSTORE:-$HOME/.nexus-signing/nexus-release.jks}"
export NEXUS_KEYSTORE_PASSWORD="${NEXUS_KEYSTORE_PASSWORD:-$(cat "$HOME/.nexus-signing/pass.txt")}"
export NEXUS_KEY_ALIAS="${NEXUS_KEY_ALIAS:-nexus}"
./gradlew --no-daemon assembleRelease
echo "APK: $PWD/app/build/outputs/apk/release/app-release.apk"
echo "Publish: copy it to llm-integration-platform/releases/nexus-android.apk and add an 'android' entry to manifest.json (version = versionName)."
