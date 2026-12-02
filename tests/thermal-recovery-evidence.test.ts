import test from "node:test";
import assert from "node:assert/strict";
import type {
  PlanetaryThermalPersistenceStore,
  ThermalPersistenceRawEvidence,
  ThermalPersistenceCheckpoint,
  ThermalPersistenceHead,
} from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import type { ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import { PlanetaryThermalPersistenceRuntimeAdapter } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";
import {
  createThermalRecoveryEvidence,
  verifyThermalRecoveryEvidence,
} from "../src/planetary-simulation/thermal-recovery-evidence.ts";

const scope: ThermalScope = { kind: "regional", regionId: 31 };
const snapshot = { scope, accountedAtGameMicros: "900", reservoirs: [] };
const records: ThermalPersistenceRawEvidence = {
  head: { scope, scopeKey: "regional:31", revision: "4", snapshot, lastSequence: "4" },
  checkpoint: {
    scope, scopeKey: "regional:31", revision: "2", snapshot,
    checkpointSequence: "2", createdAtUnixMs: 100, appliedEventIds: ["event-a"],
  } satisfies ThermalPersistenceCheckpoint & { scopeKey: string },
  journal: [{
    transactionId: "tx-3", sequence: "3", scope, scopeKey: "regional:31",
    previousRevision: "2", nextRevision: "3", batch: {
      intervalStartGameMicros: "800", intervalEndGameMicros: "850", events: [],
    }, snapshot: { ...snapshot, accountedAtGameMicros: "850" }, committedAtUnixMs: 110,
  }],
  quarantine: {
    schemaVersion: 1, scope, scopeKey: "regional:31",
    reason: "thermalPersistenceRecoveryFailed:revisionChainMismatch", detectedAtUnixMs: 120,
  },
};

test("evidence export preserves raw storage fields and seals the complete payload", async () => {
  const bundle = await createThermalRecoveryEvidence(scope, records, 500);
  assert.equal(bundle.records.head && "scopeKey" in (bundle.records.head as object), true);
  assert.equal(bundle.records.checkpoint && "scopeKey" in (bundle.records.checkpoint as object), true);
  assert.equal(bundle.records.journal[0] && "scopeKey" in (bundle.records.journal[0] as object), true);
  assert.equal(bundle.records.quarantine && "scopeKey" in (bundle.records.quarantine as object), true);
  assert.equal(await verifyThermalRecoveryEvidence(bundle), true);
  assert.equal(Object.isFrozen(bundle), true);
  assert.equal(Object.isFrozen(bundle.records.journal), true);
});

test("evidence verification rejects altered source records or digest", async () => {
  const bundle = await createThermalRecoveryEvidence(scope, records, 501);
  const altered = {
    ...bundle,
    records: {
      ...bundle.records,
      head: { ...(bundle.records.head as object), revision: "99" },
    },
  };
  assert.equal(await verifyThermalRecoveryEvidence(altered), false);
  const alteredDigest = {
    ...bundle,
    integrity: { ...bundle.integrity, digestHex: "0".repeat(64) },
  };
  assert.equal(await verifyThermalRecoveryEvidence(alteredDigest), false);
});

test("adapter exports one read-only raw snapshot and never calls persistence mutations", async () => {
  let evidenceReads = 0;
  let writes = 0;
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { writes++; return false; },
    async load() { return { head: null, checkpoint: null, journal: [] }; },
    async readEvidence(requestedScope) {
      evidenceReads++;
      assert.deepEqual(requestedScope, scope);
      return structuredClone(records);
    },
    async commit() { writes++; return false; },
    async checkpoint() { writes++; return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
    now: () => 502,
  });
  const bundle = await adapter.exportRecoveryEvidence(scope);
  assert.equal(bundle.exportedAtUnixMs, 502);
  assert.equal(await verifyThermalRecoveryEvidence(bundle), true);
  assert.equal(evidenceReads, 1);
  assert.equal(writes, 0);
});

test("evidence export fails closed when the store has no raw evidence reader", async () => {
  const head: ThermalPersistenceHead = { scope, revision: "0", snapshot };
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { return false; },
    async load() { return { head, checkpoint: null, journal: [] }; },
    async commit() { return false; },
    async checkpoint() { return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
  });
  await assert.rejects(
    () => adapter.exportRecoveryEvidence(scope),
    /thermalPersistenceEvidenceExportUnsupported/,
  );
});
