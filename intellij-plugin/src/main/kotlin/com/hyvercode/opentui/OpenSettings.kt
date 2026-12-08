package com.hyvercode.opentui

import com.intellij.openapi.components.PersistentStateComponent
import com.intellij.openapi.components.RoamingType
import com.intellij.openapi.components.Service
import com.intellij.openapi.components.State
import com.intellij.openapi.components.Storage
import com.intellij.openapi.options.Configurable
import com.intellij.ui.components.JBTextField
import com.intellij.util.ui.FormBuilder
import javax.swing.JPanel

/** App-level persisted settings: Settings → Tools → Open. */
@Service(Service.Level.APP)
@State(name = "OpenTUISettings", storages = [Storage("opentui.xml", roamingType = RoamingType.DISABLED)])
class OpenSettings : PersistentStateComponent<OpenSettings.State> {
    data class State(var cliPath: String = "open", var defaultModel: String = "", var agent: String = "open")

    companion object {
        /** Model ids shipped by older OpenTUI builds; the real CLI rejects them. */
        private val LEGACY_MODELS = setOf(
            "open-wonder-1.0", "open-wonder-1.0-mini", "open-sonnet", "open-haiku"
        )
    }

    private var state = State()
    override fun getState(): State = state
    override fun loadState(s: State) {
        state = s
        if (state.defaultModel in LEGACY_MODELS) state.defaultModel = ""
    }

    var cliPath: String
        get() = state.cliPath
        set(v) { state.cliPath = v }
    var defaultModel: String
        get() = state.defaultModel
        set(v) { state.defaultModel = v }
    var agent: String
        get() = state.agent
        set(v) { state.agent = v }
}

class OpenConfigurable : Configurable {
    private val cliField = JBTextField()
    private val modelField = JBTextField()
    private val agentField = JBTextField()
    private var myPanel: JPanel? = null

    private fun settings(): OpenSettings = com.intellij.openapi.application.ApplicationManager
        .getApplication().getService(OpenSettings::class.java)

    override fun getDisplayName(): String = "Open"

    override fun createComponent(): JPanel {
        reset()
        return FormBuilder.createFormBuilder()
            .addLabeledComponent("Default agent id (open):", agentField)
            .addLabeledComponent("Open CLI path:", cliField)
            .addLabeledComponent("Default model (empty = CLI default):", modelField)
            .addComponentFillVertically(JPanel(), 0)
            .panel.also { myPanel = it }
    }

    override fun isModified(): Boolean {
        val s = settings()
        return cliField.text != s.cliPath || modelField.text != s.defaultModel || agentField.text != s.agent
    }

    override fun apply() {
        val s = settings()
        s.cliPath = cliField.text.trim().ifEmpty { "open" }
        s.defaultModel = modelField.text.trim() // empty = use the CLI's configured default
        s.agent = agentField.text.trim().ifEmpty { "open" }
    }

    override fun reset() {
        val s = settings()
        cliField.text = s.cliPath
        modelField.text = s.defaultModel
        agentField.text = s.agent
    }
}
