/* Minimal migration runner: loads .env + compiled driver and initializes all stores. */
require("../out/env").loadEnv();
const { getDriver, closeAllDrivers } = require("../out/store/driver");
(async () => {
  await getDriver("global");
  console.log("Migrasi store selesai.");
  await closeAllDrivers();
})().catch((err) => { console.error(err); process.exit(1); });
