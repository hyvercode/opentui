"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "opentui-store-"));
process.env.OPENTUI_CACHE_DIR = tmp;
process.env.DB_DRIVER = "sqlite";
process.env.DB_SQLITE_DIR = tmp;

const { addManualModel, listManualModels, removeManualModel, getSetting, setSetting } = require("../out/settingsStore");
const { memberStore } = require("../out/memberStore");
const { closeAllDrivers } = require("../out/store/driver");

test("sqlite store migrations persist settings and invited members", async () => {
  await addManualModel("opencode", "provider/model-a");
  assert.deepEqual(await listManualModels("opencode"), ["provider/model-a"]);

  await setSetting("theme", "dark");
  assert.equal(await getSetting("theme"), "dark");

  const root = path.join(tmp, "workspace");
  fs.mkdirSync(root, { recursive: true });
  assert.equal(await memberStore.hasMembers(root), false);

  const owner = await memberStore.ensureOwner(root, "Owner");
  assert.equal(owner.role, "owner");
  const invite = await memberStore.createInvite(root, "Ana", owner.id);
  const member = await memberStore.acceptInvite(root, invite.token, "Ana");
  assert.equal(member.role, "member");
  assert.equal(await memberStore.hasMembers(root), true);
  assert.equal((await memberStore.listInvites(root))[0].usedBy, member.id);
  assert.equal((await memberStore.getByToken(root, member.token))?.name, "Ana");

  await removeManualModel("opencode", "provider/model-a");
  assert.deepEqual(await listManualModels("opencode"), []);
  await closeAllDrivers();
});
