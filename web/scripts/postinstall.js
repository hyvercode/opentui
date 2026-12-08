#!/usr/bin/env node
"use strict";

const fs = require("fs");
const path = require("path");

const webRoot = path.join(__dirname, "..");

/** Some npm setups unpack node-pty's prebuilt spawn-helper without +x. */
function fixPtyPermissions() {
  const prebuilds = path.join(webRoot, "node_modules", "node-pty", "prebuilds");
  if (!fs.existsSync(prebuilds)) return;
  for (const dir of fs.readdirSync(prebuilds)) {
    const helper = path.join(prebuilds, dir, "spawn-helper");
    if (!fs.existsSync(helper)) continue;
    try {
      fs.chmodSync(helper, 0o755);
      console.log("node-pty: made " + path.relative(process.cwd(), helper) + " executable");
    } catch (err) {
      console.warn("node-pty: could not chmod " + helper + ": " + err.message);
    }
  }
}

/** Keep workspace-ui/vendor in step with the installed browser packages. */
function syncVendor() {
  const modules = path.join(webRoot, "node_modules");
  const dest = path.join(webRoot, "..", "workspace-ui", "vendor");
  const files = [
    [path.join(modules, "@xterm", "xterm", "lib", "xterm.js"), "xterm.js"],
    [path.join(modules, "@xterm", "xterm", "css", "xterm.css"), "xterm.css"],
    [path.join(modules, "@xterm", "addon-fit", "lib", "addon-fit.js"), "addon-fit.js"],
    [path.join(modules, "marked", "lib", "marked.umd.js"), "marked.umd.js"],
    [path.join(modules, "dompurify", "dist", "purify.min.js"), "purify.min.js"],
  ];
  const available = files.filter(([from]) => fs.existsSync(from));
  if (!available.length) {
    console.warn("vendor: package assets not found; skipping vendor sync");
    return;
  }
  fs.mkdirSync(dest, { recursive: true });
  for (const [from, name] of available) fs.copyFileSync(from, path.join(dest, name));
  console.log("vendor: synced " + available.length + " assets to workspace-ui/vendor");
}

fixPtyPermissions();
syncVendor();
