/**
 * Run-command detection for the workspace Run button.
 *
 * Given a project root, pick the most likely dev/run command from the files and
 * manifests that are already there. Detection is intentionally conservative:
 * it only returns commands built from known manifests (package.json scripts,
 * manage.py, go.mod, Cargo.toml, …) so a click on Run never invents a command.
 */
import { promises as fs } from "fs";
import * as path from "path";

export interface RunConfig {
  /** Shell command to type into the integrated terminal. */
  command: string;
  /** Human-readable framework name (e.g. "Vite", "Django"). */
  framework: string;
  /** Runtime family (e.g. "Node.js", "Python"). */
  language: string;
  /** Manifest/entry file that produced this command. */
  source: string;
  /** Best-effort local URL for Live preview. */
  url?: string;
}

export interface RunDetection {
  config: RunConfig | null;
  reason?: string;
}

const MAX_META = 512 * 1024;
const SKIP_DIRS = new Set([
  "node_modules", ".git", ".opentui", "dist", "out", "build", "target",
  "vendor", ".venv", "venv", "__pycache__", ".next", ".nuxt", ".svelte-kit",
]);

const SCRIPT_ORDER = ["dev", "start", "serve", "develop", "preview"];

const NODE_FRAMEWORKS: Array<{ dep: string; framework: string; port?: number }> = [
  { dep: "next", framework: "Next.js", port: 3000 },
  { dep: "nuxt", framework: "Nuxt", port: 3000 },
  { dep: "@angular/core", framework: "Angular", port: 4200 },
  { dep: "react-scripts", framework: "Create React App", port: 3000 },
  { dep: "@sveltejs/kit", framework: "SvelteKit", port: 5173 },
  { dep: "astro", framework: "Astro", port: 4321 },
  { dep: "@remix-run/dev", framework: "Remix", port: 3000 },
  { dep: "gatsby", framework: "Gatsby", port: 8000 },
  { dep: "@vue/cli-service", framework: "Vue CLI", port: 8080 },
  { dep: "vite", framework: "Vite", port: 5173 },
  { dep: "parcel", framework: "Parcel", port: 1234 },
  { dep: "webpack-dev-server", framework: "Webpack", port: 8080 },
  { dep: "expo", framework: "Expo", port: 8081 },
  { dep: "react-native", framework: "React Native" },
  { dep: "electron", framework: "Electron" },
];

const NODE_CONFIG_HINTS: Array<{ file: string; framework: string; port?: number }> = [
  { file: "next.config.js", framework: "Next.js", port: 3000 },
  { file: "next.config.mjs", framework: "Next.js", port: 3000 },
  { file: "next.config.ts", framework: "Next.js", port: 3000 },
  { file: "nuxt.config.ts", framework: "Nuxt", port: 3000 },
  { file: "nuxt.config.js", framework: "Nuxt", port: 3000 },
  { file: "angular.json", framework: "Angular", port: 4200 },
  { file: "svelte.config.js", framework: "SvelteKit", port: 5173 },
  { file: "svelte.config.ts", framework: "SvelteKit", port: 5173 },
  { file: "astro.config.mjs", framework: "Astro", port: 4321 },
  { file: "astro.config.ts", framework: "Astro", port: 4321 },
  { file: "vite.config.ts", framework: "Vite", port: 5173 },
  { file: "vite.config.js", framework: "Vite", port: 5173 },
  { file: "vite.config.mjs", framework: "Vite", port: 5173 },
  { file: "remix.config.js", framework: "Remix", port: 3000 },
];

interface PackageManager {
  name: string;
  run(script: string): string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

async function exists(root: string, rel: string): Promise<boolean> {
  try { await fs.access(path.join(root, rel)); return true; } catch { return false; }
}

async function readText(root: string, rel: string): Promise<string | null> {
  try {
    const file = path.join(root, rel);
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_META) return null;
    return await fs.readFile(file, "utf8");
  } catch { return null; }
}

async function listFiles(root: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name).sort();
  } catch { return []; }
}

async function listDirs(root: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true });
    return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
  } catch { return []; }
}

function joinRel(dir: string, name: string): string {
  return dir === "." || dir === "" ? name : `${dir}/${name}`;
}

/** POSIX single-quote escaping; nested package dirs are user-controlled. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function urlFor(port?: number): string | undefined {
  return port ? `http://localhost:${port}` : undefined;
}

/** Respect an explicit `--port 4000` override in the script. */
function portFromScript(script: string): number | undefined {
  const match = /--port(?:=|\s+)(\d{2,5})/i.exec(script) ?? /(?:^|\s)-p\s*(\d{2,5})/i.exec(script);
  if (!match) return undefined;
  const port = Number(match[1]);
  return port > 0 && port < 65536 ? port : undefined;
}

async function packageManager(root: string): Promise<PackageManager> {
  if (await exists(root, "pnpm-lock.yaml")) return { name: "pnpm", run: (script) => `pnpm run ${script}` };
  if (await exists(root, "bun.lockb") || await exists(root, "bun.lock")) {
    return { name: "bun", run: (script) => `bun run ${script}` };
  }
  if (await exists(root, "yarn.lock")) return { name: "yarn", run: (script) => `yarn ${script}` };
  return { name: "npm", run: (script) => `npm run ${script}` };
}

async function detectNode(root: string, pkgRel: string, pm: PackageManager): Promise<RunConfig | null> {
  const text = await readText(root, pkgRel);
  if (!text) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return null; }
  if (!isRecord(parsed)) return null;
  const pkg = parsed;

  const dependencies: Record<string, unknown> = {
    ...(isRecord(pkg.dependencies) ? pkg.dependencies : {}),
    ...(isRecord(pkg.devDependencies) ? pkg.devDependencies : {}),
    ...(isRecord(pkg.peerDependencies) ? pkg.peerDependencies : {}),
  };

  let framework = "Node.js";
  let port: number | undefined;
  for (const candidate of NODE_FRAMEWORKS) {
    if (Object.prototype.hasOwnProperty.call(dependencies, candidate.dep)) {
      framework = candidate.framework;
      port = candidate.port;
      break;
    }
  }

  const dir = path.posix.dirname(pkgRel);
  if (framework === "Node.js") {
    for (const hint of NODE_CONFIG_HINTS) {
      if (await exists(root, joinRel(dir, hint.file))) {
        framework = hint.framework;
        port = hint.port;
        break;
      }
    }
  }

  const scripts = isRecord(pkg.scripts) ? pkg.scripts : {};
  const script = SCRIPT_ORDER.find((name) => typeof scripts[name] === "string" && String(scripts[name]).trim());
  if (script) {
    const scriptText = String(scripts[script]);
    const finalPort = portFromScript(scriptText) ?? port;
    const base = pm.run(script);
    return {
      command: dir === "." ? base : `cd ${shellQuote(dir)} && ${base}`,
      framework,
      language: "Node.js",
      source: pkgRel,
      url: urlFor(finalPort),
    };
  }

  const main = typeof pkg.main === "string" ? pkg.main : "";
  for (const candidate of [main, "index.js", "server.js"]) {
    if (!candidate) continue;
    if (await exists(root, joinRel(dir, candidate))) {
      return {
        command: `${dir === "." ? "" : `cd ${shellQuote(dir)} && `}node ${shellQuote(candidate)}`,
        framework,
        language: "Node.js",
        source: pkgRel,
      };
    }
  }
  return null;
}

async function detectNestedNode(root: string, pm: PackageManager): Promise<RunConfig | null> {
  const dirs = (await listDirs(root)).filter((dir) => !SKIP_DIRS.has(dir));
  const candidates: string[] = [];
  for (const dir of dirs) candidates.push(`${dir}/package.json`);
  // Common monorepo layout: apps/<name> and packages/<name>.
  for (const dir of dirs) {
    const children = (await listDirs(path.join(root, dir))).filter((child) => !SKIP_DIRS.has(child));
    for (const child of children) candidates.push(`${dir}/${child}/package.json`);
  }
  for (const rel of candidates) {
    if (!(await exists(root, rel))) continue;
    const config = await detectNode(root, rel, pm);
    if (config) return config;
  }
  return null;
}

async function detectPython(root: string): Promise<RunConfig | null> {
  const files = await listFiles(root);
  const has = (name: string) => files.includes(name);
  if (has("manage.py")) {
    return {
      command: "python3 manage.py runserver",
      framework: "Django",
      language: "Python",
      source: "manage.py",
      url: urlFor(8000),
    };
  }

  const meta = `${(await readText(root, "pyproject.toml")) ?? ""}\n${(await readText(root, "requirements.txt")) ?? ""}`.toLowerCase();
  const pick = (...names: string[]) => names.find(has);

  if (/\bstreamlit\b/.test(meta)) {
    const entry = pick("streamlit_app.py", "app.py", "main.py");
    if (entry) {
      return {
        command: `python3 -m streamlit run ${entry}`,
        framework: "Streamlit",
        language: "Python",
        source: entry,
        url: urlFor(8501),
      };
    }
  }
  if (/\bfastapi\b/.test(meta)) {
    const entry = pick("main.py", "app.py", "asgi.py");
    if (entry) {
      return {
        command: `python3 -m uvicorn ${entry.replace(/\.py$/, "")}:app --reload --port 8000`,
        framework: "FastAPI",
        language: "Python",
        source: entry,
        url: urlFor(8000),
      };
    }
  }
  if (/\bflask\b/.test(meta)) {
    const entry = pick("app.py", "main.py", "wsgi.py");
    if (entry) {
      return {
        command: `python3 -m flask --app ${entry.replace(/\.py$/, "")} run --debug --port 5000`,
        framework: "Flask",
        language: "Python",
        source: entry,
        url: urlFor(5000),
      };
    }
  }

  const entry = pick("main.py", "app.py");
  if (entry) {
    return { command: `python3 ${entry}`, framework: "Python", language: "Python", source: entry };
  }
  return null;
}

async function detectRuby(root: string): Promise<RunConfig | null> {
  if (await exists(root, "bin/rails") || await exists(root, "config/application.rb")) {
    const runner = (await exists(root, "bin/rails")) ? "bin/rails" : "rails";
    return {
      command: `${runner} server`,
      framework: "Ruby on Rails",
      language: "Ruby",
      source: "config/application.rb",
      url: urlFor(3000),
    };
  }
  if (await exists(root, "config.ru")) {
    return {
      command: "bundle exec rackup",
      framework: "Rack",
      language: "Ruby",
      source: "config.ru",
      url: urlFor(9292),
    };
  }
  if (await exists(root, "app.rb")) {
    return { command: "ruby app.rb", framework: "Ruby", language: "Ruby", source: "app.rb" };
  }
  return null;
}

async function detectGo(root: string): Promise<RunConfig | null> {
  if (!(await exists(root, "go.mod"))) return null;
  return { command: "go run .", framework: "Go", language: "Go", source: "go.mod" };
}

async function detectRust(root: string): Promise<RunConfig | null> {
  if (!(await exists(root, "Cargo.toml"))) return null;
  return { command: "cargo run", framework: "Rust", language: "Rust", source: "Cargo.toml" };
}

async function detectJava(root: string): Promise<RunConfig | null> {
  const pom = await readText(root, "pom.xml");
  if (pom && /spring-boot/i.test(pom)) {
    const runner = (await exists(root, "mvnw")) ? "./mvnw" : "mvn";
    return {
      command: `${runner} spring-boot:run`,
      framework: "Spring Boot",
      language: "Java",
      source: "pom.xml",
      url: urlFor(8080),
    };
  }
  const gradle = (await readText(root, "build.gradle")) ?? (await readText(root, "build.gradle.kts"));
  if (gradle && /spring-boot|org\.springframework\.boot/i.test(gradle)) {
    const runner = (await exists(root, "gradlew")) ? "./gradlew" : "gradle";
    return {
      command: `${runner} bootRun`,
      framework: "Spring Boot",
      language: "Java",
      source: (await exists(root, "build.gradle")) ? "build.gradle" : "build.gradle.kts",
      url: urlFor(8080),
    };
  }
  if ((await listFiles(root)).includes("Main.java")) {
    return {
      command: "javac Main.java && java Main",
      framework: "Java",
      language: "Java",
      source: "Main.java",
    };
  }
  return null;
}

async function detectDotNet(root: string): Promise<RunConfig | null> {
  const project = (await listFiles(root)).find((file) => file.endsWith(".csproj"));
  if (!project) return null;
  return {
    command: `dotnet run --project ${shellQuote(project)}`,
    framework: ".NET",
    language: "C#",
    source: project,
  };
}

async function detectPhp(root: string): Promise<RunConfig | null> {
  if (await exists(root, "artisan")) {
    return {
      command: "php artisan serve",
      framework: "Laravel",
      language: "PHP",
      source: "artisan",
      url: urlFor(8000),
    };
  }
  if (await exists(root, "index.php")) {
    return {
      command: "php -S localhost:8000",
      framework: "PHP",
      language: "PHP",
      source: "index.php",
      url: urlFor(8000),
    };
  }
  return null;
}

async function detectSwift(root: string): Promise<RunConfig | null> {
  if (!(await exists(root, "Package.swift"))) return null;
  return { command: "swift run", framework: "Swift", language: "Swift", source: "Package.swift" };
}

async function detectDart(root: string): Promise<RunConfig | null> {
  const pubspec = await readText(root, "pubspec.yaml");
  if (!pubspec) return null;
  if (/^\s*flutter\s*:/im.test(pubspec) || /\bflutter\b/i.test(pubspec)) {
    return { command: "flutter run", framework: "Flutter", language: "Dart", source: "pubspec.yaml" };
  }
  return { command: "dart run", framework: "Dart", language: "Dart", source: "pubspec.yaml" };
}

async function detectElixir(root: string): Promise<RunConfig | null> {
  const mix = await readText(root, "mix.exs");
  if (!mix) return null;
  if (/\bphoenix\b/i.test(mix)) {
    return {
      command: "mix phx.server",
      framework: "Phoenix",
      language: "Elixir",
      source: "mix.exs",
      url: urlFor(4000),
    };
  }
  return { command: "mix run", framework: "Elixir", language: "Elixir", source: "mix.exs" };
}

async function detectStatic(root: string): Promise<RunConfig | null> {
  const files = await listFiles(root);
  const entry = files.includes("index.html") ? "index.html" : files.includes("index.htm") ? "index.htm" : "";
  if (!entry) return null;
  return {
    command: "python3 -m http.server 8000",
    framework: "Static HTML",
    language: "HTML",
    source: entry,
    url: urlFor(8000),
  };
}

export async function detectRunConfig(root: string): Promise<RunDetection> {
  const resolved = path.resolve(root);
  try {
    const stat = await fs.stat(resolved);
    if (!stat.isDirectory()) return { config: null, reason: "Workspace root is not a directory." };
  } catch {
    return { config: null, reason: "Workspace root is unavailable." };
  }

  const pm = await packageManager(resolved);
  if (await exists(resolved, "package.json")) {
    const config = await detectNode(resolved, "package.json", pm);
    if (config) return { config };
  }

  const detectors: Array<(dir: string) => Promise<RunConfig | null>> = [
    detectPython, detectRuby, detectGo, detectRust, detectJava,
    detectDotNet, detectPhp, detectSwift, detectDart, detectElixir,
  ];
  for (const detect of detectors) {
    const config = await detect(resolved);
    if (config) return { config };
  }

  const nested = await detectNestedNode(resolved, pm);
  if (nested) return { config: nested };

  const staticSite = await detectStatic(resolved);
  if (staticSite) return { config: staticSite };

  return {
    config: null,
    reason: "No run command detected. Add a dev/start script to package.json or a supported entry point.",
  };
}
