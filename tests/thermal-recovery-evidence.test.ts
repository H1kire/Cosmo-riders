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
  transactionIdentities: [
    { transactionId: "tx-3", scopeKey: "regional:31", sequence: "3" },
    { transactionId: "orphan-tx-9", scopeKey: "regional:31", sequence: "9" },
  ],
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

test("adapter archives exported evidence and exposes verified durable retrieval", async () => {
  let evidenceReads = 0;
  let archiveWrites = 0;
  let archivePrecondition: ThermalPersistenceRawEvidence | null = null;
  const archive = new Map<string, {
    evidenceId: string; scope: ThermalScope; capturedAtUnixMs: number; digestHex: string;
    bundle: Awaited<ReturnType<typeof createThermalRecoveryEvidence>>;
  }>();
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { return false; },
    async load() { return { head: null, checkpoint: null, journal: [] }; },
    async readEvidence(requestedScope) {
      evidenceReads++;
      assert.deepEqual(requestedScope, scope);
      return structuredClone(records);
    },
    async putRecoveryEvidence(record, expectedRecords) {
      archiveWrites++;
      archivePrecondition = expectedRecords ? structuredClone(expectedRecords) : null;
      archive.set(record.evidenceId, record);
      return true;
    },
    async readRecoveryEvidence(id) { return archive.get(id) ?? null; },
    async listRecoveryEvidence(requestedScope) {
      return [...archive.values()].filter(item => !requestedScope
        || (item.scope.kind === requestedScope.kind
          && (item.scope.kind === "global" || (requestedScope.kind === "regional"
            && item.scope.regionId === requestedScope.regionId))));
    },
    async commit() { return false; },
    async checkpoint() { return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
    now: () => 502,
  });
  const bundle = await adapter.exportRecoveryEvidence(scope);
  assert.equal(bundle.exportedAtUnixMs, 502);
  assert.equal(await verifyThermalRecoveryEvidence(bundle), true);
  assert.equal(evidenceReads, 1);
  assert.equal(archiveWrites, 1);
  assert.deepEqual(archivePrecondition, records, "archive write did not receive the exact captured source snapshot");
  const summaries = await adapter.listRecoveryEvidence(scope);
  assert.equal(summaries.length, 1);
  assert.equal(summaries[0]?.digestHex, bundle.integrity.digestHex);
  assert.deepEqual(await adapter.readRecoveryEvidence(summaries[0]!.evidenceId), bundle);
});


test("adapter classifies archive snapshot and evidence-id conflicts", async () => {
  for (const [storeCode, expected] of [
    ["evidenceSnapshotConflict", "thermalPersistenceEvidenceSnapshotConflict"],
    ["evidenceIdConflict", "thermalPersistenceEvidenceIdConflict"],
  ] as const) {
    const store: PlanetaryThermalPersistenceStore = {
      async initialize() { return false; },
      async load() { return { head: null, checkpoint: null, journal: [] }; },
      async readEvidence() { return structuredClone(records); },
      async putRecoveryEvidence() {
        throw Object.assign(new Error("archive conflict"), { code: storeCode });
      },
      async commit() { return false; },
      async checkpoint() { return false; },
    };
    const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
      createTransactionId: () => "unused",
      now: () => 504,
    });
    await assert.rejects(adapter.exportRecoveryEvidence(scope), new RegExp(expected));
  }
});

test("evidence export rejects integrity diagnostics captured across a changed source snapshot", async () => {
  let evidenceReads = 0;
  let archiveWrites = 0;
  const changedRecords: ThermalPersistenceRawEvidence = {
    ...structuredClone(records),
    head: records.head ? { ...(structuredClone(records.head) as Record<string, unknown>), revision: "changed-during-scan" } : null,
  };
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { return false; },
    async load() { return { head: null, checkpoint: null, journal: [] }; },
    async readEvidence() {
      evidenceReads++;
      return structuredClone(evidenceReads === 1 ? records : changedRecords);
    },
    async verifyDataIntegrity() {
      return {
        valid: true,
        scopesExamined: 1,
        headsExamined: 1,
        checkpointsExamined: 1,
        journalEntriesExamined: 1,
        transactionIdentitiesExamined: 2,
        issues: [],
        diagnostics: [],
      };
    },
    async putRecoveryEvidence() {
      archiveWrites++;
      return true;
    },
    async commit() { return false; },
    async checkpoint() { return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
    now: () => 503,
  });

  await assert.rejects(
    () => adapter.exportRecoveryEvidence(scope),
    /thermalPersistenceEvidenceSnapshotChangedDuringIntegrityScan/,
  );
  assert.equal(evidenceReads, 2);
  assert.equal(archiveWrites, 0, "inconsistent diagnostic snapshot was archived");
});

test("adapter rejects archived evidence when the stored payload no longer matches its SHA-256 seal", async () => {
  const valid = await createThermalRecoveryEvidence(scope, records, 504);
  const corrupted = {
    ...valid,
    records: {
      ...valid.records,
      head: { ...(valid.records.head as object), revision: "tampered" },
    },
  };
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { return false; },
    async load() { return { head: null, checkpoint: null, journal: [] }; },
    async commit() { return false; },
    async checkpoint() { return false; },
    async readRecoveryEvidence() {
      return {
        evidenceId: "corrupt-archive", scope, capturedAtUnixMs: valid.exportedAtUnixMs,
        digestHex: valid.integrity.digestHex, bundle: corrupted,
      };
    },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
  });
  await assert.rejects(
    () => adapter.readRecoveryEvidence("corrupt-archive"),
    /thermalPersistenceEvidenceArchiveIntegrityFailed/,
  );
});

test("adapter fails closed when durable evidence archive is unavailable", async () => {
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { return false; },
    async load() { return { head: null, checkpoint: null, journal: [] }; },
    async readEvidence() { return structuredClone(records); },
    async commit() { return false; },
    async checkpoint() { return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
    now: () => 503,
  });
  await assert.rejects(
    () => adapter.exportRecoveryEvidence(scope),
    /thermalPersistenceEvidenceArchiveUnsupported/,
  );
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

test("adapter exports integrity diagnostics and stable selectors for damaged records", async () => {
  const integrity = {
    valid: false,
    scopesExamined: 1,
    headsExamined: 1,
    checkpointsExamined: 1,
    journalEntriesExamined: 1,
    transactionIdentitiesExamined: 2,
    issues: ["orphan-transaction-identity:orphan-tx-9"],
    diagnostics: [{
      code: "orphan-transaction-identity",
      category: "referential-integrity" as const,
      severity: "error" as const,
      recoveryHint: "Preserve the raw evidence and inspect linked records before any repair.",
    }],
  };
  const store: PlanetaryThermalPersistenceStore = {
    async initialize() { return false; },
    async load() { return { head: null, checkpoint: null, journal: [] }; },
    async readEvidence() { return structuredClone(records); },
    async verifyDataIntegrity(requestedScope) {
      assert.deepEqual(requestedScope, scope);
      return integrity;
    },
    async putRecoveryEvidence() { return true; },
    async commit() { return false; },
    async checkpoint() { return false; },
  };
  const adapter = new PlanetaryThermalPersistenceRuntimeAdapter(store, {
    createTransactionId: () => "unused",
    now: () => 505,
  });

  const bundle = await adapter.exportRecoveryEvidence(scope);
  assert.deepEqual(bundle.diagnostic?.integrity, integrity);
  assert.ok(bundle.diagnostic?.recordReferences.some(reference =>
    reference.store === "thermalTransactions"
      && reference.selector.transactionId === "orphan-tx-9"
      && reference.selector.sequence === "9"
      && reference.issueCodes.includes("orphan-transaction-identity:orphan-tx-9")));
  assert.ok(bundle.diagnostic?.recordReferences.some(reference =>
    reference.store === "thermalJournal"
      && reference.selector.transactionId === "tx-3"));
  assert.equal(await verifyThermalRecoveryEvidence(bundle), true);
});

test("evidence verification rejects dangling, cross-scope and duplicate diagnostic references", async () => {
  const integrity = {
    valid: false, scopesExamined: 1, headsExamined: 1, checkpointsExamined: 1,
    journalEntriesExamined: 1, transactionIdentitiesExamined: 2,
    issues: ["orphan-transaction-identity:orphan-tx-9"],
    diagnostics: [{
      code: "orphan-transaction-identity", category: "referential-integrity" as const,
      severity: "error" as const, recoveryHint: "Inspect the transaction identity row.",
    }],
  };
  const valid = await createThermalRecoveryEvidence(scope, records, 506, {
    integrity,
    recordReferences: [{
      store: "thermalTransactions",
      selector: { transactionId: "orphan-tx-9", scopeKey: "regional:31", sequence: "9" },
      issueCodes: ["orphan-transaction-identity:orphan-tx-9"],
    }],
  });
  assert.equal(await verifyThermalRecoveryEvidence(valid), true);

  const dangling = {
    ...valid,
    diagnostic: {
      ...valid.diagnostic!,
      recordReferences: [{
        store: "thermalTransactions" as const,
        selector: { transactionId: "missing", scopeKey: "regional:31", sequence: "10" },
        issueCodes: [],
      }],
    },
  };
  assert.equal(await verifyThermalRecoveryEvidence(dangling), false);

  const crossScope = {
    ...valid,
    diagnostic: {
      ...valid.diagnostic!,
      recordReferences: [{
        store: "thermalTransactions" as const,
        selector: { transactionId: "orphan-tx-9", scopeKey: "regional:99", sequence: "9" },
        issueCodes: ["orphan-transaction-identity:orphan-tx-9"],
      }],
    },
  };
  assert.equal(await verifyThermalRecoveryEvidence(crossScope), false);

  const duplicate = {
    ...valid,
    diagnostic: {
      ...valid.diagnostic!,
      recordReferences: [valid.diagnostic!.recordReferences[0]!, valid.diagnostic!.recordReferences[0]!],
    },
  };
  assert.equal(await verifyThermalRecoveryEvidence(duplicate), false);
});
