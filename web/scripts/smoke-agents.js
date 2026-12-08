#!/usr/bin/env node
/**
 * Probe installed agent CLIs and report availability.
 * Missing/unverified binaries are reported as skipped; this script exits 0.
 *
 * Usage: npm run compile && node scripts/smoke-agents.js
 */
const path = require("path");

function load() {
  const out = path.join(__dirname, "..", "out", "agents");
  try {
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const registry = require(path.join(out, "registry"));
    // eslint-disable-next-line global-require, import/no-dynamic-require
    const detect = require(path.join(out, "detect"));
    return { registry, detect };
  } catch (e) {
    console.error("Failed to load compiled agents from web/out. Run `npm run compile` first.");
    console.error(e && e.message ? e.message : e);
    process.exit(1);
  }
}

(async () => {
  const { registry, detect } = load();
  const configPaths = typeof detect.agentConfigPaths === "function" ? detect.agentConfigPaths() : {};
  const adapters = registry.listAdapters();
  let available = 0;
  let missing = 0;

  console.log(`OpenTUI agent smoke: probing ${adapters.length} adapter(s)\n`);

  for (const adapter of adapters) {
    const id = adapter.id;
    const override = configPaths[id];
    const bin = override || adapter.defaultBin;
    let result = { available: false };
    let models = [];
    let error;
    try {
      result = await adapter.detect(override || undefined);
    } catch (e) {
      error = e;
    }
    if (result && result.available) {
      try {
        if (typeof adapter.listModels === "function") {
          models = await adapter.listModels(override || undefined);
        }
      } catch {
        // model probing is best-effort
      }
      available++;
      const version = result.version ? ` (${result.version})` : "";
      const modelInfo = Array.isArray(models) && models.length ? `, ${models.length} model(s)` : "";
      console.log(`OK      ${id.padEnd(10)} ${adapter.label}${version}  [bin: ${bin}]${modelInfo}`);
    } else {
      missing++;
      const reason = error ? `probe error: ${error.message || error}` : "not installed";
      console.log(`SKIP    ${id.padEnd(10)} ${adapter.label}  [${reason}, bin: ${bin}]`);
      if (adapter.installHint) console.log(`        hint: ${adapter.installHint}`);
    }
  }

  console.log(`\nSummary: ${available} available, ${missing} skipped/missing.`);
  console.log("Missing CLIs are expected on machines without those agents installed.");
  process.exit(0);
})();
