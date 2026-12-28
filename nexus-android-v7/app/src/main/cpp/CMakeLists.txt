cmake_minimum_required(VERSION 3.22.1)
project("nexus-llama" VERSION 2.0.0 LANGUAGES C CXX)

set(CMAKE_C_STANDARD 17)
set(CMAKE_CXX_STANDARD 17)

# ── llama.cpp, pinned ──────────────────────────────────────────────────────
# Same build as the desktop clients (nexus-desktop-v2/bin/*/runtime.json) so the server's
# runtime-compatibility check covers Android too. Pinned to the commit (tags can move).
#   build b11972  →  commit cf24317bea431b807dc93319d74c61bed6e20aff
# To build against a local checkout instead: -DNEXUS_LLAMA_CPP_SOURCE=/path/to/llama.cpp
set(NEXUS_LLAMA_CPP_BUILD "b11972")
set(NEXUS_LLAMA_CPP_COMMIT "cf24317bea431b807dc93319d74c61bed6e20aff")
set(NEXUS_LLAMA_CPP_SOURCE "" CACHE PATH "Optional local llama.cpp source tree (must be ${NEXUS_LLAMA_CPP_BUILD})")

if(NOT NEXUS_LLAMA_CPP_SOURCE AND DEFINED ENV{NEXUS_LLAMA_CPP_SOURCE})
    set(NEXUS_LLAMA_CPP_SOURCE "$ENV{NEXUS_LLAMA_CPP_SOURCE}" CACHE PATH "" FORCE)
endif()

set(LLAMA_BUILD_TESTS OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_EXAMPLES OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TOOLS OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_SERVER OFF CACHE BOOL "" FORCE)
set(LLAMA_CURL OFF CACHE BOOL "" FORCE)
# Multimodal (vision) support: build only the libmtmd library, not the rest of llama.cpp's tools.
set(LLAMA_BUILD_MTMD ON CACHE BOOL "" FORCE)
set(MTMD_VIDEO OFF CACHE BOOL "" FORCE)

if(NEXUS_LLAMA_CPP_SOURCE)
    set(LLAMA_SRC ${NEXUS_LLAMA_CPP_SOURCE})
    add_subdirectory(${LLAMA_SRC} build-llama)
else()
    include(FetchContent)
    FetchContent_Declare(
        llama_cpp
        GIT_REPOSITORY https://github.com/ggml-org/llama.cpp.git
        GIT_TAG        ${NEXUS_LLAMA_CPP_COMMIT}
    )
    FetchContent_MakeAvailable(llama_cpp)
    set(LLAMA_SRC ${llama_cpp_SOURCE_DIR})
endif()

# Build our JNI bridge as a shared library
add_library(nexus_llama SHARED nexus_jni.cpp)

target_compile_definitions(nexus_llama PRIVATE NEXUS_LLAMA_CPP_BUILD="${NEXUS_LLAMA_CPP_BUILD}")

target_include_directories(nexus_llama PRIVATE
    ${LLAMA_SRC}/include
    ${LLAMA_SRC}/common
    ${LLAMA_SRC}/ggml/include
    ${LLAMA_SRC}/vendor
    ${LLAMA_SRC}/tools/mtmd
    ${LLAMA_SRC}
)

# llama.cpp renamed its helper library target from "common" to "llama-common".
target_link_libraries(nexus_llama
    llama
    llama-common
    mtmd
    android
    log
)
