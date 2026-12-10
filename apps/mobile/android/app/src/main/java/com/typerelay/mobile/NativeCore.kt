package com.typerelay.mobile

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit

object NativeCore {
    init { System.loadLibrary("typerelay_mobile") }
    @JvmStatic external fun call(directory: String, shared: String, request: String): String
    private val publishesKeyboard = setOf("state", "save", "delete", "trash_action", "sync", "suspend", "reset")
    fun shared(context: Context) = File(context.noBackupFilesDir, "keyboard")
    private val writer = Any()
    internal val keyboardCacheLock = Any()
    private val snapshotReads = setOf("keyboard", "keyboard_matches", "keyboard_render")
    private val usageQueue = ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS, ArrayBlockingQueue(64), ThreadPoolExecutor.DiscardPolicy())
    fun recordUsage(context: Context, request: JSONObject) {
        val app = context.applicationContext
        usageQueue.execute { runCatching { execute(app, request, keyboard = true) } }
    }
    fun execute(context: Context, request: JSONObject, keyboard: Boolean = false): JSONObject {
        if (keyboard && request.optString("action") in snapshotReads) return invoke(context, request, keyboard)
        return synchronized(writer) { invoke(context, request, keyboard) }
    }
    private fun invoke(context: Context, request: JSONObject, keyboard: Boolean = false): JSONObject {
        val directory = if (keyboard) shared(context) else File(context.noBackupFilesDir, "typerelay")
        val action = request.optString("action")
        val response = try { JSONObject(call(directory.path, shared(context).path, request.toString())) }
        finally { if (!keyboard && action in publishesKeyboard) synchronized(keyboardCacheLock) { pruneKeyboardCache(context, action == "reset") } }
        if (response.has("error")) throw CoreException(response.getString("error"), response.optInt("status", 0))
        return response
    }
    private fun pruneKeyboardCache(context: Context, reset: Boolean) {
        val files = File(context.cacheDir, "keyboard").listFiles().orEmpty()
        if (files.isEmpty()) return
        // Sync can publish a changed snapshot even when a later operation reports an error.
        val retained = if (reset || File(shared(context), "keyboard.signed-out").exists()) emptySet() else runCatching {
            val libraries = JSONObject(File(shared(context), "keyboard.json").readText()).getJSONArray("libraries")
            buildSet {
                for (i in 0 until libraries.length()) {
                    val records = libraries.getJSONObject(i).getJSONArray("records")
                    for (j in 0 until records.length()) {
                        val assets = records.getJSONObject(j).optJSONObject("content")?.optJSONArray("assets") ?: continue
                        for (k in 0 until assets.length()) add(assets.getString(k))
                    }
                }
            }
        }.getOrDefault(emptySet())
        if (!KeyboardImageCache.retain(files, retained)) android.util.Log.w("TypeRelay", "Could not remove unused keyboard images")
    }
    class CoreException(message: String, val status: Int): Exception(message)
}

internal object KeyboardImageCache {
    fun retain(files: Array<out File>, referenced: Set<String>): Boolean {
        var removed = true
        for (file in files) if (file.nameWithoutExtension !in referenced && !file.delete() && file.exists()) removed = false
        return removed
    }
}
