package io.agat.edge

import java.io.Closeable

// Completion owns the handle for the entire inference. Cancellation must be
// allowed during inference, but destruction must wait for both operations.
internal class NativeEngineHandle(private var value: Long) {
    private val control = Any()

    init { check(value != 0L) { "llama.cpp model не загружен" } }

    @Synchronized
    fun complete(infer: (Long) -> String): String {
        check(value != 0L) { "Inference engine уже закрыт" }
        return infer(value)
    }

    fun cancel(abort: (Long) -> Unit) = synchronized(control) {
        if (value != 0L) abort(value)
    }

    @Synchronized
    fun close(destroy: (Long) -> Unit) {
        val owned = synchronized(control) {
            val active = value
            value = 0L
            active
        }
        if (owned != 0L) destroy(owned)
    }
}

class NativeLlama(
    modelPath: String,
    backend: InferenceBackend,
    contextTokens: Int = 4_096,
) : Closeable {
    private val handle = NativeEngineHandle(nativeCreate(modelPath, backend.ordinal, contextTokens))

    fun complete(prompt: String, maxTokens: Int = 256): String {
        require(prompt.toByteArray(Charsets.UTF_8).size <= 64 * 1024) { "Prompt слишком большой для edge worker" }
        require(maxTokens in 1..512) { "maxTokens должен быть 1..512" }
        return handle.complete { nativeComplete(it, prompt, maxTokens) }
    }

    fun cancel() = handle.cancel(::nativeCancel)

    override fun close() = handle.close(::nativeDestroy)

    private external fun nativeCreate(modelPath: String, backend: Int, contextTokens: Int): Long
    private external fun nativeComplete(handle: Long, prompt: String, maxTokens: Int): String
    private external fun nativeCancel(handle: Long)
    private external fun nativeDestroy(handle: Long)

    companion object {
        init { System.loadLibrary("agat_llama") }

        private external fun nativeHasVulkan(): Boolean
        private external fun nativeNnapiFeatureLevel(): Long

        fun hasVulkan(): Boolean = runCatching { nativeHasVulkan() }.getOrDefault(false)

        fun nnapiCapabilityLabel(): String {
            val level = runCatching { nativeNnapiFeatureLevel() }.getOrDefault(0)
            return when {
                level <= 0 -> "unavailable"
                android.os.Build.VERSION.SDK_INT >= 35 -> "deprecated-feature-$level"
                else -> "legacy-feature-$level"
            }
        }
    }
}
