import test from "node:test";
import assert from "node:assert/strict";
import type {
  ThermalPersistenceRawEvidence,
  PlanetaryThermalPersistenceStore,
} from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import type { ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import { PlanetaryThermalPersistenceRuntimeAdapter } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";
import { createThermalRecoveryEvidence, verifyThermalRecoveryEvidence } from "../src/planetary-simulation/thermal-recovery-evidence.ts";
import { createThermalRecoveryRepairPreflight } from "../src/planetary-simulation/thermal-recovery-repair-preflight.ts";

const scope: ThermalScope = { kind: "regional", regionId: 31 };
const checkpointSnapshot = { scope, accountedAtGameMicros: "800", reservoirs: [] };
const recoveredSnapshot = { scope, accountedAtGameMicros: "850", reservoirs: [] };
const source: ThermalPersistenceRawEvidence = {
  head: { scope, scopeKey: "regional:31", revision: "4", snapshot: recoveredSnapshot, lastSequence: "3" },
  checkpoint: {
    scope, scopeKey: "regional:31", revision: "2", snapshot: checkpointSnapshot,
    checkpointSequence: "2", createdAtUnixMs: 100, appliedEventIds: ["event-a"],
  },
  journal: [{
    transactionId: "tx-3", sequence: "3", scope, scopeKey: "regional:31",
    previousRevision: "2", nextRevision: "3",
    batch: { intervalStartGameMicros: "800", intervalEndGameMicros: "850", events: [] },
    snapshot: recoveredSnapshot, committedAtUnixMs: 110,
  }],
  quarantine: {
    schemaVersion: 1, scope, scopeKey: "regional:31",
    reason: "thermalPersistenceRecoveryFailed:authoritativeHeadMismatch", detectedAtUnixMs: 120,
  },
};

async function evidence(records = source, targetScope = scope) {
  return createThermalRecoveryEvidence(targetScope, records, 500);
}

test("preflight accepts quarantined damaged Regional evidence and creates a verified immutable backup", async () => {
  const bundle = await evidence();
  const report = await createThermalRecoveryRepairPreflight({
    scope, evidence: bundle, currentRecords: structuredClone(source), inspectedAtUnixMs: 600,
  });
  assert.equal(report.status, "ready");
  assert.equal(report.diagnosticStatus, "authoritativeHeadMismatch");
  assert.ok(report.backup);
  assert.equal(await verifyThermalRecoveryEvidence(report.backup!), true);
  assert.equal(report.backup!.integrity.digestHex, report.plan?.backupDigestHex);
  assert.equal(report.plan?.sourceDigestHex, bundle.integrity.digestHex);
  assert.equal(report.plan?.sourceMutationPerformed, false);
  assert.equal(Object.isFrozen(report.backup), true);
});

test("preflight rejects modified evidence before preparing a backup", async () => {
  const bundle = await evidence();
  const altered = { ...bundle, integrity: { ...bundle.integrity, digestHex: "0".repeat(64) } };
  const report = await createThermalRecoveryRepairPreflight({
    scope, evidence: altered, currentRecords: structuredClone(source), inspectedAtUnixMs: 601,
  });
  assert.equal(report.status, "invalidEvidence");
  assert.equal(report.backup, null);
});

test("preflight rejects evidence and source scope mismatches", async () => {
  const bundle = await evidence();
  const wrongScope: ThermalScope = { kind: "regional", regionId: 32 };
  const mismatch = await createThermalRecoveryRepairPreflight({
    scope: wrongScope, evidence: bundle, currentRecords: structuredClone(source), inspectedAtUnixMs: 602,
  });
  assert.equal(mismatch.status, "scopeMismatch");
});

test("preflight rejects stale evidence when current IndexedDB records have changed", async () => {
  const bundle = await evidence();
  const changed: ThermalPersistenceRawEvidence = {
    ...structuredClone(source),
    head: { ...(source.head as object), revision: "5" },
  };
  const report = await createThermalRecoveryRepairPreflight({
    scope, evidence: bundle, currentRecords: changed, inspectedAtUnixMs: 603,
  });
  assert.equal(report.status, "sourceChanged");
});

test("preflight rejects a healthy chain and a missing Regional quarantine", async () => {
  const healthySnapshot = { scope, accountedAtGameMicros: "0", reservoirs: [] };
  const healthy: ThermalPersistenceRawEvidence = {
    head: { scope, scopeKey: "regional:31", revision: "0", snapshot: healthySnapshot, lastSequence: "0" },
    checkpoint: { scope, scopeKey: "regional:31", revision: "0", snapshot: healthySnapshot, checkpointSequence: "0", createdAtUnixMs: 1 },
    journal: [],
    quarantine: source.quarantine,
  };
  const healthyBundle = await evidence(healthy);
  const healthyReport = await createThermalRecoveryRepairPreflight({
    scope, evidence: healthyBundle, currentRecords: healthy, inspectedAtUnixMs: 604,
  });
  assert.equal(healthyReport.status, "diagnosticRejected");
  assert.equal(healthyReport.failureCode, "thermalRecoverySourceIsHealthy");

  const withoutQuarantine = { ...source, quarantine: null };
  const noQuarantineBundle = await evidence(withoutQuarantine);
  const quarantineReport = await createThermalRecoveryRepairPreflight({
    scope, evidence: noQuarantineBundle, currentRecords: withoutQuarantine, inspectedAtUnixMs: 605,
  });
  assert.equal(quarantineReport.status, "diagnosticRejected");
  assert.equal(quarantineReport.backup, null);
});

test("adapter preflight reads a single raw snapshot and performs no persistence writes", async () => {
  let reads = 0;
  let writes = 0;
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { writes++; return false; },
    async load() { return { head: null, checkpoint: null, journal: [] }; },
    async readEvidence() { reads++; return structuredClone(source); },
    async commit() { writes++; return false; },
    async checkpoint() { writes++; return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
    now: () => 606,
  });
  const bundle = await evidence();
  const report = await adapter.prepareRepairPreflight(scope, bundle);
  assert.equal(report.status, "ready");
  assert.equal(reads, 1);
  assert.equal(writes, 0);
});

test("Global preflight uses the Global diagnostic gate without a Regional quarantine record", async () => {
  const globalScope: ThermalScope = { kind: "global" };
  const globalSnapshot = { scope: globalScope, accountedAtGameMicros: "0", reservoirs: [] };
  const globalRecords: ThermalPersistenceRawEvidence = {
    head: { scope: globalScope, scopeKey: "global", revision: "1", snapshot: globalSnapshot, lastSequence: "0" },
    checkpoint: { scope: globalScope, scopeKey: "global", revision: "0", snapshot: globalSnapshot, checkpointSequence: "0", createdAtUnixMs: 1 },
    journal: [],
    quarantine: null,
  };
  const bundle = await createThermalRecoveryEvidence(globalScope, globalRecords, 700);
  const report = await createThermalRecoveryRepairPreflight({
    scope: globalScope, evidence: bundle, currentRecords: globalRecords, inspectedAtUnixMs: 701,
  });
  assert.equal(report.status, "ready");
  assert.equal(report.diagnosticStatus, "authoritativeHeadMismatch");
  assert.equal(report.plan?.sourceScopeKey, "global");
  assert.equal(report.plan?.requiresExclusiveLease, true);
});

