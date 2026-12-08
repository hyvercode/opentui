"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { GitWorkspace } = require("../out/git");
const { captureGitBaseline, collectFallbackDiffs } = require("../out/diffFallback");

const hasGit = (() => {
  try { execFileSync("git", ["--version"], { stdio: "ignore" }); return true; } catch { return false; }
})();

const git = (cwd, ...args) => execFileSync("git", args, {
  cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
});

function initRepo(root) {
  fs.mkdirSync(root, { recursive: true });
  git(root, "init", "-q");
  git(root, "config", "user.email", "test@example.com");
  git(root, "config", "user.name", "Open Test");
  return root;
}

function tmp(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("captureGitBaseline returns null without git workspace", async () => {
  assert.equal(await captureGitBaseline(null), null);
});

test("captureGitBaseline on non-repo falls back to snapshot baseline when workspace provided", { skip: !hasGit }, async () => {
  const root = tmp("ot-diff-norepo-");
  fs.writeFileSync(path.join(root, "a.txt"), "hi\n");
  const baseline = await captureGitBaseline(new GitWorkspace(root), { root });
  assert.ok(baseline);
  assert.equal(baseline.kind, "snapshot");
  assert.ok(baseline.files.has("a.txt"));
});

test("collectFallbackDiffs returns [] for missing baseline or unsupported baseline", async () => {
  const out = await collectFallbackDiffs({ git: null, baseline: null, existingDiffFiles: new Set() });
  assert.deepEqual(out, []);
  const out2 = await collectFallbackDiffs({ git: null, baseline: { gitDirty: new Set() }, existingDiffFiles: new Set() });
  assert.deepEqual(out2, []);
});

test("fallback diff: new file created during run (was clean)", { skip: !hasGit }, async () => {
  const root = initRepo(tmp("ot-diff-new-"));
  fs.writeFileSync(path.join(root, "a.txt"), "base\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-m", "base");
  const gw = new GitWorkspace(root);
  const baseline = await captureGitBaseline(gw);
  assert.equal(baseline.gitDirty.size, 0);

  fs.writeFileSync(path.join(root, "b.txt"), "hello\nworld\n");
  const diffs = await collectFallbackDiffs({ git: gw, baseline, existingDiffFiles: new Set() });
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].file, "b.txt");
  assert.match(diffs[0].patch, /new file mode/);
  assert.match(diffs[0].patch, /\+hello/);
});

test("fallback diff: modified tracked file during run (was clean)", { skip: !hasGit }, async () => {
  const root = initRepo(tmp("ot-diff-mod-"));
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-m", "base");
  const gw = new GitWorkspace(root);
  const baseline = await captureGitBaseline(gw);

  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
  const diffs = await collectFallbackDiffs({ git: gw, baseline, existingDiffFiles: new Set() });
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].file, "a.txt");
  assert.match(diffs[0].patch, /\+two/);
});

test("fallback diff: pre-existing dirty file is excluded", { skip: !hasGit }, async () => {
  const root = initRepo(tmp("ot-diff-dirty-"));
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  fs.writeFileSync(path.join(root, "b.txt"), "one\n");
  git(root, "add", "a.txt", "b.txt");
  git(root, "commit", "-m", "base");
  // dirty before run
  fs.writeFileSync(path.join(root, "a.txt"), "dirty\n");
  const gw = new GitWorkspace(root);
  const baseline = await captureGitBaseline(gw);
  assert.ok(baseline.gitDirty.has("a.txt"));

  // during run: a.txt changes again, b.txt changes newly
  fs.writeFileSync(path.join(root, "a.txt"), "dirty2\n");
  fs.writeFileSync(path.join(root, "b.txt"), "two\n");
  const diffs = await collectFallbackDiffs({ git: gw, baseline, existingDiffFiles: new Set() });
  const files = diffs.map(d => d.file);
  assert.ok(!files.includes("a.txt"), "pre-existing dirty file must be excluded");
  assert.ok(files.includes("b.txt"), "newly changed file must be included");
});

test("fallback diff: dedupes files already emitted by adapter", { skip: !hasGit }, async () => {
  const root = initRepo(tmp("ot-diff-dedupe-"));
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-m", "base");
  const gw = new GitWorkspace(root);
  const baseline = await captureGitBaseline(gw);

  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  fs.writeFileSync(path.join(root, "b.txt"), "new\n");
  const diffs = await collectFallbackDiffs({
    git: gw, baseline, existingDiffFiles: new Set(["a.txt"]),
  });
  const files = diffs.map(d => d.file);
  assert.ok(!files.includes("a.txt"));
  assert.ok(files.includes("b.txt"));
});

test("fallback diff: no changes during run yields empty", { skip: !hasGit }, async () => {
  const root = initRepo(tmp("ot-diff-none-"));
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-m", "base");
  const gw = new GitWorkspace(root);
  const baseline = await captureGitBaseline(gw);
  const diffs = await collectFallbackDiffs({ git: gw, baseline, existingDiffFiles: new Set() });
  assert.deepEqual(diffs, []);
});

test("fallback diff: respects maxFiles and total/patch truncation", { skip: !hasGit }, async () => {
  const root = initRepo(tmp("ot-diff-cap-"));
  git(root, "commit", "--allow-empty", "-m", "base");
  const gw = new GitWorkspace(root);
  const baseline = await captureGitBaseline(gw);

  for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(root, `f${i}.txt`), "x\n".repeat(500));
  fs.writeFileSync(path.join(root, "big.txt"), "y\n".repeat(2000));

  const limited = await collectFallbackDiffs({ git: gw, baseline, existingDiffFiles: new Set(), maxFiles: 2 });
  assert.ok(limited.length <= 2);

  const truncated = await collectFallbackDiffs({
    git: gw, baseline, existingDiffFiles: new Set(), maxPatchBytes: 300, maxTotalBytes: 10000,
  });
  const big = truncated.find(d => d.file === "big.txt");
  if (big) assert.match(big.patch, /diff truncated/);
});

test("fallback diff: nested repo resolves correct repo for file", { skip: !hasGit }, async () => {
  const root = tmp("ot-diff-nested-");
  const nested = initRepo(path.join(root, "subproj"));
  fs.writeFileSync(path.join(nested, "n.txt"), "base\n");
  git(nested, "add", "n.txt");
  git(nested, "commit", "-m", "base");
  const gw = new GitWorkspace(root);
  const baseline = await captureGitBaseline(gw);

  fs.writeFileSync(path.join(nested, "n.txt"), "base\nchanged\n");
  const diffs = await collectFallbackDiffs({ git: gw, baseline, existingDiffFiles: new Set() });
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].file, "subproj/n.txt");
  assert.match(diffs[0].patch, /\+changed/);
});


test("snapshot fallback (non-git) emits diff only for files changed during run", async () => {
  const root = tmp("ot-diff-snap-");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  fs.writeFileSync(path.join(root, "src", "b.txt"), "base\n");
  const baseline = await captureGitBaseline(null, { root });
  assert.ok(baseline);
  assert.equal(baseline.kind, "snapshot");

  // pre-existing unchanged file stays untouched; modified+new should appear
  fs.writeFileSync(path.join(root, "src", "b.txt"), "base\nchanged\n");
  fs.writeFileSync(path.join(root, "c.txt"), "new\n");

  const diffs = await collectFallbackDiffs({ git: null, workspace: { root }, baseline, existingDiffFiles: new Set() });
  const files = diffs.map(d => d.file).sort();
  assert.deepEqual(files, ["c.txt", "src/b.txt"]);
  assert.match(diffs.find(d => d.file === "src/b.txt").patch, /\+changed/);
  assert.match(diffs.find(d => d.file === "c.txt").patch, /\+new/);
});

test("snapshot fallback excludes unchanged and dedupes adapter-emitted files", async () => {
  const root = tmp("ot-diff-snap-dedupe-");
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  fs.writeFileSync(path.join(root, "b.txt"), "two\n");
  const baseline = await captureGitBaseline(null, { root });
  fs.writeFileSync(path.join(root, "a.txt"), "one changed\n");
  fs.writeFileSync(path.join(root, "b.txt"), "two changed\n");
  const diffs = await collectFallbackDiffs({ git: null, workspace: { root }, baseline, existingDiffFiles: new Set(["a.txt"]) });
  assert.deepEqual(diffs.map(d => d.file), ["b.txt"]);
});
