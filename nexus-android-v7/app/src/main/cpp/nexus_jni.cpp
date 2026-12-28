#include <android/log.h>
#include <jni.h>
#include <chrono>
#include <cmath>
#include <iomanip>
#include <sstream>
#include <string>
#include <unistd.h>
#include <vector>
#include <sampling.h>

#include "logging.h"
#include "chat.h"
#include "common.h"
#include "llama.h"
#include "mtmd.h"
#include "mtmd-helper.h"

// llama.cpp removed common_batch_clear/common_batch_add when it moved common/ to the new
// common_batch class (llama_batch_ext). This bridge still drives plain llama_batch + llama_decode,
// so it keeps its own copies of those two helpers (same behaviour as the upstream originals).
static void nexus_batch_clear(llama_batch & batch) {
    batch.n_tokens = 0;
}

static void nexus_batch_add(llama_batch & batch, llama_token id, llama_pos pos,
                            const std::vector<llama_seq_id> & seq_ids, bool logits) {
    batch.token   [batch.n_tokens] = id;
    batch.pos     [batch.n_tokens] = pos;
    batch.n_seq_id[batch.n_tokens] = (int32_t) seq_ids.size();
    for (size_t i = 0; i < seq_ids.size(); ++i) {
        batch.seq_id[batch.n_tokens][i] = seq_ids[i];
    }
    batch.logits  [batch.n_tokens] = logits;
    batch.n_tokens++;
}

// ── LLama resources ──

constexpr int   N_THREADS_MIN        = 2;
constexpr int   N_THREADS_MAX        = 4;
constexpr int   N_THREADS_HEADROOM   = 2;

constexpr int   DEFAULT_CONTEXT_SIZE = 8192;
constexpr int   OVERFLOW_HEADROOM    = 4;
constexpr int   BATCH_SIZE           = 512;
constexpr float DEFAULT_SAMPLER_TEMP = 0.3f;

/** Engine settings the app can change (used by remote ablation runs; the defaults are what the app always used). */
struct NexusOptions {
    int  threads    = 0;      // 0 = automatic (2..4, leaving two cores free)
    int  ctx        = DEFAULT_CONTEXT_SIZE;
    int  batch      = BATCH_SIZE;
    int  ubatch     = BATCH_SIZE;
    int  flash      = -1;     // -1 auto, 0 off, 1 on
    int  kvType     = 1;      // ggml_type of the K and V cache: 1 = f16, 8 = q8_0, 2 = q4_0
    bool mmap       = true;
    int  threadsBatch = 0;    // threads for prompt processing; 0 = same as threads
};
static NexusOptions g_opt;
static int g_ctx_effective = DEFAULT_CONTEXT_SIZE;

static llama_model                   * g_model;
static llama_context                 * g_context;
static llama_batch                     g_batch;
static common_chat_templates_ptr       g_chat_templates;
static common_sampler                * g_sampler;
static mtmd_context                  * g_mtmd;          // vision projector (null = text only)
static int                             g_threads = 4;

// ── Timing (exact numbers for the speed shown in the app and for remote evals) ──

using clk = std::chrono::steady_clock;
static clk::time_point t_prompt_start, t_gen_start, t_last_token;
static int64_t stat_prompt_tokens = 0, stat_prompt_ms = 0, stat_gen_tokens = 0;
static bool    stat_have_first_token = false;
static int64_t ms_between(clk::time_point a, clk::time_point b) {
    return std::chrono::duration_cast<std::chrono::milliseconds>(b - a).count();
}

// ── JNI: init ──

extern "C"
JNIEXPORT void JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeInit(JNIEnv *env, jobject, jstring nativeLibDir) {
    llama_log_set(nexus_android_log_callback, nullptr);
    mtmd_helper_log_set(nexus_android_log_callback, nullptr);

    const auto *path = env->GetStringUTFChars(nativeLibDir, 0);
    LOGi("Loading backends from %s", path);
    ggml_backend_load_all_from_path(path);
    env->ReleaseStringUTFChars(nativeLibDir, path);

    llama_backend_init();
    LOGi("Backend initialized.");
}

// ── JNI: load model ──

extern "C"
JNIEXPORT jint JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeLoadModel(JNIEnv *env, jobject, jstring jmodelPath) {
    llama_model_params model_params = llama_model_default_params();
    const auto *model_path = env->GetStringUTFChars(jmodelPath, 0);
    LOGd("Loading model from: %s", model_path);
    if (!g_opt.mmap) model_params.load_mode = LLAMA_LOAD_MODE_NONE;   // read the file into memory instead of mapping it

    auto *model = llama_model_load_from_file(model_path, model_params);
    env->ReleaseStringUTFChars(jmodelPath, model_path);
    if (!model) {
        LOGe("Failed to load model");
        return 1;
    }
    g_model = model;
    return 0;
}

// ── Helper: create context ──

static llama_context *init_context(llama_model *model, const int n_ctx_default = DEFAULT_CONTEXT_SIZE) {
    if (!model) {
        LOGe("%s: model cannot be null", __func__);
        return nullptr;
    }

    const int n_ctx = g_opt.ctx > 0 ? g_opt.ctx : n_ctx_default;
    g_ctx_effective = n_ctx;
    g_threads = g_opt.threads > 0 ? g_opt.threads
              : std::max(N_THREADS_MIN, std::min(N_THREADS_MAX, (int) sysconf(_SC_NPROCESSORS_ONLN) - N_THREADS_HEADROOM));
    LOGi("%s: Using %d threads, ctx %d, batch %d/%d, flash %d, kv type %d", __func__, g_threads, n_ctx, g_opt.batch, g_opt.ubatch, g_opt.flash, g_opt.kvType);

    llama_context_params ctx_params = llama_context_default_params();
    ctx_params.n_ctx     = n_ctx;
    ctx_params.n_batch   = g_opt.batch;
    ctx_params.n_ubatch  = g_opt.ubatch;
    ctx_params.n_threads = g_threads;
    ctx_params.n_threads_batch = g_opt.threadsBatch > 0 ? g_opt.threadsBatch : g_threads;
    ctx_params.flash_attn_type = g_opt.flash < 0 ? LLAMA_FLASH_ATTN_TYPE_AUTO : (g_opt.flash ? LLAMA_FLASH_ATTN_TYPE_ENABLED : LLAMA_FLASH_ATTN_TYPE_DISABLED);
    if (g_opt.kvType != 1) {   // a quantised value cache needs flash attention
        ctx_params.type_k = (ggml_type) g_opt.kvType;
        ctx_params.type_v = (ggml_type) g_opt.kvType;
        ctx_params.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_ENABLED;
    }

    auto *context = llama_init_from_model(model, ctx_params);
    if (!context) {
        LOGe("%s: llama_init_from_model() returned null", __func__);
    }
    return context;
}

// Temperature 0 means "always the most likely token". The full sampler chain (penalties, top-k, top-p, min-p, sort) then
// does a lot of work over the whole vocabulary for the same answer; with Qwen3.5's 248k-token vocabulary that is a large
// part of each token's time on a phone. So at temperature 0 we take the argmax of the logits directly.
static bool g_greedy = false;

static common_sampler *new_sampler(float temp) {
    g_greedy = temp <= 0.0f;
    common_params_sampling sparams;
    sparams.temp = temp;
    return common_sampler_init(g_model, sparams);
}

/** Change engine settings; they apply the next time a model is loaded. kvType: 1 f16, 8 q8_0, 2 q4_0. flash: -1 auto, 0 off, 1 on. */
extern "C"
JNIEXPORT void JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeSetOptions(JNIEnv *, jobject, jint threads, jint ctx, jint batch, jint ubatch, jint flash, jint kvType, jboolean mmap, jint threadsBatch) {
    g_opt.threadsBatch = threadsBatch; g_opt.threads = threads; g_opt.ctx = ctx > 0 ? ctx : DEFAULT_CONTEXT_SIZE;
    g_opt.batch = batch > 0 ? batch : BATCH_SIZE; g_opt.ubatch = ubatch > 0 ? std::min(ubatch, g_opt.batch) : g_opt.batch;
    g_opt.flash = flash; g_opt.kvType = kvType; g_opt.mmap = mmap == JNI_TRUE;
}

/** What the loaded context really uses, for reports. */
extern "C"
JNIEXPORT jstring JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeGetInfo(JNIEnv *env, jobject) {
    char buf[256];
    snprintf(buf, sizeof buf, "threads=%d tb=%d ctx=%d batch=%d ubatch=%d flash=%d kv=%d mmap=%d model_mb=%lld",
             g_threads, g_opt.threadsBatch > 0 ? g_opt.threadsBatch : g_threads, g_ctx_effective, g_opt.batch, g_opt.ubatch, g_opt.flash, g_opt.kvType, g_opt.mmap ? 1 : 0,
             g_model ? (long long) (llama_model_size(g_model) / (1024 * 1024)) : 0LL);
    return env->NewStringUTF(buf);
}

// ── JNI: prepare ──

extern "C"
JNIEXPORT jint JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativePrepare(JNIEnv *, jobject) {
    auto *context = init_context(g_model);
    if (!context) { return 1; }
    g_context = context;
    g_batch = llama_batch_init(g_opt.batch, 0, 1);
    g_chat_templates = common_chat_templates_init(g_model, "");
    g_sampler = new_sampler(DEFAULT_SAMPLER_TEMP);
    return 0;
}

/** Temperature for the next answers (0 = always the most likely token, used by evals). */
extern "C"
JNIEXPORT void JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeSetTemperature(JNIEnv *, jobject, jfloat temp) {
    if (!g_model) return;
    if (g_sampler) common_sampler_free(g_sampler);
    g_sampler = new_sampler(temp < 0 ? 0.0f : temp);
}

// ── Chat state ──

constexpr const char *ROLE_SYSTEM    = "system";
constexpr const char *ROLE_USER      = "user";
constexpr const char *ROLE_ASSISTANT = "assistant";

static std::vector<common_chat_msg> chat_msgs;
static llama_pos system_prompt_position;
static llama_pos current_position;
static bool      turn_open = false;  // an answer was started but not yet recorded in chat_msgs

static void reset_long_term_states(const bool clear_kv_cache = true) {
    chat_msgs.clear();
    system_prompt_position = 0;
    current_position = 0;
    turn_open = false;
    if (clear_kv_cache && g_context)
        llama_memory_clear(llama_get_memory(g_context), false);
}

static llama_pos stop_generation_position;
static std::string cached_token_chars;
static std::ostringstream assistant_ss;

static void reset_short_term_states() {
    stop_generation_position = 0;
    cached_token_chars.clear();
    assistant_ss.str("");
    assistant_ss.clear();
}

// ── Context shifting ──

static void shift_context() {
    const int n_discard = (current_position - system_prompt_position) / 2;
    LOGi("%s: Discarding %d tokens", __func__, n_discard);
    llama_memory_seq_rm(llama_get_memory(g_context), 0, system_prompt_position, system_prompt_position + n_discard);
    llama_memory_seq_add(llama_get_memory(g_context), 0, system_prompt_position + n_discard, current_position, -n_discard);
    current_position -= n_discard;
    LOGi("%s: Context shift done. Position: %d", __func__, current_position);
}

// ── Chat formatting ──

static bool has_template() {
    return common_chat_templates_was_explicit(g_chat_templates.get());
}

// Reasoning models (e.g. Qwen3.5) otherwise "think" first, which can use the whole answer budget before any
// visible text. Like the server (enable_thinking=false), start the answer with an empty think block.
static bool g_thinking = false;
static std::string answer_prefill() {
    if (g_thinking || !g_model) return "";
    const auto *vocab = llama_model_get_vocab(g_model);
    const auto t = common_tokenize(vocab, "<think>", false, true);
    if (t.size() != 1) return "";   // the model has no single <think> token: not a reasoning template
    return "<think>\n\n</think>\n\n";
}

extern "C"
JNIEXPORT void JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeSetThinking(JNIEnv *, jobject, jboolean on) {
    g_thinking = on == JNI_TRUE;
}

static std::string chat_add_and_format(const std::string &role, const std::string &content) {
    common_chat_msg new_msg;
    new_msg.role = role;
    new_msg.content = content;
    auto formatted = common_chat_format_single(
            g_chat_templates.get(), chat_msgs, new_msg, role == ROLE_USER, false);
    chat_msgs.push_back(new_msg);
    LOGd("%s: Formatted %s message: %s", __func__, role.c_str(), formatted.c_str());
    return formatted;
}

/** Record the answer being generated so the next turn's formatting sees the whole conversation. */
static void close_turn() {
    if (!turn_open) return;
    if (has_template()) chat_add_and_format(ROLE_ASSISTANT, assistant_ss.str());
    turn_open = false;
}

// ── Batch decode helper ──

static int decode_tokens_in_batches(
        llama_context *context,
        llama_batch &batch,
        const llama_tokens &tokens,
        const llama_pos start_pos,
        const bool compute_last_logit = false) {
    LOGd("%s: Decode %d tokens at position %d", __func__, (int) tokens.size(), start_pos);
    for (int i = 0; i < (int) tokens.size(); i += g_opt.batch) {
        const int cur_batch_size = std::min((int) tokens.size() - i, g_opt.batch);
        nexus_batch_clear(batch);

        if (start_pos + i + cur_batch_size >= g_ctx_effective - OVERFLOW_HEADROOM) {
            LOGw("%s: Context full, shifting...", __func__);
            shift_context();
        }

        for (int j = 0; j < cur_batch_size; j++) {
            const llama_token token_id = tokens[i + j];
            const llama_pos position = start_pos + i + j;
            const bool want_logit = compute_last_logit && (i + j == (int) tokens.size() - 1);
            nexus_batch_add(batch, token_id, position, {0}, want_logit);
        }

        if (llama_decode(context, batch)) {
            LOGe("%s: llama_decode failed", __func__);
            return 1;
        }
    }
    return 0;
}

// ── JNI: process system prompt ──

extern "C"
JNIEXPORT jint JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeSetSystemPrompt(JNIEnv *env, jobject, jstring jprompt) {
    reset_long_term_states();
    reset_short_term_states();

    const auto *system_prompt = env->GetStringUTFChars(jprompt, nullptr);
    std::string formatted(system_prompt);
    env->ReleaseStringUTFChars(jprompt, system_prompt);

    const bool has_tmpl = has_template();
    if (has_tmpl) {
        formatted = chat_add_and_format(ROLE_SYSTEM, formatted);
    }

    const auto system_tokens = common_tokenize(g_context, formatted, has_tmpl, has_tmpl);

    const int max_batch = g_ctx_effective - OVERFLOW_HEADROOM;
    if ((int) system_tokens.size() > max_batch) {
        LOGe("System prompt too long: %d tokens, max: %d", (int) system_tokens.size(), max_batch);
        return 1;
    }

    if (decode_tokens_in_batches(g_context, g_batch, system_tokens, current_position)) {
        LOGe("llama_decode() failed for system prompt");
        return 2;
    }

    system_prompt_position = current_position = (int) system_tokens.size();
    return 0;
}

// ── JNI: start a fresh conversation (keeps the model loaded) ──

extern "C"
JNIEXPORT void JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeResetConversation(JNIEnv *, jobject) {
    reset_long_term_states(true);
    reset_short_term_states();
}

/**
 * Restore an earlier conversation (chat history saved on the phone) into the model's memory in one pass,
 * formatted exactly the way the model's own chat template would have formatted it live.
 */
extern "C"
JNIEXPORT jint JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeLoadHistory(JNIEnv *env, jobject, jobjectArray jroles, jobjectArray jcontents) {
    reset_long_term_states(true);
    reset_short_term_states();
    const int n = env->GetArrayLength(jroles);
    std::vector<common_chat_msg> msgs;
    for (int i = 0; i < n; i++) {
        auto jr = (jstring) env->GetObjectArrayElement(jroles, i);
        auto jc = (jstring) env->GetObjectArrayElement(jcontents, i);
        const char *r = env->GetStringUTFChars(jr, nullptr);
        const char *c = env->GetStringUTFChars(jc, nullptr);
        common_chat_msg m; m.role = r; m.content = c;
        env->ReleaseStringUTFChars(jr, r); env->ReleaseStringUTFChars(jc, c);
        env->DeleteLocalRef(jr); env->DeleteLocalRef(jc);
        if (m.role == ROLE_USER || m.role == ROLE_ASSISTANT || m.role == ROLE_SYSTEM) msgs.push_back(m);
    }
    if (msgs.empty()) return 0;

    llama_tokens tokens;
    const bool has_tmpl = has_template();
    if (has_tmpl) {
        common_chat_templates_inputs in;
        in.messages = msgs;
        in.add_generation_prompt = false;
        in.use_jinja = false;
        const auto prompt = common_chat_templates_apply(g_chat_templates.get(), in).prompt;
        // Template text may contain special tokens; the people's own words must not be parsed as such.
        bool first = true;
        for (const auto &part : prompt.parts) {
            auto t = common_tokenize(g_context, part.text, /*add_special*/ first, /*parse_special*/ !part.is_input);
            tokens.insert(tokens.end(), t.begin(), t.end());
            first = false;
        }
    } else {
        std::string text;
        for (auto &m : msgs) text += (m.role == ROLE_USER ? "User: " : "Assistant: ") + m.content + "\n";
        tokens = common_tokenize(g_context, text, false, false);
    }
    // Keep the newest part if the saved chat is longer than the model's memory.
    const int max_keep = (g_ctx_effective * 3) / 4;
    if ((int) tokens.size() > max_keep) {
        LOGw("History too long (%d tokens): keeping only a fresh start", (int) tokens.size());
        return 1;
    }
    if (decode_tokens_in_batches(g_context, g_batch, tokens, 0)) return 2;
    chat_msgs = msgs;
    current_position = (int) tokens.size();
    return 0;
}

// ── JNI: process user prompt ──

static void begin_stats() {
    t_prompt_start = clk::now();
    stat_prompt_tokens = 0; stat_prompt_ms = 0; stat_gen_tokens = 0;
    stat_have_first_token = false;
}

static void end_prompt_stats(int64_t n_prompt) {
    stat_prompt_tokens = n_prompt;
    t_gen_start = clk::now();
    t_last_token = t_gen_start;
    stat_prompt_ms = ms_between(t_prompt_start, t_gen_start);
}

extern "C"
JNIEXPORT jint JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeSendUserPrompt(JNIEnv *env, jobject, jstring jprompt, jint nPredict) {
    close_turn();
    reset_short_term_states();
    begin_stats();

    const auto *user_prompt = env->GetStringUTFChars(jprompt, nullptr);
    std::string formatted(user_prompt);
    env->ReleaseStringUTFChars(jprompt, user_prompt);

    const bool has_tmpl = has_template();
    if (has_tmpl) {
        formatted = chat_add_and_format(ROLE_USER, formatted) + answer_prefill();
    }

    auto user_tokens = common_tokenize(g_context, formatted, has_tmpl, has_tmpl);

    const int max_batch = g_ctx_effective - OVERFLOW_HEADROOM;
    if ((int) user_tokens.size() > max_batch) {
        const int skipped = (int) user_tokens.size() - max_batch;
        user_tokens.resize(max_batch);
        LOGw("User prompt too long, skipped %d tokens", skipped);
    }

    if (decode_tokens_in_batches(g_context, g_batch, user_tokens, current_position, true)) {
        LOGe("llama_decode() failed for user prompt");
        return 2;
    }

    current_position += (int) user_tokens.size();
    // The answer may be up to nPredict tokens long. (This used to add the prompt length a second time,
    // so long conversations allowed answers far longer than asked for.)
    stop_generation_position = current_position + nPredict;
    turn_open = true;
    end_prompt_stats((int64_t) user_tokens.size());
    return 0;
}

// ── Vision (llama.cpp multimodal projector) ──

extern "C"
JNIEXPORT jint JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeLoadProjector(JNIEnv *env, jobject, jstring jpath) {
    if (!g_model) return 1;
    if (g_mtmd) { mtmd_free(g_mtmd); g_mtmd = nullptr; }
    const char *p = env->GetStringUTFChars(jpath, nullptr);
    mtmd_context_params mp = mtmd_context_params_default();
    mp.use_gpu = false;
    mp.n_threads = g_threads;
    mp.print_timings = false;
    mp.warmup = false;
    g_mtmd = mtmd_init_from_file(p, g_model, mp);
    env->ReleaseStringUTFChars(jpath, p);
    if (!g_mtmd) { LOGe("Failed to load vision projector"); return 2; }
    if (!mtmd_support_vision(g_mtmd)) { mtmd_free(g_mtmd); g_mtmd = nullptr; LOGe("Projector has no vision support"); return 3; }
    LOGi("Vision projector loaded");
    return 0;
}

extern "C"
JNIEXPORT jboolean JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeHasVision(JNIEnv *, jobject) {
    return g_mtmd != nullptr ? JNI_TRUE : JNI_FALSE;
}

/** A question about a picture (JPEG/PNG bytes). Same flow as nativeSendUserPrompt, through libmtmd. */
extern "C"
JNIEXPORT jint JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeSendUserPromptWithImage(JNIEnv *env, jobject, jstring jprompt, jbyteArray jimage, jint nPredict) {
    if (!g_mtmd) return 10;
    close_turn();
    reset_short_term_states();
    begin_stats();

    const char *up = env->GetStringUTFChars(jprompt, nullptr);
    std::string question(up);
    env->ReleaseStringUTFChars(jprompt, up);

    const jsize n = env->GetArrayLength(jimage);
    std::vector<unsigned char> buf((size_t) n);
    env->GetByteArrayRegion(jimage, 0, n, reinterpret_cast<jbyte *>(buf.data()));

    auto wrap = mtmd_helper_bitmap_init_from_buf(g_mtmd, buf.data(), buf.size(), false, mtmd_helper_init_opt_default());
    if (!wrap.bitmap) { LOGe("Could not decode the image"); return 11; }

    // The marker tells libmtmd where the picture goes inside the chat-formatted text.
    const std::string content = std::string(mtmd_default_marker()) + "\n" + question;
    std::string formatted = has_template() ? chat_add_and_format(ROLE_USER, content) + answer_prefill() : content;

    mtmd_input_text txt = { formatted.c_str(), formatted.size(), /*add_special*/ current_position == 0, /*parse_special*/ true };
    mtmd_input_chunks *chunks = mtmd_input_chunks_init();
    const mtmd_bitmap *bitmaps[] = { wrap.bitmap };
    int32_t rc = mtmd_tokenize(g_mtmd, chunks, &txt, bitmaps, 1);
    mtmd_bitmap_free(wrap.bitmap);
    if (rc != 0) { mtmd_input_chunks_free(chunks); LOGe("mtmd_tokenize failed: %d", rc); return 12; }

    const size_t n_tokens = mtmd_helper_get_n_tokens(chunks);
    if (current_position + (llama_pos) n_tokens >= g_ctx_effective - OVERFLOW_HEADROOM - nPredict) {
        // Pictures cannot be shifted out of memory half-way; start from a clean slate instead.
        LOGw("Image prompt does not fit after the history; clearing the conversation first");
        reset_long_term_states(true);
        formatted = has_template() ? chat_add_and_format(ROLE_USER, content) + answer_prefill() : content;
        mtmd_input_chunks_free(chunks);
        chunks = mtmd_input_chunks_init();
        auto wrap2 = mtmd_helper_bitmap_init_from_buf(g_mtmd, buf.data(), buf.size(), false, mtmd_helper_init_opt_default());
        if (!wrap2.bitmap) { mtmd_input_chunks_free(chunks); return 11; }
        txt = { formatted.c_str(), formatted.size(), true, true };
        const mtmd_bitmap *b2[] = { wrap2.bitmap };
        rc = mtmd_tokenize(g_mtmd, chunks, &txt, b2, 1);
        mtmd_bitmap_free(wrap2.bitmap);
        if (rc != 0) { mtmd_input_chunks_free(chunks); return 12; }
    }

    llama_pos new_pos = current_position;
    rc = mtmd_helper_eval_chunks(g_mtmd, g_context, chunks, current_position, 0, g_opt.batch, true, &new_pos);
    const int64_t n_prompt = (int64_t) mtmd_helper_get_n_tokens(chunks);
    mtmd_input_chunks_free(chunks);
    if (rc != 0) { LOGe("mtmd_helper_eval_chunks failed: %d", rc); return 13; }

    current_position = new_pos;
    stop_generation_position = current_position + nPredict;
    turn_open = true;
    end_prompt_stats(n_prompt);
    return 0;
}

// ── UTF-8 validation ──

static bool is_valid_utf8(const char *string) {
    if (!string) { return true; }
    const auto *bytes = (const unsigned char *) string;
    int num;
    while (*bytes != 0x00) {
        if ((*bytes & 0x80) == 0x00) {
            num = 1;
        } else if ((*bytes & 0xE0) == 0xC0) {
            num = 2;
        } else if ((*bytes & 0xF0) == 0xE0) {
            num = 3;
        } else if ((*bytes & 0xF8) == 0xF0) {
            num = 4;
        } else {
            return false;
        }
        bytes += 1;
        for (int i = 1; i < num; ++i) {
            if ((*bytes & 0xC0) != 0x80) { return false; }
            bytes += 1;
        }
    }
    return true;
}

// ── JNI: generate next token ──

extern "C"
JNIEXPORT jstring JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeGenerateNextToken(JNIEnv *env, jobject) {
    // Context shifting if full
    if (current_position >= g_ctx_effective - OVERFLOW_HEADROOM) {
        LOGw("Context full, shifting...");
        shift_context();
    }

    // Stop at the answer-length limit
    if (current_position >= stop_generation_position) {
        LOGd("Stop: hit position %d", stop_generation_position);
        close_turn();
        return nullptr;
    }

    // Sample
    llama_token new_token_id;
    if (g_greedy) {
        const float *lg = llama_get_logits_ith(g_context, -1);
        const int nv = llama_vocab_n_tokens(llama_model_get_vocab(g_model));
        int best = 0; float bv = lg[0];
        for (int i = 1; i < nv; i++) if (lg[i] > bv) { bv = lg[i]; best = i; }
        new_token_id = best;
    } else {
        new_token_id = common_sampler_sample(g_sampler, g_context, -1);
        common_sampler_accept(g_sampler, new_token_id, true);
    }

    // Decode
    nexus_batch_clear(g_batch);
    nexus_batch_add(g_batch, new_token_id, current_position, {0}, true);
    if (llama_decode(g_context, g_batch) != 0) {
        LOGe("llama_decode() failed for generated token");
        return nullptr;
    }
    current_position++;

    // EOG check (the end-of-turn token is never shown as text)
    if (llama_vocab_is_eog(llama_model_get_vocab(g_model), new_token_id)) {
        LOGd("EOG token reached");
        close_turn();
        return nullptr;
    }

    stat_gen_tokens++;
    t_last_token = clk::now();

    // Convert to text; hold back bytes until they form complete UTF-8 characters
    auto new_token_chars = common_token_to_piece(g_context, new_token_id);
    cached_token_chars += new_token_chars;

    jstring result = nullptr;
    if (is_valid_utf8(cached_token_chars.c_str())) {
        result = env->NewStringUTF(cached_token_chars.c_str());
        assistant_ss << cached_token_chars;
        cached_token_chars.clear();
    } else {
        result = env->NewStringUTF("");
    }
    return result;
}

/**
 * Numbers for the last answer: [prompt tokens, prompt ms, generated tokens, generation ms, context used].
 * Generation time runs from the end of reading the prompt to the last token, so tokens/s is decode speed.
 */
extern "C"
JNIEXPORT jlongArray JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeGetStats(JNIEnv *env, jobject) {
    jlong vals[5] = {
        (jlong) stat_prompt_tokens,
        (jlong) stat_prompt_ms,
        (jlong) stat_gen_tokens,
        (jlong) ms_between(t_gen_start, t_last_token),
        (jlong) current_position,
    };
    jlongArray arr = env->NewLongArray(5);
    env->SetLongArrayRegion(arr, 0, 5, vals);
    return arr;
}

// ── JNI: unload model ──

extern "C"
JNIEXPORT void JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeUnload(JNIEnv *, jobject) {
    reset_long_term_states();
    reset_short_term_states();

    if (g_mtmd) { mtmd_free(g_mtmd); g_mtmd = nullptr; }
    common_sampler_free(g_sampler);
    g_chat_templates.reset();
    llama_batch_free(g_batch);
    llama_free(g_context);
    llama_model_free(g_model);

    g_sampler = nullptr;
    g_context = nullptr;
    g_model = nullptr;
}

// ── JNI: shutdown backend ──

extern "C"
JNIEXPORT void JNICALL
Java_com_nexus_v7_engine_LlamaEngine_nativeShutdown(JNIEnv *, jobject) {
    llama_backend_free();
}
