package com.hyvercode.opentui

import com.intellij.openapi.actionSystem.AnAction
import com.intellij.openapi.actionSystem.AnActionEvent
import com.intellij.openapi.project.Project
import com.intellij.openapi.util.Disposer
import com.intellij.openapi.wm.ToolWindow
import com.intellij.openapi.wm.ToolWindowFactory
import com.intellij.ui.content.ContentFactory

class OpenToolWindowFactory : ToolWindowFactory {
    override fun shouldBeAvailable(project: Project): Boolean = true

    override fun createToolWindowContent(project: Project, toolWindow: ToolWindow) {
        val panel = OpenPanel(project)
        val content = ContentFactory.getInstance().createContent(panel, "", false)
        Disposer.register(content, panel)
        toolWindow.contentManager.addContent(content)
    }
}

class NewSessionAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        val project = e.project ?: return
        OpenService.getInstance(project).newSession()
        com.intellij.openapi.wm.ToolWindowManager.getInstance(project).getToolWindow("Open")?.activate(null)
    }
}

class StopAction : AnAction() {
    override fun actionPerformed(e: AnActionEvent) {
        e.project?.let { OpenService.getInstance(it).stopAll() }
    }
}
