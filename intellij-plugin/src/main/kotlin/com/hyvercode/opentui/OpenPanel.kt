package com.hyvercode.opentui

import com.google.gson.Gson
import com.intellij.openapi.Disposable
import com.intellij.openapi.project.Project
import com.intellij.ui.jcef.JBCefBrowser
import com.intellij.ui.jcef.JBCefJSQuery
import org.cef.browser.CefBrowser
import org.cef.browser.CefFrame
import org.cef.handler.CefLoadHandlerAdapter
import java.awt.BorderLayout
import javax.swing.JLabel
import javax.swing.JPanel
import javax.swing.SwingConstants

/**
 * Hosts the shared web UI (../shared-ui, bundled to /shared-ui in the jar) inside JCEF.
 * Bridge mirrors VS Code: UI calls window.openHost.post(json); host calls window.__openReceive(json).
 */
class OpenPanel(private val project: Project) : JPanel(BorderLayout()), Disposable {

    private val service = OpenService.getInstance(project)
    private val gson = Gson()
    private val browser: JBCefBrowser?
    private val query: JBCefJSQuery?
    /** Kept as a field so a disposed panel only clears its own sink, not a newer panel's. */
    private val uiSink: (String) -> Unit = { json -> pushToUi(json) }

    init {
        if (!com.intellij.ui.jcef.JBCefApp.isSupported()) {
            browser = null; query = null
            add(JLabel("JCEF is not supported in this IDE runtime. OpenTUI needs a JetBrains Runtime with JCEF.",
                SwingConstants.CENTER), BorderLayout.CENTER)
        } else {
            browser = JBCefBrowser()
            query = JBCefJSQuery.create(browser as com.intellij.ui.jcef.JBCefBrowserBase)
            query.addHandler { raw ->
                service.handleUiMessage(raw)
                null // no return value needed by the UI
            }
            service.uiSink = uiSink
            browser.jbCefClient.addLoadHandler(object : CefLoadHandlerAdapter() {
                override fun onLoadEnd(b: CefBrowser, frame: CefFrame, httpStatusCode: Int) {
                    if (frame.isMain) injectBridge()
                }
            }, browser.cefBrowser)
            add(browser.component, BorderLayout.CENTER)
            browser.loadHTML(buildHtml(), "http://opentui.local/")
        }
    }

    /** Defines window.openHost in the page, wired to the Kotlin handler above. */
    private fun injectBridge() {
        val q = query ?: return
        browser?.cefBrowser?.executeJavaScript(
            "window.openHost = { post: function(s) { ${q.inject("s")} } };" +
                "if (window.__openPendingReady) { window.__openPendingReady = false; window.openHost.post(JSON.stringify({type:'ready'})); }",
            "http://opentui.local/", 0)
    }

    private fun pushToUi(json: String) {
        val literal = gson.toJson(json) // JS string literal, safely escaped
        com.intellij.openapi.application.ApplicationManager.getApplication().invokeLater {
            browser?.cefBrowser?.executeJavaScript(
                "window.__openReceive && window.__openReceive($literal);", "http://opentui.local/", 0)
        }
    }

    /** Inlines styles.css/app.js into index.html so JCEF needs no custom request handler. */
    private fun buildHtml(): String {
        fun res(name: String) = javaClass.getResource("/shared-ui/$name")?.readText()
            ?: error("Missing bundled UI resource /shared-ui/$name — build from the repo root layout.")
        // app.js fires hostPost({type:'ready'}) before the bridge exists; flag it for replay in injectBridge().
        val js = res("app.js").replace("hostPost({ type: \"ready\" });",
            "if (window.openHost) { hostPost({ type: \"ready\" }); } else { window.__openPendingReady = true; }")
        return res("index.html")
            .replace("<link rel=\"stylesheet\" href=\"styles.css\">", "<style>\n${res("styles.css")}\n</style>")
            .replace("<script src=\"app.js\"></script>", "<script>\n$js\n</script>")
    }

    override fun dispose() {
        service.stopAll()
        if (service.uiSink === uiSink) service.uiSink = null
        query?.dispose()
        browser?.dispose()
    }
}
