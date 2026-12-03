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
    throw new Error(`Chromium exited before DevTools became ready (exit=${child.exitCode}, signal=${child.signalCode})`);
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
    `--user-data-dir=${profile}`,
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
  const connected = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const contexts = connected.contexts();
  if (contexts.length === 0) {
    child.kill("SIGKILL");
    throw new Error("Chromium CDP did not expose the persistent default profile context");
  }
  return { child, browser: connected, context: contexts[0] };
}

async function evaluate(page, source, argument) {
  return page.evaluate(async ({ source, argument }) => {
    const run = new Function("argument", `return (async () => { ${source}\n })()`);
    return run(argument);
  }, { source, argument });
}

async function openPage(page) {
  await page.goto(`http://127.0.0.1:${serverPort}/`, { waitUntil: "domcontentloaded" });
}

async function runBfCacheScenario(page) {
  await openPage(page);
  await evaluate(page, `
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
  `);

  await page.goto(`http://127.0.0.1:${serverPort}/index.html?thermal-bfcache-away=1`, { waitUntil: "domcontentloaded" });
  await page.goBack({ waitUntil: "commit" });
  await page.waitForFunction(() => window.__thermalBinding?.currentBodyId === "earth-bfcache"
    && window.__thermalLifecycle?.activePlanetIds?.length === 1, null, { timeout: 10_000 });
  const result = await evaluate(page, `
    await window.__thermalBinding.whenIdle();
    return {
      pagehidePersisted: window.__thermalBrowserProbe.pagehidePersisted,
      pageshowPersisted: window.__thermalBrowserProbe.pageshowPersisted,
      bodyId: window.__thermalBinding.currentBodyId,
      activePlanetIds: window.__thermalLifecycle.activePlanetIds,
      error: window.__thermalBrowserError ?? null,
    };
  `);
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
  const result = await evaluate(page, `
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
  `);
  assert.deepEqual(result.sourceIds, ["global-storm-001", "regional-17-storm-009"]);
  assert.equal(result.leaseGeneration, "1");
  console.log("PASS real IndexedDB Global/Regional commit and checkpoint before forced termination");
}

async function verifyAfterCrash(page) {
  await openPage(page);
  const result = await evaluate(page, `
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
  `);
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


async function runBrowserIntegrityScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const dbName = "cosmo-browser-integrity-faults";
    const globalScope = { kind: "global" };
    const regionalScope = { kind: "regional", regionId: 29 };
    const makeSnapshot = (scope, time) => ({ scope, accountedAtGameMicros: time, reservoirs: [] });

    const faulted = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: dbName + ":atomic",
      createTransactionId: () => "fault-" + crypto.randomUUID(),
      faultInjector: point => point === "commit.afterJournalWrite",
    });
    await faulted.initialize(globalScope, makeSnapshot(globalScope, "0"));
    let injectedAbort = false;
    try {
      await faulted.compareAndCommit({
        scope: globalScope, expectedRevision: "0",
        opening: makeSnapshot(globalScope, "0"),
        candidate: makeSnapshot(globalScope, "10"),
        batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
      });
    } catch (error) { injectedAbort = (typeof error === "object" && error !== null && "code" in error && error.code === "transactionFailed") || String(error).includes("transactionFailed"); }
    const afterAbort = await faulted.loadRecovered(globalScope);
    faulted.close();

    const durable = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: dbName + ":corruption",
      createTransactionId: () => "valid-" + crypto.randomUUID(),
    });
    await durable.initialize(globalScope, makeSnapshot(globalScope, "0"));
    await durable.initialize(regionalScope, makeSnapshot(regionalScope, "0"));
    for (const scope of [globalScope, regionalScope]) {
      await durable.compareAndCommit({
        scope, expectedRevision: "0",
        opening: makeSnapshot(scope, "0"),
        candidate: makeSnapshot(scope, "10"),
        batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
      });
    }
    durable.close();

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName + ":corruption");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalJournal"], "readwrite");
      const store = tx.objectStore("thermalJournal");
      const request = store.get(["regional:29", "1"]);
      request.onsuccess = () => {
        const entry = request.result;
        if (!entry) { tx.abort(); reject(new Error("expected Regional journal entry missing")); return; }
        store.put({ ...entry, nextRevision: "77" });
      };
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? new Error("corruption transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("corruption transaction failed"));
    });
    raw.close();

    const verify = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: dbName + ":corruption",
      createTransactionId: () => "verify-" + crypto.randomUUID(),
    });
    const global = await verify.loadRecovered(globalScope);
    let regionalRejected = false;
    let regionalError = "";
    try { await verify.loadRecovered(regionalScope); }
    catch (error) { regionalRejected = true; regionalError = String(error); }
    const regionalRevision = await verify.readRevision(regionalScope, makeSnapshot(regionalScope, "10"));
    verify.close();

    const checkpointDb = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: dbName + ":checkpoint-corruption",
      createTransactionId: () => "checkpoint-" + crypto.randomUUID(),
    });
    await checkpointDb.initialize(globalScope, makeSnapshot(globalScope, "0"));
    checkpointDb.close();
    const checkpointRaw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(dbName + ":checkpoint-corruption");
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = checkpointRaw.transaction(["thermalCheckpoints"], "readwrite");
      const store = tx.objectStore("thermalCheckpoints");
      const request = store.get("global");
      request.onsuccess = () => {
        const checkpoint = request.result;
        if (!checkpoint) { tx.abort(); reject(new Error("expected Global checkpoint missing")); return; }
        store.put({ ...checkpoint, revision: "not-a-revision" });
      };
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? new Error("checkpoint corruption transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("checkpoint corruption transaction failed"));
    });
    checkpointRaw.close();
    const checkpointVerify = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: dbName + ":checkpoint-corruption",
      createTransactionId: () => "checkpoint-verify-" + crypto.randomUUID(),
    });
    let checkpointRejected = false;
    let checkpointError = "";
    try { await checkpointVerify.loadRecovered(globalScope); }
    catch (error) { checkpointRejected = true; checkpointError = String(error); }
    checkpointVerify.close();

    const legacyDbName = dbName + ":schema-v2-upgrade";
    const legacyOpen = await new Promise((resolve, reject) => {
      const request = indexedDB.open(legacyDbName, 2);
      request.onupgradeneeded = () => {
        const db = request.result;
        db.createObjectStore("thermalHeads", { keyPath: "scopeKey" });
        db.createObjectStore("thermalCheckpoints", { keyPath: "scopeKey" });
        const journal = db.createObjectStore("thermalJournal", { keyPath: ["scopeKey", "sequence"] });
        journal.createIndex("byScope", "scopeKey", { unique: false });
        db.createObjectStore("thermalTransactions", { keyPath: "transactionId" });
        db.createObjectStore("thermalLeases", { keyPath: "key" });
      };
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = legacyOpen.transaction(["thermalHeads", "thermalCheckpoints"], "readwrite");
      const legacySnapshot = makeSnapshot(globalScope, "3");
      tx.objectStore("thermalHeads").put({ scope: globalScope, scopeKey: "global", revision: "0", snapshot: legacySnapshot, lastSequence: "0" });
      tx.objectStore("thermalCheckpoints").put({ scope: globalScope, scopeKey: "global", revision: "0", snapshot: legacySnapshot, checkpointSequence: "0", createdAtUnixMs: 1, appliedEventIds: [], eventCursors: [] });
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? new Error("legacy schema seed aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("legacy schema seed failed"));
    });
    legacyOpen.close();
    const upgradedDb = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: legacyDbName,
      createTransactionId: () => "schema-upgrade-" + crypto.randomUUID(),
    });
    const upgradedLegacyState = await upgradedDb.loadRecovered(globalScope);
    const upgradedQuarantines = await upgradedDb.listQuarantines();
    upgradedDb.close();
    const quarantineDbName = dbName + ":quarantine-registry";
    const quarantineScope = { kind: "regional", regionId: 31 };
    const quarantineDb = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: quarantineDbName,
      createTransactionId: () => "quarantine-" + crypto.randomUUID(),
    });
    await quarantineDb.initialize(quarantineScope, makeSnapshot(quarantineScope, "7"));
    const beforeQuarantine = await quarantineDb.loadRecovered(quarantineScope);
    const firstLease = await quarantineDb.acquireLease("quarantine-writer-a", 5000);
    if (!firstLease) throw new Error("quarantine registry lease acquisition failed");
    const quarantineRecord = {
      schemaVersion: 1,
      scope: quarantineScope,
      reason: "thermalPersistenceRecoveryFailed:revisionChainMismatch",
      detectedAtUnixMs: Date.now(),
    };
    await quarantineDb.putQuarantine(quarantineRecord);
    await quarantineDb.releaseLease();
    quarantineDb.close();

    const quarantineRestart = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName: quarantineDbName,
      createTransactionId: () => "quarantine-restart-" + crypto.randomUUID(),
    });
    const persistedQuarantines = await quarantineRestart.listQuarantines();
    const secondLease = await quarantineRestart.acquireLease("quarantine-writer-b", 5000);
    if (!secondLease) throw new Error("quarantine registry restart lease acquisition failed");
    const staleClearAccepted = await quarantineRestart.clearQuarantine({ ...quarantineRecord, reason: "stale-reason" });
    const stillQuarantined = await quarantineRestart.listQuarantines();
    const matchingClearAccepted = await quarantineRestart.clearQuarantine(quarantineRecord);
    const clearedQuarantines = await quarantineRestart.listQuarantines();
    const afterQuarantine = await quarantineRestart.loadRecovered(quarantineScope);
    await quarantineRestart.releaseLease();
    quarantineRestart.close();

    return {
      injectedAbort,
      afterAbortRevision: afterAbort.revision,
      afterAbortTime: afterAbort.snapshot.accountedAtGameMicros,
      globalRevision: global.revision,
      regionalRejected,
      regionalError,
      regionalRevision,
      checkpointRejected,
      checkpointError,
      upgradedLegacyRevision: upgradedLegacyState.revision,
      upgradedLegacyTime: upgradedLegacyState.snapshot.accountedAtGameMicros,
      upgradedQuarantines,
      persistedQuarantines,
      staleClearAccepted,
      stillQuarantined,
      matchingClearAccepted,
      clearedQuarantines,
      quarantineSourceRevisionBefore: beforeQuarantine.revision,
      quarantineSourceRevisionAfter: afterQuarantine.revision,
      quarantineSourceTimeBefore: beforeQuarantine.snapshot.accountedAtGameMicros,
      quarantineSourceTimeAfter: afterQuarantine.snapshot.accountedAtGameMicros,
    };
  `);
  assert.equal(result.injectedAbort, true, "injected IndexedDB abort was not surfaced");
  assert.equal(result.afterAbortRevision, "0", "partial commit advanced authoritative revision");
  assert.equal(result.afterAbortTime, "0", "partial commit changed authoritative snapshot");
  assert.equal(result.globalRevision, "1", "corrupt Regional data contaminated independent Global recovery");
  assert.equal(result.regionalRejected, true, "corrupt Regional revision chain was accepted");
  assert.match(result.regionalError, /revisionChainMismatch/);
  assert.equal(result.regionalRevision, null, "readRevision exposed a partially recovered Regional state");
  assert.equal(result.checkpointRejected, true, "corrupt checkpoint was accepted");
  assert.match(result.checkpointError, /invalidCheckpoint/);
  assert.equal(result.upgradedLegacyRevision, "0", "v2 to v3 migration changed existing authoritative revision");
  assert.equal(result.upgradedLegacyTime, "3", "v2 to v3 migration changed existing authoritative snapshot");
  assert.equal(result.upgradedQuarantines.length, 0, "v2 to v3 migration did not initialize the new quarantine registry");
  assert.equal(result.persistedQuarantines.length, 1, "quarantine metadata did not survive adapter restart");
  assert.equal(result.persistedQuarantines[0].scope.regionId, 31);
  assert.equal(result.staleClearAccepted, false, "stale quarantine metadata cleared a newer record");
  assert.equal(result.stillQuarantined.length, 1, "failed compare-and-clear removed quarantine metadata");
  assert.equal(result.matchingClearAccepted, true, "matching verified recovery could not clear quarantine");
  assert.equal(result.clearedQuarantines.length, 0, "quarantine metadata remained after successful clear");
  assert.equal(result.quarantineSourceRevisionBefore, result.quarantineSourceRevisionAfter, "quarantine operations changed source revision");
  assert.equal(result.quarantineSourceTimeBefore, result.quarantineSourceTimeAfter, "quarantine operations changed source snapshot");
  console.log("PASS Chromium IndexedDB abort, corruption isolation and durable quarantine registry");
}

async function runEvidenceExportScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence, verifyThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-export";
    const scope = { kind: "regional", regionId: 44 };
    const makeSnapshot = time => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
    const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName,
      createTransactionId: () => "evidence-" + crypto.randomUUID(),
      now: () => 777,
    });
    await adapter.initialize(scope, makeSnapshot("0"));
    await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: makeSnapshot("0"), candidate: makeSnapshot("12"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "12", events: [] },
    });
    const lease = await adapter.acquireLease("evidence-quarantine-writer", 5000);
    if (!lease) throw new Error("could not acquire evidence quarantine lease");
    const quarantine = {
      schemaVersion: 1, scope,
      reason: "thermalPersistenceRecoveryFailed:revisionChainMismatch",
      detectedAtUnixMs: 700,
    };
    await adapter.putQuarantine(quarantine);
    await adapter.releaseLease();

    const readRaw = async () => {
      const database = await new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
      const value = await new Promise((resolve, reject) => {
        const tx = database.transaction(["thermalHeads", "thermalCheckpoints", "thermalJournal", "thermalTransactions", "thermalQuarantines"], "readonly");
        const key = "regional:44";
        const requests = [
          tx.objectStore("thermalHeads").get(key),
          tx.objectStore("thermalCheckpoints").get(key),
          tx.objectStore("thermalJournal").index("byScope").getAll(key),
          tx.objectStore("thermalTransactions").getAll(),
          tx.objectStore("thermalQuarantines").get(key),
        ];
        Promise.all(requests.map(request => new Promise((res, rej) => {
          request.onsuccess = () => res(request.result ?? null);
          request.onerror = () => rej(request.error);
        }))).then(([head, checkpoint, journal, transactions, quarantine]) => {
          resolve({
            head,
            checkpoint,
            journal,
            quarantine,
            transactionIdentities: transactions.filter(record => record.scopeKey === key),
          });
        }, reject);
        tx.onabort = () => reject(tx.error ?? new Error("raw evidence read aborted"));
      });
      database.close();
      return value;
    };
    const before = await readRaw();
    const bundle = await adapter.exportRecoveryEvidence(scope);
    const after = await readRaw();
    const validDigest = await verifyThermalRecoveryEvidence(bundle);
    const tampered = {
      ...bundle,
      records: {
        ...bundle.records,
        head: { ...bundle.records.head, revision: "999" },
      },
    };
    const tamperedAccepted = await verifyThermalRecoveryEvidence(tampered);
    const archiveIndex = await adapter.listRecoveryEvidence(scope);
    if (archiveIndex.length !== 1) throw new Error("durable evidence archive index did not contain exactly one entry");
    const archiveEntry = await adapter.readRecoveryEvidence(archiveIndex[0].evidenceId);
    if (!archiveEntry) throw new Error("durable evidence archive readback returned no bundle");

    // Repeating the exact archive payload with the same ID must be a successful no-op.
    const idempotencyStore = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 778 });
    const originalArchiveRecord = await idempotencyStore.readRecoveryEvidence(archiveIndex[0].evidenceId);
    if (!originalArchiveRecord) throw new Error("original archive record disappeared before idempotency verification");
    const duplicateAccepted = await idempotencyStore.putRecoveryEvidence(originalArchiveRecord, before);

    // Reusing that ID for a different, correctly sealed payload must be rejected explicitly.
    const conflictingBundle = await createThermalRecoveryEvidence(scope, before, 778);
    let conflictingIdRejected = false;
    let conflictingIdCode = null;
    try {
      await idempotencyStore.putRecoveryEvidence({
        ...originalArchiveRecord,
        capturedAtUnixMs: conflictingBundle.exportedAtUnixMs,
        digestHex: conflictingBundle.integrity.digestHex,
        bundle: conflictingBundle,
      }, before);
    } catch (error) {
      conflictingIdRejected = true;
      conflictingIdCode = error?.code ?? null;
    }
    const archiveAfterDuplicate = await idempotencyStore.listRecoveryEvidence(scope);
    const originalAfterDuplicate = await idempotencyStore.readRecoveryEvidence(archiveIndex[0].evidenceId);
    idempotencyStore.close();
    adapter.close();

    // Reopen the same IndexedDB database to prove the archive survives adapter/browser-session recreation.
    const reopened = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName,
      createTransactionId: () => "evidence-restart-" + crypto.randomUUID(),
      now: () => 778,
    });
    const restoredIndex = await reopened.listRecoveryEvidence(scope);
    const restored = restoredIndex.length === 1
      ? await reopened.readRecoveryEvidence(restoredIndex[0].evidenceId)
      : null;
    reopened.close();

    // A concurrent authoritative write after capture must prevent the stale bundle from being archived.
    const concurrencyStore = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 779 });
    const capturedRecords = await concurrencyStore.readEvidence(scope);
    const staleBundle = await createThermalRecoveryEvidence(scope, capturedRecords, 779);

    // Two independent connections racing the same ID and exact payload must both observe idempotent success.
    const identicalRaceId = "concurrent-identical-evidence-id";
    const identicalRaceBundle = await createThermalRecoveryEvidence(scope, capturedRecords, 780);
    const identicalRaceRecord = {
      evidenceId: identicalRaceId, scope,
      capturedAtUnixMs: identicalRaceBundle.exportedAtUnixMs,
      digestHex: identicalRaceBundle.integrity.digestHex,
      bundle: identicalRaceBundle,
    };
    const identicalWriterA = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 780 });
    const identicalWriterB = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 780 });
    const identicalRace = await Promise.all([identicalWriterA, identicalWriterB].map(async writer => {
      try {
        return { accepted: await writer.putRecoveryEvidence(identicalRaceRecord, capturedRecords), code: null };
      } catch (error) {
        return { accepted: false, code: error?.code ?? null };
      }
    }));
    const identicalRaceArchive = await identicalWriterA.readRecoveryEvidence(identicalRaceId);
    const identicalRaceCount = (await identicalWriterA.listRecoveryEvidence(scope))
      .filter(record => record.evidenceId === identicalRaceId).length;
    identicalWriterA.close();
    identicalWriterB.close();

    // Different valid payloads racing for one ID must produce exactly one winner and one typed collision.
    const conflictingRaceId = "concurrent-conflicting-evidence-id";
    const conflictingRaceBundleA = await createThermalRecoveryEvidence(scope, capturedRecords, 781);
    const conflictingRaceBundleB = await createThermalRecoveryEvidence(scope, capturedRecords, 782);
    const conflictingRaceRecords = [conflictingRaceBundleA, conflictingRaceBundleB].map(bundle => ({
      evidenceId: conflictingRaceId, scope,
      capturedAtUnixMs: bundle.exportedAtUnixMs,
      digestHex: bundle.integrity.digestHex,
      bundle,
    }));
    const conflictingWriterA = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 782 });
    const conflictingWriterB = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 782 });
    const conflictingRace = await Promise.all([conflictingWriterA, conflictingWriterB].map(async (writer, index) => {
      try {
        return { accepted: await writer.putRecoveryEvidence(conflictingRaceRecords[index], capturedRecords), code: null };
      } catch (error) {
        return { accepted: false, code: error?.code ?? null };
      }
    }));
    const conflictingRaceArchive = await conflictingWriterA.readRecoveryEvidence(conflictingRaceId);
    const conflictingRaceCount = (await conflictingWriterA.listRecoveryEvidence(scope))
      .filter(record => record.evidenceId === conflictingRaceId).length;
    conflictingWriterA.close();
    conflictingWriterB.close();

    // Abort after the archive add request but before transaction commit; no partial row may survive.
    const abortedEvidenceId = "aborted-archive-must-not-persist";
    const abortedBundle = await createThermalRecoveryEvidence(scope, capturedRecords, 783);
    const abortedRecord = {
      evidenceId: abortedEvidenceId, scope,
      capturedAtUnixMs: abortedBundle.exportedAtUnixMs,
      digestHex: abortedBundle.integrity.digestHex,
      bundle: abortedBundle,
    };
    const abortingStore = await PlanetaryThermalIndexedDbStore.open({
      databaseName, now: () => 783,
      faultInjector: point => point === "evidence.afterArchiveWrite",
    });
    let abortedAccepted = true;
    let abortErrorCode = null;
    try {
      abortedAccepted = await abortingStore.putRecoveryEvidence(abortedRecord, capturedRecords);
    } catch (error) {
      abortedAccepted = false;
      abortErrorCode = error?.code ?? null;
    }
    const abortedReadback = await abortingStore.readRecoveryEvidence(abortedEvidenceId);
    abortingStore.close();
    const abortRecoveryStore = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 784 });
    const abortedAfterReopen = await abortRecoveryStore.readRecoveryEvidence(abortedEvidenceId);
    const abortedArchiveCount = (await abortRecoveryStore.listRecoveryEvidence(scope))
      .filter(record => record.evidenceId === abortedEvidenceId).length;
    const sourceAfterAbort = await abortRecoveryStore.readEvidence(scope);
    const sourcePreservedAfterAbort = JSON.stringify(sourceAfterAbort) === JSON.stringify(capturedRecords);
    // The aborted transaction must release the evidence ID so an ordinary retry can commit cleanly.
    const retryAccepted = await abortRecoveryStore.putRecoveryEvidence(abortedRecord, capturedRecords);
    const retryReadback = await abortRecoveryStore.readRecoveryEvidence(abortedEvidenceId);
    const retryArchiveCount = (await abortRecoveryStore.listRecoveryEvidence(scope))
      .filter(record => record.evidenceId === abortedEvidenceId).length;
    abortRecoveryStore.close();

    const mutationDb = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = mutationDb.transaction(["thermalHeads"], "readwrite");
      const store = tx.objectStore("thermalHeads");
      const request = store.get("regional:44");
      request.onsuccess = () => store.put({ ...request.result, revision: "999" });
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error ?? new Error("concurrent mutation transaction aborted"));
      tx.onerror = () => reject(tx.error ?? new Error("concurrent mutation transaction failed"));
    });
    mutationDb.close();
    let staleAccepted = true;
    let staleConflictCode = null;
    try {
      staleAccepted = await concurrencyStore.putRecoveryEvidence({
        evidenceId: "stale-snapshot-must-not-archive",
        scope,
        capturedAtUnixMs: staleBundle.exportedAtUnixMs,
        digestHex: staleBundle.integrity.digestHex,
        bundle: staleBundle,
      }, capturedRecords);
    } catch (error) {
      staleAccepted = false;
      staleConflictCode = error?.code ?? null;
    }
    const staleArchive = await concurrencyStore.readRecoveryEvidence("stale-snapshot-must-not-archive");
    concurrencyStore.close();

    const output = {
      staleAccepted,
      staleConflictCode,
      staleArchivePresent: staleArchive !== null,
      identicalRace,
      identicalRaceCount,
      identicalRaceDigest: identicalRaceArchive?.digestHex ?? null,
      identicalExpectedDigest: identicalRaceBundle.integrity.digestHex,
      conflictingRace,
      conflictingRaceCount,
      conflictingRaceDigest: conflictingRaceArchive?.digestHex ?? null,
      conflictingExpectedDigests: conflictingRaceRecords.map(record => record.digestHex),
      abortedAccepted,
      abortErrorCode,
      abortedReadbackPresent: abortedReadback !== null,
      abortedAfterReopenPresent: abortedAfterReopen !== null,
      abortedArchiveCount,
      sourcePreservedAfterAbort,
      retryAccepted,
      retryDigest: retryReadback?.digestHex ?? null,
      retryExpectedDigest: abortedRecord.digestHex,
      retryArchiveCount,
      validDigest,
      tamperedAccepted,
      before,
      exported: bundle.records,
      after,
      exportedAt: bundle.exportedAtUnixMs,
      digest: bundle.integrity.digestHex,
      archiveCount: archiveIndex.length,
      archiveDigest: archiveEntry.integrity.digestHex,
      duplicateAccepted,
      conflictingIdRejected,
      conflictingIdCode,
      archiveCountAfterDuplicate: archiveAfterDuplicate.length,
      originalDigestAfterDuplicate: originalAfterDuplicate?.digestHex ?? null,
      restartArchiveCount: restoredIndex.length,
      restartDigest: restored?.integrity.digestHex ?? null,
    };
    return output;
  `);
  assert.equal(result.staleAccepted, false, "stale evidence snapshot was archived after a concurrent source mutation");
  assert.equal(result.staleConflictCode, "evidenceSnapshotConflict", "stale evidence conflict was not classified");
  assert.equal(result.staleArchivePresent, false, "conflicted evidence archive entry was persisted");
  assert.deepEqual(result.identicalRace, [
    { accepted: true, code: null }, { accepted: true, code: null },
  ], "concurrent identical archive writes did not both resolve as idempotent success");
  assert.equal(result.identicalRaceCount, 1, "concurrent identical writes created duplicate archive rows");
  assert.equal(result.identicalRaceDigest, result.identicalExpectedDigest, "concurrent identical write changed the stored payload");
  assert.equal(result.conflictingRace.filter(result => result.accepted).length, 1,
    "concurrent conflicting writes did not produce exactly one winner");
  assert.equal(result.conflictingRace.filter(result => result.code === "evidenceIdConflict").length, 1,
    "losing concurrent conflicting write did not return evidenceIdConflict");
  assert.equal(result.conflictingRaceCount, 1, "concurrent conflicting writes created multiple archive rows");
  assert.ok(result.conflictingExpectedDigests.includes(result.conflictingRaceDigest),
    "stored concurrent winner does not match either submitted payload");
  assert.equal(result.abortedAccepted, false, "fault-injected evidence transaction unexpectedly committed");
  assert.equal(result.abortErrorCode, "transactionFailed", "aborted archive transaction was not classified");
  assert.equal(result.abortedReadbackPresent, false, "aborted archive row remained visible on the original connection");
  assert.equal(result.abortedAfterReopenPresent, false, "aborted archive row survived database reopen");
  assert.equal(result.abortedArchiveCount, 0, "aborted archive transaction left a partial durable row");
  assert.equal(result.sourcePreservedAfterAbort, true, "aborted archive transaction mutated authoritative source records");
  assert.equal(result.retryAccepted, true, "archive retry failed after the aborted transaction released its ID");
  assert.equal(result.retryDigest, result.retryExpectedDigest, "successful retry did not persist the original evidence payload");
  assert.equal(result.retryArchiveCount, 1, "successful retry did not create exactly one durable archive row");
  assert.equal(result.validDigest, true, "SHA-256 evidence digest did not verify");
  assert.equal(result.tamperedAccepted, false, "tampered evidence bundle passed SHA-256 verification");
  assert.deepEqual(result.exported, result.before, "export did not preserve raw IndexedDB records");
  assert.deepEqual(result.after, result.before, "evidence export changed IndexedDB source records");
  assert.equal(result.exported.quarantine.scope.regionId, 44, "Regional quarantine metadata missing from evidence");
  assert.equal(result.exported.head.scopeKey, "regional:44", "raw IndexedDB storage metadata was stripped");
  assert.equal(result.digest.length, 64);
  assert.equal(result.exportedAt, 777);
  assert.equal(result.archiveCount, 1, "evidence archive did not contain the newly exported bundle");
  assert.equal(result.archiveDigest, result.digest, "durable archive readback changed the evidence digest");
  assert.equal(result.duplicateAccepted, true, "repeating the exact archive payload was not idempotently accepted");
  assert.equal(result.conflictingIdRejected, true, "reusing an evidence ID for a different payload was accepted");
  assert.equal(result.conflictingIdCode, "evidenceIdConflict", "evidence ID collision was not classified");
  assert.equal(result.archiveCountAfterDuplicate, 1, "idempotent retry created a duplicate archive row");
  assert.equal(result.originalDigestAfterDuplicate, result.digest, "ID collision overwrote the original archived payload");
  assert.equal(result.restartArchiveCount, 1, "evidence archive did not survive adapter restart");
  assert.equal(result.restartDigest, result.digest, "reopened IndexedDB returned a different evidence payload");
  console.log("PASS Chromium raw evidence export, SHA-256 integrity and IndexedDB immutability");
}


async function runEvidenceRetentionAbortScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-abort";
    const scope = { kind: "global" };
    const makeSnapshot = time => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
    const seed = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    if (!await seed.initialize(scope, makeSnapshot("0"))) throw new Error("retention scope initialization failed");
    const raw = await seed.readEvidence(scope);
    const oldBundle = await createThermalRecoveryEvidence(scope, raw, 10);
    const newBundle = await createThermalRecoveryEvidence(scope, raw, 20);
    for (const [evidenceId, bundle] of [["retention-old", oldBundle], ["retention-new", newBundle]]) {
      const accepted = await seed.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: bundle.exportedAtUnixMs,
        digestHex: bundle.integrity.digestHex, bundle,
      }, raw);
      if (!accepted) throw new Error("retention seed archive rejected: " + evidenceId);
    }
    seed.close();

    const policy = {
      maxEntries: 1, maxBytes: 1024 * 1024, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 10,
    };
    const aborting = await PlanetaryThermalIndexedDbStore.open({
      databaseName, faultInjector: point => point === "retention.afterFirstDelete",
    });
    let rejected = false;
    let errorCode = null;
    try { await aborting.pruneRecoveryEvidence(policy); }
    catch (error) { rejected = true; errorCode = error?.code ?? null; }
    aborting.close();

    const reopened = await PlanetaryThermalIndexedDbStore.open({ databaseName });
    const afterAbort = await reopened.listRecoveryEvidence(scope);
    const oldAfterAbort = await reopened.readRecoveryEvidence("retention-old");
    const newAfterAbort = await reopened.readRecoveryEvidence("retention-new");
    reopened.close();
    return {
      rejected, errorCode, count: afterAbort.length,
      oldPresent: oldAfterAbort !== null, newPresent: newAfterAbort !== null,
      ids: afterAbort.map(record => record.evidenceId).sort(),
    };
  `);
  assert.equal(result.rejected, true, "injected retention transaction abort was not surfaced");
  assert.equal(result.errorCode, "transactionFailed");
  assert.equal(result.count, 2, "partial archive deletion survived an aborted retention transaction");
  assert.equal(result.oldPresent, true, "old evidence was deleted despite transaction abort");
  assert.equal(result.newPresent, true, "newest evidence was lost during transaction abort");
  assert.deepEqual(result.ids, ["retention-new", "retention-old"]);
  console.log("PASS Chromium evidence retention deletion abort is atomic across reopen");
}

async function runEvidenceRetentionPolicyScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-policy";
    const scopes = [
      { kind: "global" },
      { kind: "regional", regionId: 701 },
      { kind: "regional", regionId: 702 },
    ];
    const seed = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    for (const scope of scopes) {
      if (!await seed.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] })) {
        throw new Error("retention policy scope initialization failed");
      }
      const raw = await seed.readEvidence(scope);
      for (const [suffix, timestamp] of [["old", 10], ["new", 20]]) {
        const bundle = await createThermalRecoveryEvidence(scope, raw, timestamp);
        const accepted = await seed.putRecoveryEvidence({
          evidenceId: (scope.kind === "global" ? "global" : "regional-" + scope.regionId) + "-" + suffix,
          scope, capturedAtUnixMs: bundle.exportedAtUnixMs,
          digestHex: bundle.integrity.digestHex, bundle,
        }, raw);
        if (!accepted) throw new Error("retention policy archive seed rejected");
      }
    }
    const quarantineLease = await seed.acquireLease("retention-policy-seeder", 5000);
    if (!quarantineLease) throw new Error("retention policy quarantine lease acquisition failed");
    await seed.putQuarantine({
      schemaVersion: 1,
      scope: { kind: "regional", regionId: 701 },
      reason: "retention-policy-protection-test",
      detectedAtUnixMs: 30,
    }, quarantineLease);
    await seed.releaseLease(quarantineLease);
    seed.close();

    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName });
    const report = await store.pruneRecoveryEvidence({
      maxEntries: 4, maxBytes: 1024 * 1024, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 1,
    });
    const all = await store.listRecoveryEvidence();
    const regionalPinned = await store.listRecoveryEvidence({ kind: "regional", regionId: 701 });
    const regionalUnpinned = await store.listRecoveryEvidence({ kind: "regional", regionId: 702 });
    const global = await store.listRecoveryEvidence({ kind: "global" });
    store.close();
    return {
      report,
      allIds: all.map(record => record.evidenceId).sort(),
      pinnedIds: regionalPinned.map(record => record.evidenceId).sort(),
      unpinnedIds: regionalUnpinned.map(record => record.evidenceId).sort(),
      globalIds: global.map(record => record.evidenceId).sort(),
    };
  `);
  assert.deepEqual(result.report.deletedEvidenceIds, ["global-old"], "retention did not choose the oldest eligible entry deterministically");
  assert.equal(result.report.examinedEntries, 6);
  assert.equal(result.report.remainingEntries, 5);
  assert.equal(result.report.overBudget, true, "bounded deletion should report remaining over-budget state");
  assert.deepEqual(result.pinnedIds, ["regional-701-new", "regional-701-old"], "quarantined scope evidence was pruned");
  assert.deepEqual(result.unpinnedIds, ["regional-702-new", "regional-702-old"], "bounded deletion unexpectedly removed more than one entry or lost Regional evidence");
  assert.deepEqual(result.globalIds, ["global-new"], "newest global evidence was not retained");
  assert.deepEqual(result.allIds, ["global-new", "regional-701-new", "regional-701-old", "regional-702-new", "regional-702-old"]);
  console.log("PASS Chromium evidence retention quarantine protection, per-scope minimum and bounded pruning");
}


async function runEvidenceRetentionPerScopeMinimumScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-per-scope-minimum";
    const scopes = [
      { kind: "regional", regionId: 821 },
      { kind: "regional", regionId: 822 },
    ];
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    for (const scope of scopes) {
      await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
      const raw = await store.readEvidence(scope);
      for (const [suffix, timestamp] of [["old", 10], ["middle", 20], ["new", 30]]) {
        const bundle = await createThermalRecoveryEvidence(scope, raw, timestamp);
        const evidenceId = "retained-" + scope.regionId + "-" + suffix;
        const accepted = await store.putRecoveryEvidence({
          evidenceId, scope, capturedAtUnixMs: timestamp,
          digestHex: bundle.integrity.digestHex, bundle,
        }, raw);
        if (!accepted) throw new Error("per-scope minimum archive seed rejected: " + evidenceId);
      }
    }
    const report = await store.pruneRecoveryEvidence({
      maxEntries: 4, maxBytes: 1024 * 1024, minRetainedPerScope: 2,
      olderThanUnixMs: 100, maxDeletesPerRun: 2,
    });
    const remaining = {};
    for (const scope of scopes) {
      remaining[scope.regionId] = (await store.listRecoveryEvidence(scope))
        .map(record => record.evidenceId).sort();
    }
    store.close();
    return { report, remaining };
  `);
  assert.deepEqual(result.report.deletedEvidenceIds, [
    "retained-821-old", "retained-822-old",
  ], "retention did not prune only the oldest entry from each scope");
  assert.equal(result.report.examinedEntries, 6);
  assert.equal(result.report.remainingEntries, 4);
  assert.equal(result.report.overBudget, false,
    "retention reported over-budget after preserving the configured per-scope minimum");
  assert.deepEqual(result.remaining[821], [
    "retained-821-middle", "retained-821-new",
  ]);
  assert.deepEqual(result.remaining[822], [
    "retained-822-middle", "retained-822-new",
  ]);
  console.log("PASS Chromium evidence retention preserves the configured minimum independently for every scope");
}


async function runEvidenceRetentionBoundedContinuationScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-bounded-continuation";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const raw = await store.readEvidence(scope);
    for (const [suffix, timestamp] of [["oldest", 10], ["older", 20], ["newer", 30], ["newest", 40]]) {
      const bundle = await createThermalRecoveryEvidence(scope, raw, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId: "continuation-" + suffix, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, raw);
      if (!accepted) throw new Error("bounded continuation archive seed rejected: " + suffix);
    }
    const policy = {
      maxEntries: 1, maxBytes: 1024 * 1024, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 1,
    };
    const runs = [];
    for (let index = 0; index < 3; index++) {
      const report = await store.pruneRecoveryEvidence(policy);
      const ids = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
      runs.push({ deleted: report.deletedEvidenceIds, remaining: report.remainingEntries, overBudget: report.overBudget, ids });
    }
    store.close();
    return { runs };
  `);
  assert.deepEqual(result.runs.map(run => run.deleted), [
    ["continuation-oldest"], ["continuation-older"], ["continuation-newer"],
  ], "successive retention runs did not continue oldest-first within the per-run deletion bound");
  assert.deepEqual(result.runs.map(run => run.remaining), [3, 2, 1]);
  assert.deepEqual(result.runs.map(run => run.overBudget), [true, true, false],
    "retention over-budget status did not converge as bounded cleanup progressed");
  assert.deepEqual(result.runs[2]?.ids, ["continuation-newest"],
    "bounded cleanup did not preserve the newest per-scope evidence after continuation");
  console.log("PASS Chromium evidence retention resumes bounded oldest-first pruning across runs");
}


async function runEvidenceRetentionAgeThresholdScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-age-threshold";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const raw = await store.readEvidence(scope);
    for (const [suffix, timestamp] of [["older", 10], ["at-cutoff", 20], ["newer", 30]]) {
      const bundle = await createThermalRecoveryEvidence(scope, raw, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId: "age-threshold-" + suffix, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, raw);
      if (!accepted) throw new Error("age threshold archive seed rejected: " + suffix);
    }
    const firstReport = await store.pruneRecoveryEvidence({
      maxEntries: 1, maxBytes: 1024 * 1024, minRetainedPerScope: 1,
      olderThanUnixMs: 20, maxDeletesPerRun: 3,
    });
    const firstIds = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
    const secondReport = await store.pruneRecoveryEvidence({
      maxEntries: 1, maxBytes: 1024 * 1024, minRetainedPerScope: 1,
      olderThanUnixMs: 21, maxDeletesPerRun: 3,
    });
    const secondIds = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
    store.close();
    return {
      first: { deleted: firstReport.deletedEvidenceIds, remaining: firstReport.remainingEntries, overBudget: firstReport.overBudget, ids: firstIds },
      second: { deleted: secondReport.deletedEvidenceIds, remaining: secondReport.remainingEntries, overBudget: secondReport.overBudget, ids: secondIds },
    };
  `);
  assert.deepEqual(result.first.deleted, ["age-threshold-older"],
    "retention did not exclude an entry whose timestamp equals the exclusive age cutoff");
  assert.equal(result.first.remaining, 2);
  assert.equal(result.first.overBudget, true,
    "retention failed to report over-budget while the age cutoff blocked further deletion");
  assert.deepEqual(result.first.ids, ["age-threshold-at-cutoff", "age-threshold-newer"]);
  assert.deepEqual(result.second.deleted, ["age-threshold-at-cutoff"],
    "retention did not make the boundary entry eligible after the cutoff advanced");
  assert.equal(result.second.remaining, 1);
  assert.equal(result.second.overBudget, false);
  assert.deepEqual(result.second.ids, ["age-threshold-newer"],
    "age-gated cleanup failed to preserve the newest evidence");
  console.log("PASS Chromium evidence retention enforces the exclusive age threshold across runs");
}


async function runEvidenceRetentionTimestampTieBreakScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-timestamp-ties";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const raw = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [
      ["tie-old-alpha", 10], ["tie-old-zeta", 10],
      ["tie-new-alpha", 30], ["tie-new-zeta", 30],
    ]) {
      const bundle = await createThermalRecoveryEvidence(scope, raw, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, raw);
      if (!accepted) throw new Error("timestamp tie-break archive seed rejected: " + evidenceId);
    }
    const policy = {
      maxEntries: 2, maxBytes: 1024 * 1024, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 1,
    };
    const first = await store.pruneRecoveryEvidence(policy);
    const afterFirst = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
    const second = await store.pruneRecoveryEvidence(policy);
    const afterSecond = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
    store.close();
    return {
      first: { deleted: first.deletedEvidenceIds, remaining: first.remainingEntries, overBudget: first.overBudget, ids: afterFirst },
      second: { deleted: second.deletedEvidenceIds, remaining: second.remainingEntries, overBudget: second.overBudget, ids: afterSecond },
    };
  `);
  assert.deepEqual(result.first.deleted, ["tie-old-alpha"],
    "equal-age candidates were not ordered by ascending evidence id");
  assert.equal(result.first.remaining, 3);
  assert.equal(result.first.overBudget, true);
  assert.deepEqual(result.first.ids, ["tie-new-alpha", "tie-new-zeta", "tie-old-zeta"]);
  assert.deepEqual(result.second.deleted, ["tie-old-zeta"],
    "the next equal-age candidate was not selected deterministically on continuation");
  assert.equal(result.second.remaining, 2);
  assert.equal(result.second.overBudget, false);
  assert.deepEqual(result.second.ids, ["tie-new-alpha", "tie-new-zeta"],
    "equal-timestamp newest-entry protection did not retain the lexicographically greatest evidence id");
  console.log("PASS Chromium evidence retention uses deterministic evidence-id tie-breaks");
}


async function runEvidenceRetentionByteBudgetScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-byte-budget";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const raw = await store.readEvidence(scope);
    for (const [suffix, timestamp] of [["old", 10], ["middle", 20], ["new", 30]]) {
      const bundle = await createThermalRecoveryEvidence(scope, raw, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId: "byte-budget-" + suffix, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, raw);
      if (!accepted) throw new Error("byte budget archive seed rejected");
    }
    const report = await store.pruneRecoveryEvidence({
      maxEntries: 10, maxBytes: 1, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 2,
    });
    const ids = (await store.listRecoveryEvidence()).map(record => record.evidenceId).sort();
    store.close();
    return { report, ids };
  `);
  assert.deepEqual(result.report.deletedEvidenceIds, ["byte-budget-old", "byte-budget-middle"],
    "byte budget did not prune eligible entries in deterministic oldest-first order");
  assert.equal(result.report.examinedEntries, 3);
  assert.equal(result.report.remainingEntries, 1);
  assert.ok(result.report.estimatedBytesAfter < result.report.estimatedBytesBefore,
    "byte budget pruning did not reduce the estimated archive size");
  assert.equal(result.report.overBudget, true,
    "retention should report over-budget when the protected per-scope minimum alone exceeds the byte budget");
  assert.deepEqual(result.ids, ["byte-budget-new"],
    "byte budget pruning did not preserve the newest per-scope evidence");
  console.log("PASS Chromium evidence retention byte budget, deterministic pruning and protected minimum");
}


async function runEvidenceRetentionCombinedBudgetsScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-combined-budgets";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [suffix, timestamp] of [["oldest", 10], ["older", 20], ["newer", 30], ["newest", 40]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId: "combined-budget-" + suffix, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("combined budget archive seed rejected: " + suffix);
    }
    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const sizes = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => ({
        id: record.evidenceId,
        bytes: new TextEncoder().encode(JSON.stringify(record)).byteLength,
      })));
      request.onerror = () => reject(request.error);
    });
    raw.close();
    const byId = new Map(sizes.map(entry => [entry.id, entry.bytes]));
    const maxBytes = byId.get("combined-budget-newer") + byId.get("combined-budget-newest");
    const report = await store.pruneRecoveryEvidence({
      maxEntries: 2, maxBytes, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 3,
    });
    const remaining = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
    store.close();
    return { sizes, maxBytes, report, remaining };
  `);
  assert.deepEqual(result.report.deletedEvidenceIds, [
    "combined-budget-oldest", "combined-budget-older",
  ], "combined entry and byte limits did not prune the two oldest eligible records");
  assert.equal(result.report.examinedEntries, 4);
  assert.equal(result.report.remainingEntries, 2);
  assert.equal(result.report.estimatedBytesAfter, result.maxBytes,
    "combined retention did not stop at the exact byte budget");
  assert.equal(result.report.overBudget, false);
  assert.deepEqual(result.remaining, ["combined-budget-newer", "combined-budget-newest"]);
  console.log("PASS Chromium evidence retention satisfies entry-count and byte budgets together");
}


async function runEvidenceRetentionByteBudgetBoundaryScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-byte-boundary";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["byte-boundary-old", 10], ["byte-boundary-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("byte boundary archive seed rejected: " + evidenceId);
    }
    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const sizes = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => ({
        id: record.evidenceId,
        bytes: new TextEncoder().encode(JSON.stringify(record)).byteLength,
      })));
      request.onerror = () => reject(request.error);
    });
    raw.close();
    const totalBytes = sizes.reduce((sum, entry) => sum + entry.bytes, 0);
    const exact = await store.pruneRecoveryEvidence({
      maxEntries: 10, maxBytes: totalBytes, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 2,
    });
    const exactIds = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
    const below = await store.pruneRecoveryEvidence({
      maxEntries: 10, maxBytes: totalBytes - 1, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 2,
    });
    const belowIds = (await store.listRecoveryEvidence(scope)).map(record => record.evidenceId).sort();
    store.close();
    return { sizes, totalBytes, exact, exactIds, below, belowIds };
  `);
  assert.equal(result.exact.estimatedBytesBefore, result.totalBytes);
  assert.equal(result.exact.estimatedBytesAfter, result.totalBytes);
  assert.deepEqual(result.exact.deletedEvidenceIds, [],
    "retention deleted evidence when archive size exactly equaled the byte budget");
  assert.equal(result.exact.overBudget, false);
  assert.deepEqual(result.exactIds, ["byte-boundary-new", "byte-boundary-old"]);
  assert.deepEqual(result.below.deletedEvidenceIds, ["byte-boundary-old"],
    "one-byte budget reduction did not prune the oldest eligible evidence");
  assert.equal(result.below.remainingEntries, 1);
  assert.equal(result.below.estimatedBytesAfter, result.sizes.find(entry => entry.id === "byte-boundary-new").bytes);
  assert.equal(result.below.overBudget, false);
  assert.deepEqual(result.belowIds, ["byte-boundary-new"]);
  console.log("PASS Chromium evidence retention honors exact and one-byte-below archive budgets");
}


async function runEvidenceRetentionPolicyValidationScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-policy-validation";
    const scope = { kind: "global" };
    const seed = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 100 });
    await seed.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const raw = await seed.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["validation-old", 10], ["validation-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, raw, timestamp);
      const accepted = await seed.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, raw);
      if (!accepted) throw new Error("policy validation archive seed rejected");
    }
    seed.close();

    const invalidPolicies = [
      null,
      undefined,
      "invalid",
      7,
      [],
      { maxEntries: 0 },
      { maxBytes: 0 },
      { minRetainedPerScope: 0 },
      { minRetainedPerScope: 1001 },
      { olderThanUnixMs: -1 },
      { maxDeletesPerRun: 0 },
      { maxDeletesPerRun: 1001 },
      { maxEntries: Number.MAX_SAFE_INTEGER + 1 },
      { maxBytes: 1.5 },
    ];
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName });
    const outcomes = [];
    for (const invalid of invalidPolicies) {
      let rejected = false;
      let errorCode = null;
      try { await store.pruneRecoveryEvidence(invalid); }
      catch (error) { rejected = true; errorCode = error?.code ?? null; }
      outcomes.push({ rejected, errorCode });
    }
    const remaining = await store.listRecoveryEvidence(scope);
    store.close();
    return {
      outcomes,
      remainingIds: remaining.map(record => record.evidenceId).sort(),
    };
  `);
  assert.equal(result.outcomes.length, 14);
  for (const [index, outcome] of result.outcomes.entries()) {
    assert.equal(outcome.rejected, true, "invalid retention policy " + index + " was accepted");
    assert.equal(outcome.errorCode, "invalidInput",
      "invalid retention policy " + index + " returned the wrong error classification");
  }
  assert.deepEqual(result.remainingIds, ["validation-new", "validation-old"],
    "invalid retention policy mutated the durable evidence archive");
  console.log("PASS Chromium evidence retention rejects invalid policies without archive mutation");
}


async function runEvidenceRetentionConcurrentMutationScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-concurrent-mutation";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 200 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["retention-race-old", 10], ["retention-race-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("concurrent mutation scenario archive seed rejected");
    }

    const originalList = store.listRecoveryEvidence.bind(store);
    store.listRecoveryEvidence = async (...args) => {
      const verified = await originalList(...args);
      const raw = await new Promise((resolve, reject) => {
        const request = indexedDB.open(databaseName);
        request.onerror = () => reject(request.error);
        request.onsuccess = () => resolve(request.result);
      });
      await new Promise((resolve, reject) => {
        const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
        const archive = tx.objectStore("thermalRecoveryEvidence");
        const request = archive.get("retention-race-old");
        request.onsuccess = () => {
          const entry = request.result;
          const forgedDigest = "f".repeat(64);
          entry.digestHex = forgedDigest;
          entry.bundle.integrity.digestHex = forgedDigest;
          archive.put(entry);
        };
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("concurrent archive mutation failed"));
      });
      raw.close();
      return verified;
    };

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1024 * 1024, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 1,
      });
    } catch (error) {
      rejection = { message: error.message, code: error.code ?? null };
    }

    const verifyDb = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const ids = await new Promise((resolve, reject) => {
      const tx = verifyDb.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(entry => entry.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    verifyDb.close();
    store.close();
    return { rejection, ids };
  `);
  assert.equal(result.rejection?.message, "Recovery evidence archive changed during retention preflight",
    "retention did not reject an archive mutation between verification and deletion");
  assert.deepEqual(result.ids, ["retention-race-new", "retention-race-old"],
    "retention deleted evidence after detecting a concurrent archive mutation");
  console.log("PASS Chromium evidence retention detects concurrent archive mutation and preserves all entries");
}


async function runEvidenceRetentionQuarantineSnapshotScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-quarantine-snapshot";
    const scope = { kind: "regional", regionId: 811 };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 200 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["quarantine-race-old", 10], ["quarantine-race-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("quarantine snapshot archive seed rejected");
    }

    const originalList = store.listRecoveryEvidence.bind(store);
    let quarantineInserted = false;
    store.listRecoveryEvidence = async (...args) => {
      const verified = await originalList(...args);
      if (!quarantineInserted) {
        const writer = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 200 });
        const lease = await writer.acquireLease("retention-quarantine-race-writer", 5000);
        if (!lease) throw new Error("quarantine snapshot writer lease acquisition failed");
        await writer.putQuarantine({
          schemaVersion: 1,
          scope,
          reason: "retention-quarantine-snapshot-race",
          detectedAtUnixMs: 150,
        }, lease);
        await writer.releaseLease(lease);
        writer.close();
        quarantineInserted = true;
      }
      return verified;
    };

    const report = await store.pruneRecoveryEvidence({
      maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 2,
    });
    const remaining = await store.listRecoveryEvidence(scope);
    const quarantines = await store.listQuarantines();
    store.close();
    return {
      report,
      remainingIds: remaining.map(record => record.evidenceId).sort(),
      quarantineCount: quarantines.length,
      quarantineReason: quarantines[0]?.reason ?? null,
    };
  `);
  assert.deepEqual(result.report.deletedEvidenceIds, [],
    "retention deleted evidence from a scope quarantined after archive verification");
  assert.deepEqual(result.remainingIds, ["quarantine-race-new", "quarantine-race-old"],
    "retention failed to preserve every entry in a newly quarantined scope");
  assert.deepEqual(result.report.protectedQuarantinedScopes, ["regional:811"],
    "retention report did not include the quarantine inserted during preflight");
  assert.equal(result.report.overBudget, true,
    "retention did not report the protected quarantined scope remaining over budget");
  assert.equal(result.quarantineCount, 1);
  assert.equal(result.quarantineReason, "retention-quarantine-snapshot-race");
  console.log("PASS Chromium evidence retention observes quarantine inserted after archive verification");
}


async function runEvidenceRetentionRejectsMalformedQuarantineScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-malformed-quarantine";
    const scope = { kind: "regional", regionId: 812 };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 300 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["malformed-quarantine-old", 10], ["malformed-quarantine-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("malformed quarantine archive seed rejected");
    }
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const malformed = [
      { schemaVersion: 2, scope, reason: "bad-version", detectedAtUnixMs: 1, scopeKey: "regional:812" },
      { schemaVersion: 1, scope, reason: "   ", detectedAtUnixMs: 1, scopeKey: "regional:812" },
      { schemaVersion: 1, scope, reason: "bad-time", detectedAtUnixMs: -1, scopeKey: "regional:812" },
      { schemaVersion: 1, scope, reason: "unsafe-time", detectedAtUnixMs: Number.MAX_SAFE_INTEGER + 1, scopeKey: "regional:812" },
      { schemaVersion: 1, scope, reason: "bad-key", detectedAtUnixMs: 1, scopeKey: "regional:813" },
      { schemaVersion: 1, scope: { kind: "regional", regionId: -1 }, reason: "negative-region", detectedAtUnixMs: 1, scopeKey: "regional:-1" },
      { schemaVersion: 1, scope: { kind: "regional", regionId: 812.5 }, reason: "fractional-region", detectedAtUnixMs: 1, scopeKey: "regional:812.5" },
    ];
    const outcomes = [];
    for (const record of malformed) {
      await new Promise((resolve, reject) => {
        const tx = db.transaction(["thermalQuarantines"], "readwrite");
        tx.objectStore("thermalQuarantines").put(record);
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("malformed quarantine fixture write aborted"));
      });
      try {
        await store.pruneRecoveryEvidence({
          maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
          olderThanUnixMs: 100, maxDeletesPerRun: 2,
        });
        outcomes.push("accepted");
      } catch (error) {
        outcomes.push(error.code ?? error.message);
      }
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = db.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(entry => entry.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    db.close();
    store.close();
    return { outcomes, remaining };
  `);
  assert.deepEqual(result.outcomes, ["invalidInput", "invalidInput", "invalidInput", "invalidInput", "invalidInput", "invalidInput", "invalidInput"],
    "retention accepted malformed quarantine metadata that listQuarantines rejects");
  assert.deepEqual(result.remaining, ["malformed-quarantine-new", "malformed-quarantine-old"],
    "retention deleted evidence after encountering malformed quarantine metadata");
  console.log("PASS Chromium evidence retention rejects malformed durable quarantine records atomically");
}


async function runEvidenceRetentionRejectsMalformedArchiveScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-malformed-archive";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 500 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["malformed-archive-old", 10], ["malformed-archive-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("malformed archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const request = tx.objectStore("thermalRecoveryEvidence").get("malformed-archive-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before corruption"));
          return;
        }
        tx.objectStore("thermalRecoveryEvidence").put({
          ...request.result,
          scope: { kind: "regional", regionId: -1 },
          scopeKey: "regional:-1",
        });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("archive corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const archive = tx.objectStore("thermalRecoveryEvidence");
      const oldRequest = archive.get("malformed-archive-old");
      const newRequest = archive.get("malformed-archive-new");
      let ready = 0;
      const finish = () => {
        ready++;
        if (ready !== 2) return;
        archive.put({ ...oldRequest.result, scope, scopeKey: "global" });
        archive.put({ ...newRequest.result, scopeKey: null });
      };
      oldRequest.onsuccess = finish;
      newRequest.onsuccess = finish;
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("archive key corruption fixture aborted"));
    });
    let keyRejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      keyRejection = { code: error.code ?? null, message: error.message };
    }
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const archive = tx.objectStore("thermalRecoveryEvidence");
      const request = archive.get("malformed-archive-new");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before scope-key mismatch"));
          return;
        }
        archive.put({ ...request.result, scopeKey: "regional:999" });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("archive scope-key mismatch fixture aborted"));
    });
    let mismatchRejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      mismatchRejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, keyRejection, mismatchRejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention did not reject malformed archive metadata during verification");
  assert.equal(result.keyRejection?.code, "invalidInput",
    "retention did not reject a non-string archive scope key");
  assert.equal(result.mismatchRejection?.code, "invalidInput",
    "retention did not reject an archive scope key that mismatches its scope");
  assert.deepEqual(result.remaining, ["malformed-archive-new", "malformed-archive-old"],
    "retention deleted archive evidence after detecting malformed archive metadata or scope key");
  console.log("PASS Chromium evidence retention rejects malformed archive metadata without deleting evidence");
}


async function runEvidenceRetentionRejectsMismatchedBundleScopeScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-mismatched-bundle-scope";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 550 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["bundle-scope-old", 10], ["bundle-scope-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("bundle-scope archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("bundle-scope-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before bundle scope corruption"));
          return;
        }
        objectStore.put({
          ...request.result,
          bundle: { ...request.result.bundle, scope: { kind: "regional", regionId: 999 } },
        });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("bundle scope corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted an archive whose bundle scope disagreed with its archive scope");
  assert.deepEqual(result.remaining, ["bundle-scope-new", "bundle-scope-old"],
    "retention deleted evidence after detecting a mismatched bundle scope");
  console.log("PASS Chromium evidence retention rejects mismatched archive/bundle scopes without deleting evidence");
}


async function runEvidenceRetentionRejectsBlankEvidenceIdScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-blank-evidence-id";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 575 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["blank-id-old", 10], ["blank-id-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("blank-id archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("blank-id-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before evidence ID corruption"));
          return;
        }
        objectStore.delete("blank-id-old");
        objectStore.put({ ...request.result, evidenceId: "   " });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("evidence ID corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted an archive record with a blank evidence ID");
  assert.deepEqual(result.remaining, ["   ", "blank-id-new"],
    "retention deleted evidence after detecting a blank evidence ID");
  console.log("PASS Chromium evidence retention rejects blank archive evidence IDs without deleting evidence");
}


async function runEvidenceRetentionRejectsOverlongEvidenceIdScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-overlong-evidence-id";
    const scope = { kind: "global" };
    const overlongEvidenceId = "x".repeat(257);
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 575 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["overlong-id-old", 10], ["overlong-id-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("overlong-id archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("overlong-id-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before evidence ID corruption"));
          return;
        }
        objectStore.delete("overlong-id-old");
        objectStore.put({ ...request.result, evidenceId: overlongEvidenceId });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("evidence ID corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted an archive record with an overlong evidence ID");
  assert.deepEqual(result.remaining, ["overlong-id-new", "x".repeat(257)],
    "retention deleted evidence after detecting an overlong evidence ID");
  console.log("PASS Chromium evidence retention rejects overlong archive evidence IDs without deleting evidence");
}


async function runEvidenceRetentionRejectsTamperedPayloadScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence, verifyThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-tampered-payload";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 600 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["tampered-payload-old", 10], ["tampered-payload-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("tampered payload archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    const originalDigest = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").get("tampered-payload-old");
      request.onsuccess = () => resolve(request.result?.digestHex ?? null);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const request = tx.objectStore("thermalRecoveryEvidence").get("tampered-payload-old");
      request.onsuccess = () => {
        const entry = request.result;
        entry.bundle.records.retentionTamperMarker = "payload-changed-without-resealing";
        tx.objectStore("thermalRecoveryEvidence").put(entry);
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("payload tamper fixture aborted"));
    });

    const tampered = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").get("tampered-payload-old");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const bundleValid = await verifyThermalRecoveryEvidence(tampered.bundle);
    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return {
      originalDigest,
      storedDigest: tampered.digestHex,
      bundleDigest: tampered.bundle.integrity.digestHex,
      bundleValid,
      rejection,
      remaining,
    };
  `);
  assert.ok(result.originalDigest, "archive seed did not persist a digest");
  assert.equal(result.storedDigest, result.originalDigest,
    "payload tamper fixture unexpectedly changed the archive digest");
  assert.equal(result.bundleDigest, result.originalDigest,
    "payload tamper fixture unexpectedly changed the bundle seal");
  assert.equal(result.bundleValid, false,
    "recovery evidence verifier accepted a modified payload with the original SHA-256 seal");
  assert.equal(result.rejection?.code, "invalidInput",
    "retention did not reject an archive whose payload failed integrity verification");
  assert.deepEqual(result.remaining, ["tampered-payload-new", "tampered-payload-old"],
    "retention deleted evidence after detecting a tampered payload");
  console.log("PASS Chromium evidence retention rejects tampered payloads with unchanged archive seals");
}



async function runEvidenceRetentionRejectsMismatchedArchiveDigestScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-mismatched-digest";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 700 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["mismatched-digest-old", 10], ["mismatched-digest-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("mismatched digest archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const store = tx.objectStore("thermalRecoveryEvidence");
      const request = store.get("mismatched-digest-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before digest corruption"));
          return;
        }
        store.put({ ...request.result, digestHex: "0".repeat(64) });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("digest corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted an archive whose valid-format digest disagreed with its sealed bundle");
  assert.deepEqual(result.remaining, ["mismatched-digest-new", "mismatched-digest-old"],
    "retention deleted evidence after detecting an archive/bundle digest mismatch");
  console.log("PASS Chromium evidence retention rejects archive digest metadata mismatches without deleting evidence");
}



async function runEvidenceRetentionRejectsUndeclaredDiagnosticIssueCodeScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-undeclared-diagnostic-issue-code";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 985 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["undeclared-issue-old", 10], ["undeclared-issue-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("undeclared issue archive seed rejected: " + evidenceId);
    }

    const diagnostic = {
      integrity: {
        valid: false, scopesExamined: 1, headsExamined: 1,
        checkpointsExamined: 0, journalEntriesExamined: 0,
        transactionIdentitiesExamined: 0,
        issues: [],
        diagnostics: [],
      },
      recordReferences: [{
        store: "thermalHeads",
        selector: { scopeKey: "global" },
        issueCodes: ["undeclared-diagnostic-code"],
      }],
    };
    const invalidBundle = await createThermalRecoveryEvidence(scope, rawEvidence, 10, diagnostic);
    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("undeclared-issue-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before issue-code corruption"));
          return;
        }
        objectStore.put({
          ...request.result,
          digestHex: invalidBundle.integrity.digestHex,
          bundle: invalidBundle,
        });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("diagnostic issue-code fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted a diagnostic reference whose issue code is absent from the integrity issue list");
  assert.deepEqual(result.remaining, ["undeclared-issue-new", "undeclared-issue-old"],
    "retention deleted evidence after detecting an undeclared diagnostic issue code");
  console.log("PASS Chromium evidence retention rejects undeclared diagnostic issue codes without deleting evidence");
}


async function runEvidenceRetentionRejectsEmptyDiagnosticIssueCodesScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-empty-diagnostic-issue-codes";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 995 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["empty-issues-old", 10], ["empty-issues-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("empty issue-code archive seed rejected: " + evidenceId);
    }

    const diagnostic = {
      integrity: {
        valid: false, scopesExamined: 1, headsExamined: 1,
        checkpointsExamined: 0, journalEntriesExamined: 0,
        transactionIdentitiesExamined: 0,
        issues: [],
        diagnostics: [],
      },
      recordReferences: [{
        store: "thermalHeads",
        selector: { scopeKey: "global" },
        issueCodes: [],
      }],
    };
    const invalidBundle = await createThermalRecoveryEvidence(scope, rawEvidence, 10, diagnostic);
    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("empty-issues-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before empty issue-code fixture"));
          return;
        }
        objectStore.put({
          ...request.result,
          digestHex: invalidBundle.integrity.digestHex,
          bundle: invalidBundle,
        });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("empty issue-code fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted a diagnostic reference with no issue codes");
  assert.deepEqual(result.remaining, ["empty-issues-new", "empty-issues-old"],
    "retention deleted evidence after detecting an empty diagnostic issue-code list");
  console.log("PASS Chromium evidence retention rejects empty diagnostic issue-code references without deleting evidence");
}

async function runEvidenceRetentionRejectsUnsafeTimestampScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-unsafe-timestamp";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 800 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["unsafe-timestamp-old", 10], ["unsafe-timestamp-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("unsafe timestamp archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("unsafe-timestamp-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before timestamp corruption"));
          return;
        }
        objectStore.put({ ...request.result, capturedAtUnixMs: Number.MAX_SAFE_INTEGER + 1 });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("timestamp corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const archive = tx.objectStore("thermalRecoveryEvidence");
      const request = archive.get("unsafe-timestamp-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before bundle timestamp corruption"));
          return;
        }
        archive.put({
          ...request.result,
          capturedAtUnixMs: 10,
          bundle: { ...request.result.bundle, exportedAtUnixMs: Number.MAX_SAFE_INTEGER + 1 },
        });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("bundle timestamp corruption fixture aborted"));
    });
    let bundleTimestampRejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      bundleTimestampRejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, bundleTimestampRejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted an archive entry with an unsafe integer capture timestamp");
  assert.equal(result.bundleTimestampRejection?.code, "invalidInput",
    "retention accepted a bundle with an unsafe exportedAtUnixMs timestamp");
  assert.deepEqual(result.remaining, ["unsafe-timestamp-new", "unsafe-timestamp-old"],
    "retention deleted evidence after detecting an unsafe archive or bundle timestamp");
  console.log("PASS Chromium evidence retention rejects unsafe capture timestamps without deleting evidence");
}

async function runEvidenceRetentionRejectsMalformedDigestEncodingScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-malformed-digest-encoding";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 900 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["malformed-digest-old", 10], ["malformed-digest-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("malformed digest archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("malformed-digest-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before digest encoding corruption"));
          return;
        }
        objectStore.put({ ...request.result, digestHex: request.result.digestHex.toUpperCase() });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("digest encoding corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted an archive digest that was not canonical lowercase hexadecimal");
  assert.deepEqual(result.remaining, ["malformed-digest-new", "malformed-digest-old"],
    "retention deleted evidence after detecting malformed digest encoding");
  console.log("PASS Chromium evidence retention rejects noncanonical digest encoding without deleting evidence");
}


async function runEvidenceRetentionRejectsUnsupportedIntegrityAlgorithmScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-unsupported-integrity-algorithm";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 950 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["unsupported-algorithm-old", 10], ["unsupported-algorithm-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("unsupported algorithm archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("unsupported-algorithm-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before integrity algorithm corruption"));
          return;
        }
        objectStore.put({
          ...request.result,
          bundle: {
            ...request.result.bundle,
            integrity: { ...request.result.bundle.integrity, algorithm: "SHA-512" },
          },
        });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("integrity algorithm corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted an archive bundle with an unsupported integrity algorithm");
  assert.deepEqual(result.remaining, ["unsupported-algorithm-new", "unsupported-algorithm-old"],
    "retention deleted evidence after detecting an unsupported integrity algorithm");
  console.log("PASS Chromium evidence retention rejects unsupported integrity algorithms without deleting evidence");
}
async function runEvidenceRetentionRejectsUnresolvedDiagnosticReferenceScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-unresolved-diagnostic-reference";
    const scope = { kind: "global" };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 975 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["unresolved-reference-old", 10], ["unresolved-reference-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("unresolved diagnostic archive seed rejected: " + evidenceId);
    }

    const raw = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readwrite");
      const objectStore = tx.objectStore("thermalRecoveryEvidence");
      const request = objectStore.get("unresolved-reference-old");
      request.onsuccess = () => {
        if (!request.result) {
          tx.abort();
          reject(new Error("expected archive record missing before diagnostic reference corruption"));
          return;
        }
        objectStore.put({
          ...request.result,
          bundle: {
            ...request.result.bundle,
            diagnostic: {
              integrity: {
                valid: false, scopesExamined: 1, headsExamined: 1,
                checkpointsExamined: 0, journalEntriesExamined: 0,
                transactionIdentitiesExamined: 0,
                issues: ["missing-head-reference"],
                diagnostics: [{
                  code: "missing-head-reference", category: "record-shape",
                  severity: "error", recoveryHint: "inspect the archived head record",
                }],
              },
              recordReferences: [{
                store: "thermalHeads",
                selector: { scopeKey: "global" },
                issueCodes: ["missing-head-reference"],
              }],
            },
          },
        });
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("diagnostic reference corruption fixture aborted"));
    });

    let rejection = null;
    try {
      await store.pruneRecoveryEvidence({
        maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
        olderThanUnixMs: 100, maxDeletesPerRun: 2,
      });
    } catch (error) {
      rejection = { code: error.code ?? null, message: error.message };
    }
    const remaining = await new Promise((resolve, reject) => {
      const tx = raw.transaction(["thermalRecoveryEvidence"], "readonly");
      const request = tx.objectStore("thermalRecoveryEvidence").getAll();
      request.onsuccess = () => resolve(request.result.map(record => record.evidenceId).sort());
      request.onerror = () => reject(request.error);
    });
    raw.close();
    store.close();
    return { rejection, remaining };
  `);
  assert.equal(result.rejection?.code, "invalidInput",
    "retention accepted a diagnostic reference that does not resolve to an archived source record");
  assert.deepEqual(result.remaining, ["unresolved-reference-new", "unresolved-reference-old"],
    "retention deleted evidence after detecting an unresolved diagnostic reference");
  console.log("PASS Chromium evidence retention rejects unresolved diagnostic references without deleting evidence");
}


async function runEvidenceRetentionUsesCurrentQuarantineSnapshotScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { createThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-evidence-retention-current-quarantine";
    const scope = { kind: "regional", regionId: 813 };
    const store = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 400 });
    await store.initialize(scope, { scope, accountedAtGameMicros: "0", reservoirs: [] });
    const rawEvidence = await store.readEvidence(scope);
    for (const [evidenceId, timestamp] of [["current-quarantine-old", 10], ["current-quarantine-new", 20]]) {
      const bundle = await createThermalRecoveryEvidence(scope, rawEvidence, timestamp);
      const accepted = await store.putRecoveryEvidence({
        evidenceId, scope, capturedAtUnixMs: timestamp,
        digestHex: bundle.integrity.digestHex, bundle,
      }, rawEvidence);
      if (!accepted) throw new Error("current quarantine archive seed rejected");
    }
    const writer = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 400 });
    const lease = await writer.acquireLease("retention-quarantine-clear-writer", 5000);
    if (!lease) throw new Error("current quarantine writer lease acquisition failed");
    await writer.putQuarantine({
      schemaVersion: 1, scope,
      reason: "retention-quarantine-cleared-during-preflight",
      detectedAtUnixMs: 350,
    }, lease);
    await writer.releaseLease(lease);
    writer.close();

    const originalList = store.listRecoveryEvidence.bind(store);
    let quarantineCleared = false;
    store.listRecoveryEvidence = async (...args) => {
      const verified = await originalList(...args);
      if (!quarantineCleared) {
        const db = await new Promise((resolve, reject) => {
          const request = indexedDB.open(databaseName);
          request.onerror = () => reject(request.error);
          request.onsuccess = () => resolve(request.result);
        });
        await new Promise((resolve, reject) => {
          const tx = db.transaction(["thermalQuarantines"], "readwrite");
          tx.objectStore("thermalQuarantines").delete("regional:813");
          tx.oncomplete = resolve;
          tx.onerror = () => reject(tx.error);
          tx.onabort = () => reject(tx.error ?? new Error("quarantine clear race failed"));
        });
        db.close();
        quarantineCleared = true;
      }
      return verified;
    };

    const report = await store.pruneRecoveryEvidence({
      maxEntries: 1, maxBytes: 1, minRetainedPerScope: 1,
      olderThanUnixMs: 100, maxDeletesPerRun: 2,
    });
    const remaining = await store.listRecoveryEvidence(scope);
    const quarantines = await store.listQuarantines();
    store.close();
    return {
      report,
      remainingIds: remaining.map(record => record.evidenceId).sort(),
      quarantineCount: quarantines.length,
    };
  `);
  assert.deepEqual(result.report.deletedEvidenceIds, ["current-quarantine-old"],
    "retention used a stale quarantine snapshot and failed to prune eligible evidence");
  assert.deepEqual(result.remainingIds, ["current-quarantine-new"],
    "retention did not preserve exactly the newest per-scope evidence after quarantine removal");
  assert.deepEqual(result.report.protectedQuarantinedScopes, [],
    "retention reported a quarantine that was removed before its transaction snapshot");
  assert.equal(result.quarantineCount, 0, "quarantine registry was not cleared before retention");
  console.log("PASS Chromium evidence retention uses the current quarantine transaction snapshot after concurrent clear");
}


async function runRepairPreflightScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const { verifyThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-repair-preflight";
    const scope = { kind: "regional", regionId: 63 };
    const makeSnapshot = time => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
    const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName, createTransactionId: () => "preflight-" + crypto.randomUUID(), now: () => 900,
    });
    await adapter.initialize(scope, makeSnapshot("0"));
    await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: makeSnapshot("0"), candidate: makeSnapshot("10"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
    });
    const lease = await adapter.acquireLease("preflight-quarantine-writer", 5000);
    if (!lease) throw new Error("could not acquire preflight quarantine lease");
    await adapter.putQuarantine({
      schemaVersion: 1, scope,
      reason: "thermalPersistenceRecoveryFailed:authoritativeHeadMismatch",
      detectedAtUnixMs: 850,
    });
    await adapter.releaseLease();

    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onerror = () => reject(request.error);
      request.onsuccess = () => resolve(request.result);
    });
    await new Promise((resolve, reject) => {
      const tx = database.transaction(["thermalHeads"], "readwrite");
      const store = tx.objectStore("thermalHeads");
      const request = store.get("regional:63");
      request.onsuccess = () => {
        const head = request.result;
        head.revision = "9";
        store.put(head);
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("head corruption transaction aborted"));
    });
    const readRaw = async () => new Promise((resolve, reject) => {
      const tx = database.transaction(["thermalHeads", "thermalCheckpoints", "thermalJournal", "thermalQuarantines"], "readonly");
      const key = "regional:63";
      const requests = [
        tx.objectStore("thermalHeads").get(key),
        tx.objectStore("thermalCheckpoints").get(key),
        tx.objectStore("thermalJournal").index("byScope").getAll(key),
        tx.objectStore("thermalQuarantines").get(key),
      ];
      Promise.all(requests.map(request => new Promise((res, rej) => {
        request.onsuccess = () => res(request.result ?? null);
        request.onerror = () => rej(request.error);
      }))).then(resolve, reject);
      tx.onabort = () => reject(tx.error ?? new Error("raw read aborted"));
    });
    const before = await readRaw();
    const evidence = await adapter.exportRecoveryEvidence(scope);
    const report = await adapter.prepareRepairPreflight(scope, evidence);
    const backupValid = report.backup ? await verifyThermalRecoveryEvidence(report.backup) : false;
    const after = await readRaw();
    adapter.close();
    database.close();
    return {
      status: report.status,
      diagnosticStatus: report.diagnosticStatus,
      backupValid,
      sourceMutationPerformed: report.plan?.sourceMutationPerformed ?? null,
      before, after,
    };
  `);
  assert.equal(result.status, "ready", "valid quarantined corruption did not pass repair preflight");
  assert.equal(result.diagnosticStatus, "authoritativeHeadMismatch");
  assert.equal(result.backupValid, true, "in-memory backup SHA-256 did not verify");
  assert.equal(result.sourceMutationPerformed, false);
  assert.deepEqual(result.after, result.before, "repair preflight mutated IndexedDB source records");
  console.log("PASS Chromium repair preflight, verified backup and source immutability");
}


async function runControlledRepairScenario(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const { PlanetaryThermalIndexedDbStore } = await import("/src/planetary-simulation/thermal-indexeddb-store.ts");
    const { verifyThermalRecoveryEvidence } = await import("/src/planetary-simulation/thermal-recovery-evidence.ts");
    const databaseName = "cosmo-thermal-controlled-repair";
    const scope = { kind: "regional", regionId: 81 };
    const snapshot = time => ({ scope, accountedAtGameMicros: time, reservoirs: [] });
    const baseStore = await PlanetaryThermalIndexedDbStore.open({ databaseName, now: () => 9900 });
    const interruptedStore = new Proxy(baseStore, {
      get(target, property) {
        if (property === "repairAuthoritativeHead") {
          return async input => {
            const committed = await target.repairAuthoritativeHead(input);
            if (committed) throw new Error("simulatedLostRepairResponseAfterCommit");
            return committed;
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(interruptedStore, {
      databaseName, createTransactionId: () => "repair-browser-" + crypto.randomUUID(), now: () => 9900,
    });
    await adapter.initialize(scope, snapshot("0"));
    await adapter.compareAndCommit({
      scope, expectedRevision: "0", opening: snapshot("0"), candidate: snapshot("20"),
      batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "20", events: [] },
    });
    const lease = await adapter.acquireLease("repair-browser-quarantine", 5000);
    if (!lease) throw new Error("could not acquire quarantine lease");
    await adapter.putQuarantine({
      schemaVersion: 1, scope,
      reason: "thermalPersistenceRecoveryFailed:authoritativeHeadMismatch",
      detectedAtUnixMs: 9800,
    });
    await adapter.releaseLease();
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open(databaseName);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction(["thermalHeads"], "readwrite");
      const store = tx.objectStore("thermalHeads");
      const request = store.get("regional:81");
      request.onsuccess = () => {
        const head = request.result;
        head.revision = "50";
        store.put(head);
      };
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("head corruption failed"));
    });
    db.close();
    const evidence = await adapter.exportRecoveryEvidence(scope);
    const preflight = await adapter.prepareRepairPreflight(scope, evidence);
    const repair = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-browser-executor",
      leaseTtlMs: 5000, repairId: "browser-repair-81",
    });
    const retry = await adapter.executeControlledRepair({
      scope, evidence, preflight, ownerId: "repair-browser-retry",
      leaseTtlMs: 5000, repairId: "browser-repair-81",
    });
    const recovered = await adapter.loadRecovered(scope);
    const audits = await adapter.listRepairAudits(scope);
    const backup = await adapter.readRepairBackup("browser-repair-81");
    const backupValid = backup ? await verifyThermalRecoveryEvidence(backup) : false;
    const verification = await adapter.verifyRepairCommit("browser-repair-81");
    const after = await adapter.exportRecoveryEvidence(scope);
    adapter.close();
    return {
      preflight: preflight.status, repair: repair.status, retry: retry.status, verification: verification.status,
      revision: recovered.revision, lastSequence: recovered.lastSequence,
      auditCount: audits.length, backupValid, quarantine: after.records.quarantine,
    };
  `);
  assert.equal(result.preflight, "ready");
  assert.equal(result.repair, "alreadyCommitted", "adapter should recover the durable commit after the response is lost");
  assert.equal(result.retry, "alreadyCommitted", "retry did not recognize the durable commit after response loss");
  assert.equal(result.verification, "verified", "durable commit was not independently verified after response loss");
  assert.equal(result.revision, "1");
  assert.equal(result.lastSequence, "1");
  assert.equal(result.auditCount, 1);
  assert.equal(result.backupValid, true);
  assert.equal(result.quarantine, null);
  console.log("PASS Chromium atomic controlled Head repair, durable backup and audit");
}

async function runPostRestartRepairVerification(page) {
  await openPage(page);
  const result = await evaluate(page, `
    const { PlanetaryThermalPersistenceRuntimeAdapter } = await import("/src/planetary-simulation/thermal-persistence-runtime-adapter.ts");
    const databaseName = "cosmo-thermal-controlled-repair";
    const scope = { kind: "regional", regionId: 81 };
    const adapter = await PlanetaryThermalPersistenceRuntimeAdapter.open({
      databaseName, createTransactionId: () => "post-restart-" + crypto.randomUUID(), now: () => 10000,
    });
    const verification = await adapter.verifyRepairCommit("browser-repair-81");
    const recovered = await adapter.loadRecovered(scope);
    adapter.close();
    return { status: verification.status, revision: recovered.revision, sequence: recovered.lastSequence };
  `);
  assert.equal(result.status, "verified", "repair verification failed after Chromium process restart");
  assert.equal(result.revision, "1");
  assert.equal(result.sequence, "1");
  console.log("PASS Chromium restart verifies durable repair audit, backup and recovered Head");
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
  await runBrowserIntegrityScenario(page);
  await runEvidenceExportScenario(page);
  await runEvidenceRetentionAbortScenario(page);
  await runEvidenceRetentionPolicyScenario(page);
  await runEvidenceRetentionPerScopeMinimumScenario(page);
  await runEvidenceRetentionBoundedContinuationScenario(page);
  await runEvidenceRetentionAgeThresholdScenario(page);
  await runEvidenceRetentionTimestampTieBreakScenario(page);
  await runEvidenceRetentionByteBudgetScenario(page);
  await runEvidenceRetentionCombinedBudgetsScenario(page);
  await runEvidenceRetentionByteBudgetBoundaryScenario(page);
  await runEvidenceRetentionPolicyValidationScenario(page);
  await runEvidenceRetentionConcurrentMutationScenario(page);
  await runEvidenceRetentionQuarantineSnapshotScenario(page);
  await runEvidenceRetentionRejectsMalformedQuarantineScenario(page);
  await runEvidenceRetentionRejectsMalformedArchiveScenario(page);
  await runEvidenceRetentionRejectsMismatchedBundleScopeScenario(page);
  await runEvidenceRetentionRejectsBlankEvidenceIdScenario(page);
  await runEvidenceRetentionRejectsOverlongEvidenceIdScenario(page);
  await runEvidenceRetentionRejectsTamperedPayloadScenario(page);
  await runEvidenceRetentionRejectsMismatchedArchiveDigestScenario(page);
  await runEvidenceRetentionRejectsMalformedDigestEncodingScenario(page);
  await runEvidenceRetentionRejectsUnsupportedIntegrityAlgorithmScenario(page);
  await runEvidenceRetentionRejectsUnresolvedDiagnosticReferenceScenario(page);
  await runEvidenceRetentionRejectsUndeclaredDiagnosticIssueCodeScenario(page);
  await runEvidenceRetentionRejectsEmptyDiagnosticIssueCodesScenario(page);
  await runEvidenceRetentionRejectsUnsafeTimestampScenario(page);
  await runEvidenceRetentionUsesCurrentQuarantineSnapshotScenario(page);
  await runRepairPreflightScenario(page);
  await runControlledRepairScenario(page);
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
  await runPostRestartRepairVerification(recoveryPage);
  await verifyAfterCrash(recoveryPage);
  await stopChromiumGracefully();
  browserProcess = null;
  console.log("All real-browser planetary IndexedDB recovery checks passed.");
} finally {
  await stopChromiumGracefully();
  await vite.close();
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
}
