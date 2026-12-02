import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { createServer } from "vite";

const root = process.cwd();
const profile = await mkdtemp(path.join(os.tmpdir(), "cosmo-thermal-chromium-"));
const vite = await createServer({
  configFile: path.join(root, "vite.config.ts"),
  server: { host: "127.0.0.1", port: 0, strictPort: false, hmr: false },
  logLevel: "error",
});
let browserProcess;
let browser;
let context;
let serverPort;

function assertChildAlive(child) {
  if (child.exitCode !== null || child.signalCode !== null) {
    throw new Error(\`Chromium exited before DevTools became ready (exit=\${child.exitCode}, signal=\${child.signalCode})\`);
  }
}

async function launchChromium() {
  const activePortFile = path.join(profile, "DevToolsActivePort");
  await rm(activePortFile, { force: true });
  const child = spawn(chromium.executablePath(), [
    "--headless=new",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    \`--user-data-dir=\${profile}\`,
    "about:blank",
  ], { stdio: "ignore" });
  const startedAt = Date.now();
  let port;
  while (Date.now() - startedAt < 20_000) {
    assertChildAlive(child);
    try {
      const value = await readFile(activePortFile, "utf8");
      port = Number(value.split(/\r?\n/)[0]);
      if (Number.isInteger(port) && port > 0) break;
    } catch { /* Chrome has not published DevToolsActivePort yet. */ }
    await delay(100);
  }
  if (!port) {
    child.kill("SIGKILL");
    throw new Error("Chromium DevToolsActivePort startup timeout");
  }
  const connected = await chromium.connectOverCDP(\`http://127.0.0.1:\${port}\`);
  const contexts = connected.contexts();
  if (contexts.length === 0) {
    child.kill("SIGKILL");
    throw new Error("Chromium CDP did not expose the persistent default profile context");
  }
  return { child, browser: connected, context: contexts[0] };
}

async function evaluate(page, source, argument) {
  return page.evaluate(async ({ source, argument }) => {
    const run = new Function("argument", \`return (async () => { \${source}\n })()\`);
    return run(argument);
  }, { source, argument });
}

async function openPage(page) {
  await page.goto(\`http://127.0.0.1:\${serverPort}/\`, { waitUntil: "domcontentloaded" });
}

async function runBfCacheScenario(page) {
  await openPage(page);
  await evaluate(page, \`
    const { PlanetaryThermalApplicationLifecycle } = await import("/src/planetary-simulation/thermal-application-lifecycle.ts");
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const { ThermalBrowserLifecycleBinding } = await import("/src/planetary-simulation/thermal-browser-lifecycle.ts");
    const lifecycle = new PlanetaryThermalApplicationLifecycle({
      openPersistence: bodyId => PlanetaryThermalPersistenceRuntimeAdapter.open({
        databaseName: "cosmo-bfcache-browser-test:" + encodeURIComponent(bodyId),
        createTransactionId: () => crypto.randomUUID(),
      }),
      createInitialSnapshot: scope => Promise.resolve({ scope, accountedAtGameMicros: "0", reservoirs: [] }),
      createRuntime: () => ({ async tick() { return { ok: false, error: "notUsed" }; }, dispose() {} }),
      crossTabLease: { ttlMs: 3000, heartbeatIntervalMs: 1000, createOwnerId: () => "bfcache-tab-" + crypto.randomUUID() },
    });
    const probe = { pagehidePersisted: false, pageshowPersisted: false };
    window.addEventListener("pagehide", event => { probe.pagehidePersisted = event.persisted; });
    window.addEventListener("pageshow", event => { if (event.persisted) probe.pageshowPersisted = true; });
    const binding = new ThermalBrowserLifecycleBinding({
      lifecycle,
      eventTarget: window,
      resolveActivation: () => ({ bodyId: "earth-bfcache", activeRegionIds: [3] }),
      onError: error => { window.__thermalBrowserError = String(error); },
    });
    window.__thermalBrowserProbe = probe;
    window.__thermalLifecycle = lifecycle;
    window.__thermalBinding = binding;
    await binding.start();
    if (binding.currentBodyId !== "earth-bfcache") throw new Error("initial BFCache test activation failed");
  \`);

  await page.goto(\`http://127.0.0.1:\${serverPort}/index.html?thermal-bfcache-away=1\`, { waitUntil: "domcontentloaded" });
  await page.goBack({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.__thermalBinding?.currentBodyId === "earth-bfcache"
    && window.__thermalLifecycle?.activePlanetIds?.length === 1, null, { timeout: 10_000 });
  const result = await evaluate(page, \`
    await window.__thermalBinding.whenIdle();
    return {
      pagehidePersisted: window.__thermalBrowserProbe.pagehidePersisted,
      pageshowPersisted: window.__thermalBrowserProbe.pageshowPersisted,
      bodyId: window.__thermalBinding.currentBodyId,
      activePlanetIds: window.__thermalLifecycle.activePlanetIds,
      error: window.__thermalBrowserError ?? null,
    };
  \`);
  assert.equal(result.pagehidePersisted, true, "Chromium did not place the page into BFCache");
  assert.equal(result.pageshowPersisted, true, "restored page did not receive pageshow.persisted=true");
  assert.equal(result.bodyId, "earth-bfcache");
  assert.deepEqual(result.activePlanetIds, ["earth-bfcache"]);
  assert.equal(result.error, null);
  await evaluate(page, "await window.__thermalBinding.stop();");
  console.log("PASS Chromium BFCache pagehide/pageshow recovery");
}

async function seedCrashRecoveryData(page) {
  await openPage(page);
  const result = await evaluate(page, \`
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const db = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: "cosmo-hard-kill-recovery-browser-test",
      createTransactionId: () => "before-crash-" + crypto.randomUUID(),
    });
    const lease = await db.acquireLease("browser-before-crash", 1000);
    if (!lease) throw new Error("could not acquire pre-crash lease");
    const scopes = [{ kind: "global" }, { kind: "regional", regionId: 17 }];
    const sourceIds = ["global-storm-001", "regional-17-storm-009"];
    for (let index = 0; index < scopes.length; index++) {
      const scope = scopes[index];
      const opening = { scope, accountedAtGameMicros: "0", reservoirs: [] };
      const candidate = { scope, accountedAtGameMicros: "10", reservoirs: [] };
      if (!await db.initialize(scope, opening)) throw new Error("initialization failed: " + JSON.stringify(scope));
      const batch = {
        intervalStartGameMicros: "0",
        intervalEndGameMicros: "10",
        events: [{
          eventId: sourceIds[index] + ":0",
          sequence: "1",
          occurredAtGameMicros: "5",
          process: "other",
          sourceReservoirId: "reservoir-a",
          destinationReservoirId: "reservoir-b",
          energyJ: 1,
        }],
        sourceEventIds: [sourceIds[index]],
        nextEventCursors: [{ eventTypeId: "storm-stream-" + index, nextBucketIndex: "12" }],
      };
      if (!await db.compareAndCommit({ scope, expectedRevision: "0", opening, candidate, batch })) {
        throw new Error("initial browser IndexedDB commit failed: " + JSON.stringify(scope));
      }
    }
    if (!await db.createCheckpoint(scopes[0])) throw new Error("Global checkpoint creation failed");
    return { sourceIds, leaseGeneration: lease.generation };
  \`);
  assert.deepEqual(result.sourceIds, ["global-storm-001", "regional-17-storm-009"]);
  assert.equal(result.leaseGeneration, "1");
  console.log("PASS real IndexedDB Global/Regional commit and checkpoint before forced termination");
}

async function verifyAfterCrash(page) {
  await openPage(page);
  const result = await evaluate(page, \`
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const db = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: "cosmo-hard-kill-recovery-browser-test",
      createTransactionId: () => "after-restart-" + crypto.randomUUID(),
    });
    const lease = await db.acquireLease("browser-after-crash", 1000);
    if (!lease) throw new Error("expired lease could not be reacquired");
    const global = await db.loadRecovered({ kind: "global" });
    const regional = await db.loadRecovered({ kind: "regional", regionId: 17 });
    const duplicateBatch = {
      intervalStartGameMicros: "10",
      intervalEndGameMicros: "20",
      events: [{
        eventId: "global-storm-001:0",
        sequence: "2",
        occurredAtGameMicros: "15",
        process: "other",
        sourceReservoirId: "reservoir-a",
        destinationReservoirId: "reservoir-b",
        energyJ: 1,
      }],
      sourceEventIds: ["global-storm-001"],
    };
    const duplicateAccepted = await db.compareAndCommit({
      scope: { kind: "global" },
      expectedRevision: global.revision,
      opening: global.snapshot,
      candidate: { scope: { kind: "global" }, accountedAtGameMicros: "20", reservoirs: [] },
      batch: duplicateBatch,
    });
    const output = {
      leaseGeneration: lease.generation,
      global: {
        time: global.snapshot.accountedAtGameMicros,
        revision: global.revision,
        lastSequence: global.lastSequence,
        appliedEventIds: global.appliedEventIds,
        eventCursors: global.eventCursors,
        replayedEntries: global.replayedEntries,
      },
      regional: {
        time: regional.snapshot.accountedAtGameMicros,
        revision: regional.revision,
        lastSequence: regional.lastSequence,
        appliedEventIds: regional.appliedEventIds,
        eventCursors: regional.eventCursors,
        replayedEntries: regional.replayedEntries,
      },
      duplicateAccepted,
    };
    db.close();
    return output;
  \`);
  assert.equal(result.leaseGeneration, "2", "lease fencing generation did not advance after crash expiry");
  assert.equal(result.global.time, "10");
  assert.equal(result.global.revision, "1");
  assert.equal(result.global.lastSequence, "1");
  assert.deepEqual(result.global.appliedEventIds, ["global-storm-001"]);
  assert.deepEqual(result.global.eventCursors, [{ eventTypeId: "storm-stream-0", nextBucketIndex: "12" }]);
  assert.equal(result.global.replayedEntries, 0, "Global should recover from compacted checkpoint");
  assert.equal(result.regional.time, "10");
  assert.equal(result.regional.revision, "1");
  assert.equal(result.regional.lastSequence, "1");
  assert.deepEqual(result.regional.appliedEventIds, ["regional-17-storm-009"]);
  assert.deepEqual(result.regional.eventCursors, [{ eventTypeId: "storm-stream-1", nextBucketIndex: "12" }]);
  assert.equal(result.regional.replayedEntries, 1, "Regional should recover by journal replay");
  assert.equal(result.duplicateAccepted, false, "a recovered source event was applied twice");
  console.log("PASS SIGKILL restart: Global checkpoint + Regional journal + event IDs/cursors + lease fencing");
}

async function stopChromiumGracefully() {
  try { await browser?.close(); } catch { /* process may already be gone */ }
  if (browserProcess && browserProcess.exitCode === null && browserProcess.signalCode === null) {
    browserProcess.kill("SIGTERM");
    await Promise.race([new Promise(resolve => browserProcess.once("exit", resolve)), delay(3000)]);
    if (browserProcess.exitCode === null && browserProcess.signalCode === null) browserProcess.kill("SIGKILL");
  }
}

try {
  await vite.listen();
  const address = vite.httpServer.address();
  serverPort = typeof address === "object" && address ? address.port : 0;
  if (!serverPort) throw new Error("Vite test server did not bind a TCP port");

  ({ child: browserProcess, browser, context } = await launchChromium());
  const page = await context.newPage();
  await runBfCacheScenario(page);
  await seedCrashRecoveryData(page);

  const killed = browserProcess;
  const exitPromise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Chromium did not exit after SIGKILL")), 10_000);
    killed.once("exit", (code, signal) => { clearTimeout(timeout); resolve({ code, signal }); });
  });
  browser = null;
  context = null;
  killed.kill("SIGKILL");
  await exitPromise;
  browserProcess = null;
  await delay(1200); // the old tab cannot renew its one-second lease after process death

  ({ child: browserProcess, browser, context } = await launchChromium());
  const recoveryPage = await context.newPage();
  await verifyAfterCrash(recoveryPage);
  await stopChromiumGracefully();
  browserProcess = null;
  console.log("All real-browser planetary IndexedDB recovery checks passed.");
} finally {
  await stopChromiumGracefully();
  await vite.close();
  await rm(profile, { recursive: true, force: true });
}
