// Git wrapper + source-control protocol tests. Run: npm test
"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { Git, GitWorkspace } = require("../out/git");
const { createServer } = require("../out/server");
const WebSocket = require("ws");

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

function makeRepo() {
  return initRepo(fs.mkdtempSync(path.join(os.tmpdir(), "opentui-git-")));
}

function waitFor(ws, predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.off("message", on); reject(new Error("timeout waiting for message")); }, timeoutMs);
    const on = (raw) => {
      let msg;
      try { msg = JSON.parse(raw); } catch { return; }
      if (!predicate(msg)) return;
      clearTimeout(timer);
      ws.off("message", on);
      resolve(msg);
    };
    ws.on("message", on);
  });
}

test("non-repository folders report repo:false", { skip: !hasGit }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-nogit-"));
  fs.writeFileSync(path.join(root, "a.txt"), "hi");
  const status = await new Git(root).status();
  assert.equal(status.repo, false);
  assert.deepEqual(status.staged, []);
  assert.equal(status.clean, true);
});

test("status, stage, commit, diff and unstage round-trip", { skip: !hasGit }, async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  const repo = new Git(root);

  let status = await repo.status();
  assert.equal(status.repo, true);
  assert.ok(status.branch, "branch name is reported");
  assert.deepEqual(status.untracked.map(f => f.rel), ["a.txt"]);
  assert.equal(status.clean, false);

  const untrackedDiff = await repo.diff("a.txt", { untracked: true });
  assert.match(untrackedDiff.diff, /new file mode/);
  assert.match(untrackedDiff.diff, /\+one/);

  await repo.stage(["a.txt"]);
  status = await repo.status();
  assert.deepEqual(status.staged.map(f => f.rel), ["a.txt"]);
  assert.deepEqual(status.untracked, []);
  const stagedDiff = await repo.diff("a.txt", { staged: true });
  assert.match(stagedDiff.diff, /\+one/);

  const commit = await repo.commit("initial commit");
  assert.ok(commit.commit, "commit hash is returned");
  assert.equal(commit.subject, "initial commit");
  status = await repo.status();
  assert.equal(status.clean, true);
  assert.equal(status.ahead, 0);

  fs.writeFileSync(path.join(root, "a.txt"), "one\ntwo\n");
  status = await repo.status();
  assert.deepEqual(status.unstaged.map(f => ({ rel: f.rel, status: f.status })), [{ rel: "a.txt", status: "M" }]);
  const worktreeDiff = await repo.diff("a.txt");
  assert.match(worktreeDiff.diff, /\+two/);

  await repo.stage(["a.txt"]);
  await repo.unstage(["a.txt"]);
  status = await repo.status();
  assert.deepEqual(status.staged, []);
  assert.equal(status.unstaged[0].rel, "a.txt");

  await repo.stage([], true);
  await repo.unstage([], true);
  status = await repo.status();
  assert.equal(status.staged.length, 0);
  assert.equal(status.untracked.length, 0);

  await assert.rejects(() => repo.commit("   "), /Commit message is required/);
});

test("branches list and checkout switch the working tree", { skip: !hasGit }, async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, "a.txt"), "one\n");
  const repo = new Git(root);
  await repo.stage([], true);
  await repo.commit("base");
  const base = (await repo.status()).branch;

  git(root, "branch", "feature");
  const branches = await repo.branches();
  assert.ok(branches.includes("feature"));
  assert.ok(branches.includes(base));

  await repo.checkout("feature");
  assert.equal((await repo.status()).branch, "feature");
  await repo.checkout(base);
  assert.equal((await repo.status()).branch, base);
});

test("git paths are confined to the workspace", { skip: !hasGit }, async () => {
  const root = makeRepo();
  const repo = new Git(root);
  await assert.rejects(() => repo.stage(["../outside.txt"]), /outside the workspace/);
  await assert.rejects(() => repo.diff("/etc/passwd"), /Invalid path/);
  await assert.rejects(() => repo.checkout("--orphan"), /Invalid branch name/);
});

test("discovers and routes actions to multiple nested repositories", { skip: !hasGit }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-multi-"));
  const alpha = initRepo(path.join(root, "alpha"));
  const beta = initRepo(path.join(root, "beta"));
  fs.writeFileSync(path.join(alpha, "a.txt"), "alpha\n");
  fs.writeFileSync(path.join(beta, "b.txt"), "beta\n");
  fs.mkdirSync(path.join(root, "node_modules", "fake"), { recursive: true });
  initRepo(path.join(root, "node_modules", "fake")); // must never be discovered

  const gw = new GitWorkspace(root);
  let status = await gw.status();
  assert.equal(status.repo, true);
  assert.deepEqual(status.repos.map(r => r.id), ["alpha", "beta"]);
  const alphaStatus = status.repos.find(r => r.id === "alpha");
  const betaStatus = status.repos.find(r => r.id === "beta");
  assert.deepEqual(alphaStatus.untracked.map(f => f.rel), ["a.txt"]);
  assert.deepEqual(betaStatus.untracked.map(f => f.rel), ["b.txt"]);

  await gw.stage("alpha", ["a.txt"]);
  status = await gw.status();
  assert.deepEqual(status.repos.find(r => r.id === "alpha").staged.map(f => f.rel), ["a.txt"]);
  assert.deepEqual(status.repos.find(r => r.id === "beta").untracked.map(f => f.rel), ["b.txt"]);

  const diff = await gw.diff("alpha", "a.txt", { staged: true });
  assert.equal(diff.repo, "alpha");
  assert.match(diff.diff, /\+alpha/);

  const committed = await gw.commit("alpha", "alpha only");
  assert.equal(committed.repo, "alpha");
  assert.equal(committed.subject, "alpha only");
  status = await gw.status();
  assert.equal(status.repos.find(r => r.id === "alpha").clean, true);
  assert.deepEqual(status.repos.find(r => r.id === "beta").untracked.map(f => f.rel), ["b.txt"]);

  await assert.rejects(() => gw.stage("../outside", ["a.txt"]), /outside the workspace/);
  await assert.rejects(() => gw.stage("missing", ["a.txt"]), /Unknown git repository/);
});

test("source control works end-to-end over the WebSocket protocol", { skip: !hasGit }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-multi-ws-"));
  const alpha = initRepo(path.join(root, "alpha"));
  const beta = initRepo(path.join(root, "beta"));
  fs.writeFileSync(path.join(alpha, "a.txt"), "one\n");
  fs.writeFileSync(path.join(beta, "b.txt"), "two\n");
  process.env.OPENTUI_CACHE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-gitcache-"));

  const { server } = createServer({ cli: "open", cwd: root, uiRoot: path.join(__dirname, "..", "public") });
  await new Promise(r => server.listen(0, "127.0.0.1", r));
  const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  await new Promise(r => ws.on("open", r));
  const repoOf = (m, id) => (m.repos || []).find(r => r.id === id);
  try {
    ws.send(JSON.stringify({ type: "ready" }));
    await waitFor(ws, m => m.type === "init");

    const statusP = waitFor(ws, m => m.type === "gitStatus" && m.repo === true && (m.repos || []).length === 2);
    ws.send(JSON.stringify({ type: "openWorkspace", dir: root }));
    const initial = await statusP;
    assert.deepEqual(initial.repos.map(r => r.id), ["alpha", "beta"]);
    assert.deepEqual(repoOf(initial, "alpha").untracked.map(f => f.rel), ["a.txt"]);
    assert.deepEqual(repoOf(initial, "beta").untracked.map(f => f.rel), ["b.txt"]);

    const stagedP = waitFor(ws, m => m.type === "gitStatus"
      && (repoOf(m, "alpha")?.staged || []).some(f => f.rel === "a.txt"));
    ws.send(JSON.stringify({ type: "gitStage", repo: "alpha", paths: ["a.txt"] }));
    await stagedP;

    const diffP = waitFor(ws, m => m.type === "gitDiff" && m.repo === "alpha" && m.rel === "a.txt");
    ws.send(JSON.stringify({ type: "gitDiff", repo: "alpha", rel: "a.txt", staged: true }));
    assert.match((await diffP).diff, /\+one/);

    const committedP = waitFor(ws, m => m.type === "gitCommitted" && m.repo === "alpha");
    ws.send(JSON.stringify({ type: "gitCommit", repo: "alpha", message: "alpha from protocol" }));
    const committed = await committedP;
    assert.equal(committed.subject, "alpha from protocol");

    const cleanP = waitFor(ws, m => m.type === "gitStatus"
      && repoOf(m, "alpha")?.clean === true && repoOf(m, "beta")?.clean === false);
    const clean = await cleanP;
    assert.deepEqual(repoOf(clean, "beta").untracked.map(f => f.rel), ["b.txt"]);
  } finally {
    ws.close();
    await new Promise(r => server.close(r));
  }
});
