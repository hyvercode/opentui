package com.hyvercode.opentui

import com.google.gson.Gson
import com.google.gson.JsonArray
import com.google.gson.JsonObject
import com.google.gson.JsonParser
import com.intellij.openapi.application.ApplicationManager
import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.project.Project
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import javax.swing.JFileChooser

/**
 * Project service: owns sessions and the `open` subprocesses (one per prompt).
 * Mirrors the VS Code host (chatView.ts + openProcess.ts) — same protocol, see shared/protocol.md.
 *
 * Sessions are persisted per project and every read/write of the session list is guarded by
 * [lock] because the CLI worker threads mutate messages while the JCEF/EDT threads serialize them.
 */
@Service(Service.Level.PROJECT)
@State(name = "OpenTUISessions", storages = [Storage("opentui-sessions.xml")])
class OpenService(private val project: Project) : PersistentStateComponent<OpenService.State> {

    /** Only primitive fields: IntelliJ serializes this as XML, sessions live in [sessionsJson]. */
    class State {
        var sessionsJson: String? = null
        var activeId: String? = null
    }

    /** The panel registers here to receive host → UI events as JSON strings. */
    @Volatile var uiSink: ((String) -> Unit)? = null

    data class Msg(val id: String, var role: String, var text: String = "",
                   val tools: JsonArray = JsonArray(), val diffs: JsonArray = JsonArray(), var error: String? = null)
    data class Session(val id: String, var title: String, var agent: String, var model: String,
                       var preset: String = "", val messages: MutableList<Msg> = mutableListOf())

    private val gson = Gson()
    private val lock = Any()
    private var state = State()
    private val sessions = mutableListOf<Session>()
    private var activeId: String? = null
    private val processes = ConcurrentHashMap<String, Process>()
    private val demoTimers = ConcurrentHashMap<String, Thread>()
    /** Incremented per send; stale worker threads that lose the race are discarded. */
    private val generations = ConcurrentHashMap<String, Int>()

    companion object {
        /** Empty id = let the CLI pick its configured default. */
        val MODELS = listOf("", "muse-spark-1.3", "muse-spark-1.2", "muse-spark-1.3-contributor",
            "muse-spark-1.3-internal", "muse-spark-1.2-internal",
            "open-spark-1.3", "open-spark-1.2", "open-spark-1.3-internal",
            "open-spark-1.3-contributor", "open-spark-1.2-internal")
        /** Valid `open exec --preset` values; empty = default agent configuration. */
        val PRESETS = listOf("", "native-basic", "miniswe", "empty", "ac_orch", "openai-apply-patch")
        fun getInstance(project: Project): OpenService = project.getService(OpenService::class.java)
    }

    private class ParseState {
        var sawText = false
        val tools = mutableMapOf<String, String>()
        val outputs = mutableMapOf<String, String>()
    }

    // ── Persistence ──────────────────────────────────────────────

    override fun getState(): State = synchronized(lock) {
        state.sessionsJson = serializeSessions()
        state.activeId = activeId
        state
    }

    override fun loadState(s: State) {
        synchronized(lock) {
            state = s
            activeId = s.activeId
            deserializeSessions(s.sessionsJson)
            if (activeId == null || sessions.none { it.id == activeId }) {
                activeId = sessions.firstOrNull()?.id
            }
        }
    }

    private fun serializeSessions(): String {
        val arr = JsonArray()
        sessions.forEach { s ->
            arr.add(JsonObject().apply {
                addProperty("id", s.id); addProperty("title", s.title); addProperty("agent", s.agent); addProperty("model", s.model); addProperty("preset", s.preset)
                add("messages", JsonArray().apply { s.messages.forEach { m ->
                    add(JsonObject().apply {
                        addProperty("id", m.id); addProperty("role", m.role); addProperty("text", m.text)
                        add("tools", m.tools); add("diffs", m.diffs)
                        m.error?.let { addProperty("error", it) }
                    })
                } })
            })
        }
        return gson.toJson(arr)
    }

    private fun deserializeSessions(json: String?) {
        sessions.clear()
        if (json.isNullOrBlank()) return
        val arr = runCatching { JsonParser.parseString(json).asJsonArray }.getOrNull() ?: return
        arr.forEach { el ->
            val o = el.asJsonObject
            val session = Session(
                o.get("id")?.asString ?: uid("s"),
                o.get("title")?.asString ?: "New session",
                o.get("agent")?.asString ?: settings().agent,
                o.get("model")?.asString ?: settings().defaultModel,
                o.get("preset")?.asString ?: ""
            )
            o.getAsJsonArray("messages")?.forEach { mel ->
                val mo = mel.asJsonObject
                val m = Msg(
                    mo.get("id")?.asString ?: uid("m"),
                    mo.get("role")?.asString ?: "assistant",
                    mo.get("text")?.asString.orEmpty()
                )
                mo.getAsJsonArray("tools")?.forEach { m.tools.add(it) }
                mo.getAsJsonArray("diffs")?.forEach { m.diffs.add(it) }
                mo.get("error")?.takeUnless { it.isJsonNull }?.asString?.let { m.error = it }
                session.messages.add(m)
            }
            sessions.add(session)
        }
    }

    // ── UI → host ────────────────────────────────────────────────

    /** Entry point for every UI → host message (JSON string from the JCEF bridge). */
    fun handleUiMessage(raw: String) {
        val msg = runCatching { JsonParser.parseString(raw).asJsonObject }.getOrNull() ?: return
        when (msg.get("type")?.asString) {
            "ready" -> {
                val available = cliAvailable()
                val init = synchronized(lock) {
                    obj("init") {
                        add("sessions", JsonArray().apply { sessions.forEach { add(sessionJson(it)) } })
                        activeId?.let { addProperty("activeSessionId", it) }
                        add("models", JsonArray().apply { MODELS.forEach { add(it) } })
                        add("presets", JsonArray().apply { PRESETS.forEach { add(it) } })
                        addProperty("defaultModel", settings().defaultModel)
                        addProperty("cliAvailable", available)
                    }
                }
                push(init)
            }
            "newSession" -> newSession()
            "switchSession" -> synchronized(lock) { activeId = msg.get("sessionId")?.asString }
            "renameSession" -> synchronized(lock) {
                sessions.find { it.id == msg.get("sessionId")?.asString }
                    ?.title = msg.get("title")?.asString?.ifBlank { "Untitled" } ?: "Untitled"
            }
            "deleteSession" -> {
                val id = msg.get("sessionId")?.asString ?: return
                stop(id)
                synchronized(lock) {
                    sessions.removeAll { it.id == id }
                    if (activeId == id) activeId = sessions.firstOrNull()?.id
                }
            }
            "pickFile" -> pickFile()
            "stop" -> msg.get("sessionId")?.asString?.let { stop(it) }
            "send" -> handleSend(msg)
        }
    }

    fun newSession() {
        val json = synchronized(lock) {
            val s = Session(uid("s"), "New session", settings().agent, settings().defaultModel)
            sessions.add(0, s); activeId = s.id
            sessionJson(s)
        }
        push(obj("sessionCreated") { add("session", json) })
    }

    fun stopAll() { processes.keys.toList().forEach { stop(it) } }

    fun stop(sessionId: String) {
        demoTimers.remove(sessionId)?.interrupt()
        processes.remove(sessionId)?.let { p ->
            p.destroy()
            Thread { Thread.sleep(2000); if (p.isAlive) p.destroyForcibly() }
                .apply { isDaemon = true }.start()
        }
    }

    private fun pickFile() {
        ApplicationManager.getApplication().invokeLater {
            val chooser = JFileChooser(project.basePath).apply {
                isMultiSelectionEnabled = true; fileSelectionMode = JFileChooser.FILES_ONLY
            }
            if (chooser.showOpenDialog(null) == JFileChooser.APPROVE_OPTION) {
                val base = project.basePath?.let { File(it) }
                val files = chooser.selectedFiles.map { f ->
                    base?.let { runCatching { f.relativeTo(it).path }.getOrElse { f.name } } ?: f.name
                }
                push(obj("contextAdded") { add("files", JsonArray().apply { files.forEach { add(it) } }) })
            }
        }
    }

    private fun handleSend(msg: JsonObject) {
        val sessionId = msg.get("sessionId")?.asString ?: uid("s")
        val text = msg.get("text")?.asString.orEmpty()
        val model = msg.get("model")?.asString ?: settings().defaultModel
        val preset = msg.get("preset")?.asString.orEmpty()
        val context = msg.getAsJsonArray("context")?.map { it.asString } ?: emptyList()

        stop(sessionId) // cancel any previous run, like the VS Code host
        val generation = generations.merge(sessionId, 1, Int::plus) ?: 1

        val (session, assistant) = synchronized(lock) {
            val session = sessions.find { it.id == sessionId }
                ?: Session(sessionId, text.take(42).ifBlank { "New session" }, settings().agent, model)
                    .also { sessions.add(0, it); activeId = it.id }
            if (session.messages.isEmpty()) session.title = text.take(42).ifBlank { session.title }
            session.model = model
            session.messages.add(Msg(uid("m"), "user", text))
            val assistant = Msg(uid("m"), "assistant").also { session.messages.add(it) }
            session to assistant
        }

        push(obj("streamStart") { addProperty("sessionId", session.id); addProperty("messageId", assistant.id) })
        runCli(session, assistant, text, model, preset, context, generation)
    }

    // ── CLI bridge ───────────────────────────────────────────────

    /**
     * Spawns `open exec --json [--model M] [--preset P] -- "<prompt>"`.
     * `exec` is the headless one-shot command; plain `open` would launch the TUI.
     */
    private fun runCli(session: Session, assistant: Msg, prompt: String, model: String, preset: String,
                       context: List<String>, generation: Int) {
        val fullPrompt = if (context.isEmpty()) prompt else "Context files: ${context.joinToString(", ")}\n\n$prompt"
        val args = buildList {
            add(settings().cliPath)
            add("exec"); add("--json")
            if (model.isNotEmpty()) { add("--model"); add(model) }
            if (preset.isNotEmpty()) { add("--preset"); add(preset) }
            add("--"); add(fullPrompt)
        }
        Thread {
            val proc = runCatching {
                ProcessBuilder(args).directory(project.basePath?.let { File(it) })
                    .redirectErrorStream(false).start()
            }.getOrNull()
            if (generations[session.id] != generation) { proc?.destroy(); return@Thread }
            if (proc == null) { runDemo(session, assistant, prompt, model, preset, generation); return@Thread }

            processes[session.id] = proc
            val stderr = StringBuilder()
            Thread { proc.errorStream.bufferedReader().forEachLine { stderr.appendLine(it) } }
                .apply { isDaemon = true }.start()

            var sawJson = false
            var sawError = false
            val parseState = ParseState()
            BufferedReader(InputStreamReader(proc.inputStream, Charsets.UTF_8)).useLines { lines ->
                lines.forEach { rawLine ->
                    val line = rawLine.trim()
                    if (line.isEmpty()) return@forEach
                    val json = if (line.startsWith("{")) {
                        runCatching { JsonParser.parseString(line).asJsonObject }.getOrNull()
                    } else null
                    if (json != null) {
                        sawJson = true
                        parseCliEvents(json, parseState).forEach { evt ->
                            if (evt["kind"] == "error") sawError = true
                            forward(session, assistant, evt)
                        }
                    } else if (!sawJson) {
                        forward(session, assistant, mapOf("kind" to "token", "text" to line + "\n"))
                    }
                }
            }
            val code = proc.waitFor()
            // stop() removes the process first; treat that as an intentional cancel, not an error.
            val stillCurrent = processes.remove(session.id, proc)
            // macOS ships an unrelated `/usr/bin/open`; it rejects `exec --json` and
            // used to surface a raw usage error instead of the demo fallback.
            if (stillCurrent && !sawJson && isSystemOpenerOutput(stderr.toString())) {
                runDemo(session, assistant, prompt, model, preset, generation)
                return@Thread
            }
            if (stillCurrent && code != 0 && !sawError) {
                val message = stderr.toString().trim().ifEmpty { "open exited with code $code" }
                synchronized(lock) { assistant.error = message }
                push(obj("error") {
                    addProperty("sessionId", session.id)
                    addProperty("messageId", assistant.id)
                    addProperty("message", message)
                })
            }
            push(obj("streamEnd") { addProperty("sessionId", session.id); addProperty("messageId", assistant.id) })
        }.apply { isDaemon = true; start() }
    }

    private fun forward(session: Session, assistant: Msg, evt: Map<String, Any>) {
        when (evt["kind"]) {
            "token" -> {
                val t = evt["text"] as String
                synchronized(lock) { assistant.text += t }
                push(obj("token") {
                    addProperty("sessionId", session.id); addProperty("messageId", assistant.id); addProperty("text", t)
                })
            }
            "tool" -> {
                val tool = evt["tool"] as JsonObject
                synchronized(lock) { assistant.tools.add(tool) }
                push(obj("toolCall") {
                    addProperty("sessionId", session.id); addProperty("messageId", assistant.id); add("tool", tool)
                })
            }
            "diff" -> {
                val diff = evt["diff"] as JsonObject
                synchronized(lock) { assistant.diffs.add(diff) }
                push(obj("diff") {
                    addProperty("sessionId", session.id); addProperty("messageId", assistant.id); add("diff", diff)
                })
            }
            "error" -> {
                val message = evt["text"] as String
                synchronized(lock) { assistant.error = message }
                push(obj("error") {
                    addProperty("sessionId", session.id); addProperty("messageId", assistant.id)
                    addProperty("message", message)
                })
            }
            "done" -> Unit // the process closing is the authoritative end of the stream
        }
    }

    /**
     * Parses one stdout line. Supports both the legacy `{type:...}` protocol and the
     * real `open exec --json` MSP records (`payload_type` / `payload`).
     */
    private fun parseCliEvents(o: JsonObject, st: ParseState): List<Map<String, Any>> {
        o.get("type")?.asString?.let { type ->
            return when (type) {
                "token" -> listOf(mapOf("kind" to "token", "text" to (o.string("text") ?: "")))
                "tool", "toolCall" -> listOf(mapOf("kind" to "tool", "tool" to (o.objOrNull("tool") ?: o)))
                "diff" -> listOf(mapOf("kind" to "diff", "diff" to (o.objOrNull("diff") ?: o)))
                "error" -> listOf(mapOf("kind" to "error", "text" to (o.string("message") ?: "CLI error")))
                "done" -> listOf(mapOf("kind" to "done"))
                else -> emptyList()
            }
        }

        val payloadType = o.string("payload_type") ?: return emptyList()
        val payload = o.objOrNull("payload") ?: JsonObject()
        val event = payload.objOrNull("event") ?: payload
        val out = mutableListOf<Map<String, Any>>()

        when (payloadType) {
            "run.output.delta" -> {
                val text = payload.string("text") ?: event.string("text")
                if (!text.isNullOrEmpty()) {
                    st.sawText = true
                    out += mapOf("kind" to "token", "text" to text)
                }
            }
            "run.terminal.completed" -> {
                // Some providers only return the final answer here, with no deltas.
                if (!st.sawText) {
                    val text = payload.string("text") ?: event.string("text")
                    if (!text.isNullOrEmpty()) {
                        st.sawText = true
                        out += mapOf("kind" to "token", "text" to text)
                    }
                }
            }
            "run.terminal.failed" -> {
                val message = payload.string("reason", "text") ?: event.string("reason", "text") ?: "Open run failed"
                out += mapOf("kind" to "error", "text" to message)
            }
            "run.terminal.cancelled" -> Unit
            "tool.result" -> {
                toolFromPayload(payload, event, st)?.let { out += mapOf("kind" to "tool", "tool" to it) }
                diffFromPayload(payload, event)?.let { out += mapOf("kind" to "diff", "diff" to it) }
            }
            "task.lifecycle.proposed", "task.lifecycle.started" -> {
                val taskId = payload.string("task_id") ?: event.string("task_id")
                val kind = payload.string("task_kind") ?: event.string("task_kind") ?: ""
                if (!taskId.isNullOrEmpty() && kind.startsWith("tool.")) {
                    st.tools[taskId] = kind.removePrefix("tool.")
                }
            }
            "task.lifecycle.tool_delta", "task.lifecycle.output" -> {
                val taskId = payload.string("task_id") ?: event.string("task_id")
                val chunk = payload.string("chunk", "tool_delta", "text")
                    ?: event.string("chunk", "tool_delta", "text")
                if (!taskId.isNullOrEmpty() && !chunk.isNullOrEmpty()) {
                    st.outputs[taskId] = (st.outputs[taskId] ?: "") + chunk
                }
            }
            "task.lifecycle.completed", "task.lifecycle.failed" -> {
                val taskId = payload.string("task_id") ?: event.string("task_id")
                val name = taskId?.let { st.tools[it] }
                if (!taskId.isNullOrEmpty() && name != null) {
                    val output = payload.textOf("output", "final_result", "text")
                        ?: event.textOf("output", "final_result", "text")
                        ?: st.outputs[taskId] ?: ""
                    out += mapOf("kind" to "tool", "tool" to JsonObject().apply {
                        addProperty("id", taskId)
                        addProperty("name", name)
                        addProperty("output", output)
                        addProperty("status", if (payloadType.endsWith("failed")) "failed" else "done")
                    })
                }
            }
            else -> {
                val calls = payload.arrayOrNull("tool_calls") ?: event.arrayOrNull("tool_calls")
                if (calls != null) {
                    calls.forEach { el ->
                        val call = el.takeIf { it.isJsonObject }?.asJsonObject ?: return@forEach
                        val id = call.string("call_id", "id") ?: ""
                        val name = call.string("name") ?: "tool"
                        val input = call.textOf("args", "arguments")
                        if (id.isNotEmpty()) st.tools[id] = name
                        out += mapOf("kind" to "tool", "tool" to JsonObject().apply {
                            addProperty("id", id.ifEmpty { name })
                            addProperty("name", name)
                            input?.let { addProperty("input", it) }
                            addProperty("status", "done")
                        })
                        if (name == "apply_patch") {
                            diffFromPayload(call, call)?.let { out += mapOf("kind" to "diff", "diff" to it) }
                        }
                    }
                }
                diffFromPayload(payload, event)?.let { out += mapOf("kind" to "diff", "diff" to it) }
            }
        }
        return out
    }

    private fun toolFromPayload(payload: JsonObject, event: JsonObject, st: ParseState): JsonObject? {
        val callId = payload.string("tool_call_id", "call_id", "task_id")
            ?: event.string("tool_call_id", "call_id", "task_id") ?: ""
        val taskKind = payload.string("task_kind") ?: event.string("task_kind") ?: ""
        val toolObject = payload.objOrNull("tool")
        val correlation = payload.objOrNull("correlation_facts") ?: event.objOrNull("correlation_facts")
        val name = payload.string("tool_name", "name")
            ?: toolObject?.string("name")
            ?: event.string("tool_name", "name")
            ?: correlation?.string("tool_name")
            ?: st.tools[callId]
            ?: if (taskKind.startsWith("tool.")) taskKind.removePrefix("tool.") else "tool"
        val input = payload.textOf("args", "arguments") ?: event.textOf("args", "arguments")
        val output = payload.textOf("text", "output", "result")
            ?: event.textOf("text", "output", "result")
            ?: st.outputs[callId] ?: ""
        val status = payload.string("status") ?: event.string("status")
            ?: if (correlation?.string("outcome") == "failed") "failed" else "done"
        if (callId.isNotEmpty()) st.tools[callId] = name
        return JsonObject().apply {
            addProperty("id", callId.ifEmpty { name })
            addProperty("name", name)
            input?.let { addProperty("input", it) }
            addProperty("output", output)
            addProperty("status", status)
        }
    }

    private fun diffFromPayload(payload: JsonObject, event: JsonObject): JsonObject? {
        val patch = payload.string("patch", "diff") ?: event.string("patch", "diff") ?: return null
        if (!patch.contains("\n")) return null
        val file = payload.string("path", "file", "file_path")
            ?: event.string("path", "file", "file_path") ?: "file"
        return JsonObject().apply {
            addProperty("file", file)
            addProperty("patch", patch)
        }
    }

    private fun JsonObject.string(vararg keys: String): String? =
        keys.firstNotNullOfOrNull { key ->
            get(key)?.takeIf { it.isJsonPrimitive && it.asJsonPrimitive.isString }?.asString
                ?.takeIf { it.isNotEmpty() }
        }

    private fun JsonObject.textOf(vararg keys: String): String? =
        keys.firstNotNullOfOrNull { key ->
            val value = get(key) ?: return@firstNotNullOfOrNull null
            when {
                value.isJsonNull -> null
                value.isJsonPrimitive -> value.asJsonPrimitive.asString
                else -> gson.toJson(value)
            }?.takeIf { it.isNotEmpty() }
        }

    private fun JsonObject.objOrNull(key: String): JsonObject? =
        get(key)?.takeIf { it.isJsonObject }?.asJsonObject

    private fun JsonObject.arrayOrNull(key: String): JsonArray? =
        get(key)?.takeIf { it.isJsonArray }?.asJsonArray

    /** Canned stream when the binary is missing — always labelled demo, like the VS Code host. */
    private fun runDemo(session: Session, assistant: Msg, prompt: String, model: String, preset: String, generation: Int) {
        val reply = "Demo mode — the `open` CLI was not found on PATH, so this is a canned response.\n\n" +
            "You asked (${preset.ifEmpty { "default" }}/${model.ifEmpty { "default model" }}): \"$prompt\"\n\n" +
            "Install the Open CLI or set it under Settings → Tools → Open, then ask again for a live stream."
        val t = Thread {
            try {
                var i = 0
                while (i < reply.length && generations[session.id] == generation) {
                    val end = minOf(i + 4, reply.length)
                    forward(session, assistant, mapOf("kind" to "token", "text" to reply.substring(i, end)))
                    i = end; Thread.sleep(18)
                }
                if (generations[session.id] != generation) { demoTimers.remove(session.id); return@Thread }
                forward(session, assistant, mapOf("kind" to "tool", "tool" to JsonObject().apply {
                    addProperty("id", "demo-tool"); addProperty("name", "read_file")
                    addProperty("input", "README.md"); addProperty("output", "(demo output)"); addProperty("status", "done")
                }))
            } catch (_: InterruptedException) { /* stopped */ }
            demoTimers.remove(session.id)
            push(obj("streamEnd") { addProperty("sessionId", session.id); addProperty("messageId", assistant.id) })
        }
        demoTimers[session.id] = t; t.isDaemon = true; t.start()
    }

    private fun cliAvailable(): Boolean = runCatching {
        val p = ProcessBuilder(settings().cliPath, "--version").redirectErrorStream(true).start()
        val output = StringBuilder()
        Thread { p.inputStream.bufferedReader().forEachLine { output.appendLine(it) } }
            .apply { isDaemon = true }.start()
        p.waitFor(2, java.util.concurrent.TimeUnit.SECONDS)
        if (p.isAlive) {
            p.destroyForcibly()
            return@runCatching !isSystemOpenerOutput(output.toString())
        }
        !isSystemOpenerOutput(output.toString()) && p.exitValue() in 0..1
    }.getOrDefault(false)

    /** True when output is the usage text of macOS's `/usr/bin/open`, not the Open CLI. */
    private fun isSystemOpenerOutput(text: String): Boolean =
        Regex("unrecognized option .*--(?:json|version)|Usage: open \\[-e\\]", RegexOption.IGNORE_CASE)
            .containsMatchIn(text)

    // ── Helpers ──────────────────────────────────────────────────

    private fun settings() = ApplicationManager.getApplication().getService(OpenSettings::class.java)
    private fun uid(p: String) = "${p}_${UUID.randomUUID().toString().take(8)}"
    private fun push(obj: JsonObject) { uiSink?.invoke(gson.toJson(obj)) }
    private fun obj(type: String, build: JsonObject.() -> Unit = {}) =
        JsonObject().apply { addProperty("type", type); build() }

    /** Caller must hold [lock]. */
    private fun sessionJson(s: Session): JsonObject = JsonObject().apply {
        addProperty("id", s.id); addProperty("title", s.title); addProperty("model", s.model)
        add("messages", JsonArray().apply { s.messages.forEach { m ->
            add(JsonObject().apply {
                addProperty("id", m.id); addProperty("role", m.role); addProperty("text", m.text)
                add("tools", m.tools); add("diffs", m.diffs)
                m.error?.let { addProperty("error", it) }
            })
        } })
    }
}
