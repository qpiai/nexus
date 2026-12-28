package com.nexus.v7.engine

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.flow
import kotlinx.coroutines.flow.flowOn
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withContext
import java.io.File

class LlamaEngine private constructor(
    private val nativeLibDir: String,
    private val libName: String = "nexus_llama"
) {
    companion object {
        private const val TAG = "LlamaEngine"
        private const val DEFAULT_PREDICT_LENGTH = 512

        @Volatile
        private var instance: LlamaEngine? = null

        fun getInstance(context: Context): LlamaEngine =
            instance ?: synchronized(this) {
                instance ?: run {
                    val libDir = context.applicationInfo.nativeLibraryDir
                    require(libDir.isNotBlank()) { "Invalid native library path" }
                    val fast = CpuVariant.resolve(context) == "fast"
                    LlamaEngine(libDir, if (fast) "nexus_llama_i8mm" else "nexus_llama").also { instance = it }
                }
            }

        /** Model currently in memory, without starting the engine. */
        fun loadedPath(): String? = instance?.loadedModelPath

        fun resetIfError() {
            synchronized(this) {
                val current = instance
                if (current != null && current._state.value is State.Error) {
                    Log.w(TAG, "Resetting LlamaEngine singleton after error state")
                    instance = null
                }
            }
        }
    }

    private external fun nativeInit(nativeLibDir: String)
    private external fun nativeLoadModel(modelPath: String): Int
    private external fun nativePrepare(): Int
    private external fun nativeSetSystemPrompt(prompt: String): Int
    private external fun nativeSendUserPrompt(prompt: String, predictLen: Int): Int
    private external fun nativeGenerateNextToken(): String?
    private external fun nativeUnload()
    private external fun nativeShutdown()
    private external fun nativeSetTemperature(temp: Float)
    private external fun nativeResetConversation()
    private external fun nativeLoadHistory(roles: Array<String>, contents: Array<String>): Int
    private external fun nativeLoadProjector(path: String): Int
    private external fun nativeHasVision(): Boolean
    private external fun nativeSendUserPromptWithImage(prompt: String, image: ByteArray, predictLen: Int): Int
    private external fun nativeGetStats(): LongArray
    private external fun nativeSetThinking(on: Boolean)
    private external fun nativeSetOptions(threads: Int, ctx: Int, batch: Int, ubatch: Int, flash: Int, kvType: Int, mmap: Boolean, threadsBatch: Int)
    private external fun nativeGetInfo(): String
    /** Which CPU kernels this engine loaded: "base" or "fast" (see CpuVariant). */
    val cpuVariant: String get() = if (libName.endsWith("i8mm")) "fast" else "base"

    /** Exact numbers for the last answer, measured inside llama.cpp's loop. */
    data class GenStats(val promptTokens: Long, val promptMs: Long, val genTokens: Long, val genMs: Long, val contextUsed: Long) {
        /** Writing speed: answer tokens per second (reading the question is not counted). */
        val tokensPerSec: Double get() = if (genMs > 0) genTokens * 1000.0 / genMs else 0.0
        val promptTokensPerSec: Double get() = if (promptMs > 0) promptTokens * 1000.0 / promptMs else 0.0
    }

    sealed class State {
        object Uninitialized : State()
        object Initializing : State()
        object Initialized : State()
        object LoadingModel : State()
        object ModelReady : State()
        object Generating : State()
        data class Error(val exception: Throwable) : State()
    }

    private val _state = MutableStateFlow<State>(State.Uninitialized)
    val state: StateFlow<State> = _state.asStateFlow()

    @Volatile
    private var cancelGeneration = false

    /** Path of the model currently in memory (null when none). */
    @Volatile
    var loadedModelPath: String? = null
        private set

    @OptIn(ExperimentalCoroutinesApi::class)
    private val llamaDispatcher = Dispatchers.IO.limitedParallelism(1)
    private val llamaScope = CoroutineScope(llamaDispatcher + SupervisorJob())

    interface StateListener {
        fun onStateChanged(state: State)
    }

    private var stateListener: StateListener? = null

    fun setStateListener(listener: StateListener?) {
        stateListener = listener
    }

    init {
        llamaScope.launch {
            try {
                check(_state.value is State.Uninitialized) { "Already initialized" }
                _state.value = State.Initializing
                notifyListener()
                Log.i(TAG, "Loading native library...")
                System.loadLibrary(libName)
                nativeInit(nativeLibDir)
                _state.value = State.Initialized
                notifyListener()
                Log.i(TAG, "Native library loaded and backend initialized.")
            } catch (e: Throwable) {
                Log.e(TAG, "Failed to initialize", e)
                _state.value = State.Error(e)
                notifyListener()
            }
        }
    }

    suspend fun loadModel(pathToModel: String) = withContext(llamaDispatcher) {
        check(_state.value is State.Initialized) {
            "Cannot load model in state: ${_state.value}"
        }
        try {
            val file = File(pathToModel)
            require(file.exists() && file.isFile && file.canRead()) {
                "Cannot read model file: $pathToModel"
            }
            Log.i(TAG, "Loading model: $pathToModel")
            _state.value = State.LoadingModel
            notifyListener()
            val loadResult = nativeLoadModel(pathToModel)
            if (loadResult != 0) throw RuntimeException("Model load failed (code $loadResult)")
            val prepResult = nativePrepare()
            if (prepResult != 0) throw RuntimeException("Prepare failed (code $prepResult)")
            Log.i(TAG, "Model loaded and ready.")
            loadedModelPath = pathToModel
            cancelGeneration = false
            _state.value = State.ModelReady
            notifyListener()
        } catch (e: Exception) {
            Log.e(TAG, "Error loading model", e)
            _state.value = State.Error(e)
            notifyListener()
            throw e
        }
    }

    suspend fun setSystemPrompt(prompt: String) = withContext(llamaDispatcher) {
        require(prompt.isNotBlank()) { "System prompt cannot be empty" }
        check(_state.value is State.ModelReady) {
            "Cannot set system prompt in state: ${_state.value}"
        }
        Log.i(TAG, "Processing system prompt...")
        val result = nativeSetSystemPrompt(prompt)
        if (result != 0) {
            val err = RuntimeException("System prompt processing failed (code $result)")
            _state.value = State.Error(err)
            notifyListener()
            throw err
        }
        Log.i(TAG, "System prompt processed.")
    }

    /** Load the vision add-on (mmproj) for the current model. Returns true when pictures can be used. */
    suspend fun loadProjector(path: String): Boolean = withContext(llamaDispatcher) {
        if (_state.value !is State.ModelReady) return@withContext false
        val f = File(path)
        if (!f.exists()) return@withContext false
        val rc = nativeLoadProjector(path)
        if (rc != 0) Log.w(TAG, "Vision add-on failed to load (code $rc)")
        rc == 0
    }

    val hasVision: Boolean get() = try { _state.value is State.ModelReady && nativeHasVision() } catch (_: Throwable) { false }

    /** Forget the conversation (keeps the model loaded). */
    suspend fun resetConversation() = withContext(llamaDispatcher) {
        if (_state.value is State.ModelReady) nativeResetConversation()
    }

    /** Put a saved conversation back into the model's memory so it remembers earlier turns. */
    suspend fun loadHistory(turns: List<Pair<String, String>>): Boolean = withContext(llamaDispatcher) {
        if (_state.value !is State.ModelReady) return@withContext false
        val clean = turns.filter { it.second.isNotBlank() && (it.first == "user" || it.first == "assistant") }
        if (clean.isEmpty()) { nativeResetConversation(); return@withContext true }
        nativeLoadHistory(clean.map { it.first }.toTypedArray(), clean.map { it.second }.toTypedArray()) == 0
    }

    /** 0 = deterministic (used by evals); the app default is 0.3. */
    suspend fun setTemperature(temp: Float) = withContext(llamaDispatcher) {
        if (_state.value is State.ModelReady) nativeSetTemperature(temp)
    }

    fun lastStats(): GenStats = try {
        val a = nativeGetStats(); GenStats(a[0], a[1], a[2], a[3], a[4])
    } catch (t: Throwable) { Log.w(TAG, "stats unavailable: ${t.message}"); GenStats(0, 0, 0, 0, 0) }

    /** Engine settings (applied the next time a model is loaded). Defaults are what the app always used. */
    data class Options(val threads: Int = 0, val ctx: Int = 8192, val batch: Int = 512, val ubatch: Int = 512,
                       /** -1 automatic, 0 off, 1 on */ val flash: Int = -1,
                       /** "f16", "q8_0" or "q4_0" */ val kv: String = "f16", val mmap: Boolean = true,
                       /** threads for prompt processing; 0 = same as threads */ val threadsBatch: Int = 0) {
        fun kvType() = when (kv) { "q8_0" -> 8; "q4_0" -> 2; else -> 1 }
    }
    @Volatile var appliedOptions: Options = Options()
        private set
    fun setOptions(o: Options) { try { nativeSetOptions(o.threads, o.ctx, o.batch, o.ubatch, o.flash, o.kvType(), o.mmap, o.threadsBatch); appliedOptions = o } catch (t: Throwable) { Log.w(TAG, "options unavailable: ${t.message}") } }
    fun info(): String = try { nativeGetInfo() + " cpu=" + cpuVariant } catch (_: Throwable) { "" }

    /** Unload and load again (needed for new options to take effect). */
    suspend fun reload(path: String) {
        if (_state.value is State.ModelReady || _state.value is State.Error) unload()
        loadModel(path)
    }

    /** Let reasoning models think before answering (off by default: they answer directly, like the server). */
    fun setThinking(on: Boolean) { try { nativeSetThinking(on) } catch (_: Throwable) {} }

    fun chat(
        userMessage: String,
        maxTokens: Int = DEFAULT_PREDICT_LENGTH,
        image: ByteArray? = null
    ): Flow<String> = flow {
        require(userMessage.isNotEmpty()) { "User message cannot be empty" }
        check(_state.value is State.ModelReady) {
            "Cannot chat in state: ${_state.value}"
        }
        try {
            cancelGeneration = false
            _state.value = State.Generating
            notifyListener()
            val promptResult = if (image != null && nativeHasVision()) nativeSendUserPromptWithImage(userMessage, image, maxTokens)
                               else nativeSendUserPrompt(userMessage, maxTokens)
            if (promptResult != 0) {
                Log.e(TAG, "Failed to process user prompt: $promptResult")
                _state.value = State.ModelReady
                notifyListener()
                return@flow
            }
            while (!cancelGeneration) {
                val token = nativeGenerateNextToken()
                if (token == null) break
                if (token.isNotEmpty()) emit(token)
            }
            if (cancelGeneration) Log.i(TAG, "Generation cancelled.")
            else Log.i(TAG, "Generation complete.")
            _state.value = State.ModelReady
            notifyListener()
        } catch (e: CancellationException) {
            Log.i(TAG, "Generation flow cancelled.")
            _state.value = State.ModelReady
            notifyListener()
            throw e
        } catch (e: Exception) {
            Log.e(TAG, "Error during generation", e)
            _state.value = State.Error(e)
            notifyListener()
            throw e
        }
    }.flowOn(llamaDispatcher)

    fun cancelChat() { cancelGeneration = true }

    /** Wait until the native library is ready (or a model is loaded). */
    suspend fun awaitReady(timeoutMs: Long = 30_000): Boolean {
        val t0 = System.currentTimeMillis()
        while (System.currentTimeMillis() - t0 < timeoutMs) {
            val st = _state.value
            if (st is State.Initialized || st is State.ModelReady) return true
            if (st is State.Error) return false
            kotlinx.coroutines.delay(100)
        }
        return false
    }

    /** Make sure exactly this model is in memory (unloading another one first). */
    suspend fun ensureLoaded(path: String) {
        if (loadedModelPath == path && _state.value is State.ModelReady) return
        if (_state.value is State.ModelReady || _state.value is State.Error) unload()
        loadModel(path)
    }

    fun unload() {
        cancelGeneration = true
        runBlocking(llamaDispatcher) {
            when (_state.value) {
                is State.ModelReady -> {
                    Log.i(TAG, "Unloading model...")
                    nativeUnload()
                    loadedModelPath = null
                    _state.value = State.Initialized
                    notifyListener()
                    Log.i(TAG, "Model unloaded.")
                }
                is State.Error -> {
                    _state.value = State.Initialized
                    notifyListener()
                }
                else -> {}
            }
        }
    }

    fun destroy() {
        cancelGeneration = true
        runBlocking(llamaDispatcher) {
            when (_state.value) {
                is State.Uninitialized -> {}
                is State.Initialized -> nativeShutdown()
                else -> {
                    try { nativeUnload() } catch (_: Exception) {}
                    nativeShutdown()
                }
            }
        }
        llamaScope.cancel()
    }

    private fun notifyListener() {
        stateListener?.onStateChanged(_state.value)
    }
}
