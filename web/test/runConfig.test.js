// Run-command detection: manifests in → the exact command the Run button types.
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { detectRunConfig } = require("../out/runConfig");

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-run-"));
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  return root;
}

test("Vite project runs its npm dev script and points Live at 5173", async () => {
  const root = project({
    "package.json": JSON.stringify({
      scripts: { dev: "vite" },
      devDependencies: { vite: "^6.0.0" },
    }),
  });
  const { config } = await detectRunConfig(root);
  assert.equal(config.command, "npm run dev");
  assert.equal(config.framework, "Vite");
  assert.equal(config.language, "Node.js");
  assert.equal(config.source, "package.json");
  assert.equal(config.url, "http://localhost:5173");
});

test("pnpm is honored and an explicit --port overrides the framework default", async () => {
  const root = project({
    "package.json": JSON.stringify({
      scripts: { dev: "next dev -p 4100" },
      dependencies: { next: "^15.0.0" },
    }),
    "pnpm-lock.yaml": "lockfileVersion: 9",
  });
  const { config } = await detectRunConfig(root);
  assert.equal(config.command, "pnpm run dev");
  assert.equal(config.framework, "Next.js");
  assert.equal(config.url, "http://localhost:4100");
});

test("yarn and bun lockfiles switch the package-manager prefix", async () => {
  const yarn = await detectRunConfig(project({
    "package.json": JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "1" } }),
    "yarn.lock": "",
  }));
  assert.equal(yarn.config.command, "yarn dev");

  const bun = await detectRunConfig(project({
    "package.json": JSON.stringify({ scripts: { dev: "vite" }, devDependencies: { vite: "1" } }),
    "bun.lockb": "",
  }));
  assert.equal(bun.config.command, "bun run dev");
});

test("a framework config file is enough when dependencies are not listed", async () => {
  const root = project({
    "package.json": JSON.stringify({ scripts: { dev: "next dev" } }),
    "next.config.js": "module.exports = {};",
  });
  const { config } = await detectRunConfig(root);
  assert.equal(config.framework, "Next.js");
  assert.equal(config.url, "http://localhost:3000");
});

test("monorepo: falls back to the first nested package with a dev script", async () => {
  const root = project({
    "package.json": JSON.stringify({ private: true, workspaces: ["apps/*"] }),
    "apps/web/package.json": JSON.stringify({
      scripts: { dev: "vite" },
      devDependencies: { vite: "1" },
    }),
  });
  const { config } = await detectRunConfig(root);
  assert.equal(config.command, "cd 'apps/web' && npm run dev");
  assert.equal(config.framework, "Vite");
  assert.equal(config.source, "apps/web/package.json");
});

test("Django manage.py wins over a nested frontend package", async () => {
  const root = project({
    "manage.py": "#!/usr/bin/env python3\n",
    "frontend/package.json": JSON.stringify({ scripts: { dev: "vite" } }),
  });
  const { config } = await detectRunConfig(root);
  assert.equal(config.command, "python3 manage.py runserver");
  assert.equal(config.framework, "Django");
  assert.equal(config.url, "http://localhost:8000");
});

test("FastAPI uses uvicorn from requirements.txt and main.py", async () => {
  const root = project({
    "requirements.txt": "fastapi\nuvicorn[standard]\n",
    "main.py": "app = object()\n",
  });
  const { config } = await detectRunConfig(root);
  assert.equal(config.command, "python3 -m uvicorn main:app --reload --port 8000");
  assert.equal(config.framework, "FastAPI");
  assert.equal(config.language, "Python");
});

test("Go, Rust, Spring Boot and static HTML entry points are recognized", async () => {
  const go = await detectRunConfig(project({ "go.mod": "module demo\n" }));
  assert.equal(go.config.command, "go run .");

  const rust = await detectRunConfig(project({ "Cargo.toml": "[package]\nname = \"demo\"\n" }));
  assert.equal(rust.config.command, "cargo run");

  const spring = await detectRunConfig(project({
    "pom.xml": "<project><dependency><artifactId>spring-boot-starter-web</artifactId></dependency></project>",
  }));
  assert.equal(spring.config.command, "mvn spring-boot:run");
  assert.equal(spring.config.url, "http://localhost:8080");

  const staticSite = await detectRunConfig(project({ "index.html": "<h1>hi</h1>" }));
  assert.equal(staticSite.config.command, "python3 -m http.server 8000");
  assert.equal(staticSite.config.framework, "Static HTML");
  assert.equal(staticSite.config.url, "http://localhost:8000");
});

test("no manifest returns a clear reason instead of a guessed command", async () => {
  const root = project({ "notes.txt": "nothing to run" });
  const result = await detectRunConfig(root);
  assert.equal(result.config, null);
  assert.match(result.reason, /No run command detected/);
});
