import org.jetbrains.intellij.platform.gradle.IntelliJPlatformType

plugins {
    id("java")
    id("org.jetbrains.kotlin.jvm") version "2.2.0"
    id("org.jetbrains.intellij.platform") version "2.2.1"
}

group = "com.hyvercode.opentui"
version = "0.1.1"

repositories {
    mavenCentral()
    intellijPlatform {
        defaultRepositories()
    }
}

dependencies {
    intellijPlatform {
        // -PuseLocalIde=true compiles against a locally installed IDEA (no ~1 GB platform download).
        if (providers.gradleProperty("useLocalIde").map { it.toBoolean() }.orElse(false).get()) {
            local("/Applications/IntelliJ IDEA CE.app")
        } else {
            create(IntelliJPlatformType.IntellijIdeaCommunity, "2025.2")
        }
    }
}

kotlin { jvmToolchain(21) }

intellijPlatform {
    pluginConfiguration {
        name = "OpenTUI — Open CLI"
        version = project.version.toString()
        ideaVersion {
            sinceBuild = "243"
            untilBuild = provider { null }
        }
        description = "OpenCode-style chat UI for the Open CLI: streaming, tool calls, diffs and sessions in a tool window."
        vendor { name = "HYVERCODE" }
    }
}

// Searchable-options indexing launches the IDE headless and breaks against newer local
// IDE installs (MultiRoutingFileSystemProvider classpath mismatch). The chat tool window
// contributes no searchable settings pages beyond one configurable, so skip it.
tasks.named("buildSearchableOptions") { enabled = false }

// Bundle the shared web UI (single source of truth, also used by the VS Code extension)
// into the plugin jar under /shared-ui/ so OpenPanel can serve it to JCEF.
tasks.processResources {
    from("../shared-ui") {
        include("index.html", "styles.css", "app.js")
        into("shared-ui")
    }
}
