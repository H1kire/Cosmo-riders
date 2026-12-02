import test from "node:test";
import assert from "node:assert/strict";
import type {
  PlanetaryThermalPersistenceStore,
  ThermalPersistenceCheckpoint,
  ThermalPersistenceHead,
  ThermalPersistenceJournalEntry,
} from "../src/planetary-simulation/contracts/thermal-persistence.ts";
import type { ThermalScope } from "../src/planetary-simulation/contracts/thermal-reservoir.ts";
import { inspectThermalRecovery } from "../src/planetary-simulation/thermal-recovery-diagnostics.ts";
import { PlanetaryThermalPersistenceRuntimeAdapter } from "../src/planetary-simulation/thermal-persistence-runtime-adapter.ts";

const scope: ThermalScope = { kind: "global" };
const snapshot = { scope, accountedAtGameMicros: "0", reservoirs: [] };
const checkpoint: ThermalPersistenceCheckpoint = {
  scope, revision: "0", snapshot, checkpointSequence: "0", createdAtUnixMs: 100,
};
const head: ThermalPersistenceHead = { scope, revision: "0", snapshot };

test("read-only recovery inspection reports a healthy checkpoint-journal-head chain", () => {
  const report = inspectThermalRecovery(scope, { head, checkpoint, journal: [] }, 200);
  assert.equal(report.status, "healthy");
  assert.equal(report.inspectedAtUnixMs, 200);
  assert.deepEqual(report.recoveredHead, {
    revision: "0", sequence: "0", accountedAtGameMicros: "0",
  });
  assert.equal(report.failure, null);
});

test("read-only recovery inspection distinguishes a missing checkpoint", () => {
  const report = inspectThermalRecovery(scope, { head, checkpoint: null, journal: [] }, 201);
  assert.equal(report.status, "missingCheckpoint");
  assert.deepEqual(report.failure, {
    source: "checkpoint", code: "missingCheckpoint",
  });
});

test("read-only recovery inspection identifies corrupt journal data without replaying it", () => {
  const invalidEntry = {
    transactionId: "tx-1", sequence: "not-a-sequence", scope,
    previousRevision: "0", nextRevision: "1",
    batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "1", events: [] },
    snapshot: { ...snapshot, accountedAtGameMicros: "1" }, committedAtUnixMs: 101,
  } as unknown as ThermalPersistenceJournalEntry;
  const report = inspectThermalRecovery(scope, {
    head: { scope, revision: "1", snapshot: invalidEntry.snapshot },
    checkpoint, journal: [invalidEntry],
  }, 202);
  assert.equal(report.status, "corruptJournal");
  assert.equal(report.failure?.code, "invalidJournalEntry");
  assert.equal(report.recoveredHead, null);
});

test("read-only recovery inspection detects an authoritative head mismatch", () => {
  const report = inspectThermalRecovery(scope, {
    head: { scope, revision: "9", snapshot: { ...snapshot, accountedAtGameMicros: "9" } },
    checkpoint, journal: [],
  }, 203);
  assert.equal(report.status, "authoritativeHeadMismatch");
  assert.equal(report.failure?.source, "head");
  assert.equal(report.recoveredHead?.revision, "0");
});

test("adapter inspection reads persisted records and never invokes mutation methods", async () => {
  let loads = 0;
  let writes = 0;
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { writes++; return false; },
    async load() { loads++; return { head, checkpoint, journal: [] }; },
    async commit() { writes++; return false; },
    async checkpoint() { writes++; return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
    now: () => 204,
  });
  const report = await adapter.inspectRecovery(scope);
  assert.equal(report.status, "healthy");
  assert.equal(loads, 1);
  assert.equal(writes, 0);
});
