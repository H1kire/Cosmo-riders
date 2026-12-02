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

test("corruption matrix classifies checkpoint and journal failures without mutating source records", () => {
  const validEntry: ThermalPersistenceJournalEntry = {
    transactionId: "matrix-tx-1", sequence: "1", scope,
    previousRevision: "0", nextRevision: "1",
    batch: { intervalStartGameMicros: "0", intervalEndGameMicros: "10", events: [] },
    snapshot: { ...snapshot, accountedAtGameMicros: "10" },
    committedAtUnixMs: 110,
  };
  const duplicateTransaction = { ...validEntry, sequence: "2" };
  const duplicateSequence = { ...validEntry, transactionId: "matrix-tx-2" };
  const matrix: readonly {
    name: string;
    checkpoint: ThermalPersistenceCheckpoint | null;
    journal: readonly ThermalPersistenceJournalEntry[];
    expectedStatus: "missingCheckpoint" | "corruptCheckpoint" | "corruptJournal";
    expectedCode: string;
  }[] = [
    {
      name: "missing checkpoint", checkpoint: null, journal: [],
      expectedStatus: "missingCheckpoint", expectedCode: "missingCheckpoint",
    },
    {
      name: "invalid checkpoint sequence", checkpoint: { ...checkpoint, checkpointSequence: "NaN" }, journal: [],
      expectedStatus: "corruptCheckpoint", expectedCode: "invalidCheckpoint",
    },
    {
      name: "invalid checkpoint revision", checkpoint: { ...checkpoint, revision: "-1" }, journal: [],
      expectedStatus: "corruptCheckpoint", expectedCode: "invalidCheckpoint",
    },
    {
      name: "checkpoint scope mismatch", checkpoint: {
        ...checkpoint, scope: { kind: "regional", regionId: 7 },
      } as unknown as ThermalPersistenceCheckpoint, journal: [],
      expectedStatus: "corruptCheckpoint", expectedCode: "invalidCheckpoint",
    },
    {
      name: "checkpoint timestamp invalid", checkpoint: { ...checkpoint, createdAtUnixMs: Number.NaN }, journal: [],
      expectedStatus: "corruptCheckpoint", expectedCode: "invalidCheckpoint",
    },
    {
      name: "checkpoint snapshot missing", checkpoint: {
        ...checkpoint, snapshot: null,
      } as unknown as ThermalPersistenceCheckpoint, journal: [],
      expectedStatus: "corruptCheckpoint", expectedCode: "invalidCheckpoint",
    },
    {
      name: "journal sequence malformed", checkpoint, journal: [{ ...validEntry, sequence: "x" }],
      expectedStatus: "corruptJournal", expectedCode: "invalidJournalEntry",
    },
    {
      name: "journal row null", checkpoint, journal: [null as unknown as ThermalPersistenceJournalEntry],
      expectedStatus: "corruptJournal", expectedCode: "invalidJournalEntry",
    },
    {
      name: "journal batch missing", checkpoint, journal: [{
        ...validEntry, batch: null,
      } as unknown as ThermalPersistenceJournalEntry],
      expectedStatus: "corruptJournal", expectedCode: "invalidJournalEntry",
    },
    {
      name: "journal sequence duplicated", checkpoint, journal: [validEntry, duplicateSequence],
      expectedStatus: "corruptJournal", expectedCode: "duplicateSequence",
    },
    {
      name: "journal transaction duplicated", checkpoint, journal: [
        validEntry,
        { ...duplicateTransaction, snapshot: { ...snapshot, accountedAtGameMicros: "20" },
          batch: { intervalStartGameMicros: "10", intervalEndGameMicros: "20", events: [] },
          previousRevision: "1", nextRevision: "2" },
      ],
      expectedStatus: "corruptJournal", expectedCode: "duplicateTransaction",
    },
    {
      name: "journal sequence gap", checkpoint, journal: [{ ...validEntry, sequence: "2" }],
      expectedStatus: "corruptJournal", expectedCode: "journalGap",
    },
    {
      name: "journal revision chain mismatch", checkpoint, journal: [{ ...validEntry, previousRevision: "9" }],
      expectedStatus: "corruptJournal", expectedCode: "revisionChainMismatch",
    },
    {
      name: "journal snapshot time mismatch", checkpoint, journal: [{
        ...validEntry, batch: { ...validEntry.batch, intervalStartGameMicros: "1" },
      }],
      expectedStatus: "corruptJournal", expectedCode: "snapshotTimeMismatch",
    },
    {
      name: "journal time regression",
      checkpoint: { ...checkpoint, snapshot: { ...snapshot, accountedAtGameMicros: "10" } },
      journal: [{
        ...validEntry,
        batch: { ...validEntry.batch, intervalStartGameMicros: "10", intervalEndGameMicros: "9" },
        snapshot: { ...snapshot, accountedAtGameMicros: "9" },
      }],
      expectedStatus: "corruptJournal", expectedCode: "snapshotTimeRegression",
    },
    {
      name: "journal scope mismatch", checkpoint, journal: [{
        ...validEntry, scope: { kind: "regional", regionId: 7 },
      } as unknown as ThermalPersistenceJournalEntry],
      expectedStatus: "corruptJournal", expectedCode: "scopeMismatch",
    },
    {
      name: "journal commit timestamp invalid", checkpoint, journal: [{ ...validEntry, committedAtUnixMs: -1 }],
      expectedStatus: "corruptJournal", expectedCode: "invalidJournalEntry",
    },
  ];

  for (const item of matrix) {
    const input = {
      head,
      checkpoint: item.checkpoint,
      journal: item.journal,
    };
    const before = JSON.stringify(input);
    const report = inspectThermalRecovery(scope, input, 300);
    assert.equal(report.status, item.expectedStatus, item.name);
    assert.equal(report.failure?.code, item.expectedCode, item.name);
    assert.equal(report.recoveredHead, null, item.name);
    assert.equal(JSON.stringify(input), before, `read-only inspection mutated records: ${item.name}`);
  }
});
