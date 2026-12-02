# Planetary Thermal IndexedDB Storage Backend

## Storage layout

Database: `cosmo-riders-planetary-thermal`, schema version 5.

| Object store | Key | Purpose |
|---|---|---|
| `thermalHeads` | `scopeKey` | Current authoritative snapshot, revision and journal sequence |
| `thermalCheckpoints` | `scopeKey` | Recovery anchor for one scope |
| `thermalJournal` | `[scopeKey, sequence]` | Ordered committed snapshots and transfer batches |
| `thermalTransactions` | `transactionId` | Global idempotency reservation |
| `thermalLeases` | `key` | Cross-tab lease and fencing generation |
| `thermalQuarantines` | `scopeKey` | Durable Regional recovery quarantine |
| `thermalRepairAudits` | `repairId` | Immutable metadata for completed controlled repairs |
| `thermalRepairBackups` | `repairId` | SHA-256-verifiable raw evidence backup for each repair |

Scopes are stored independently as `global` or `regional:<u32>`. There is no Local scope.

## Atomic commit

`PlanetaryThermalIndexedDbStore.commit()` opens one read-write IndexedDB transaction spanning heads, journal and transaction identities. Within that transaction it:

1. Reads the current head and checks the expected revision.
2. Compares the stored opening snapshot with the caller's exact opening snapshot.
3. Rejects a previously used transaction ID.
4. Allocates the next monotonically increasing revision and per-scope journal sequence.
5. Adds the journal entry and transaction identity, then advances the head.

The browser commits all three writes together or none of them. A stale revision, mismatched opening snapshot or duplicate transaction ID returns `false`. Storage failures reject with `ThermalIndexedDbError`.

A supplied AbortSignal aborts the IndexedDB transaction. The backend returns `false` for an interrupted commit; IndexedDB rolls back the head, journal and idempotency reservation together.

## Bootstrap and recovery

Call `initialize(scope, snapshot)` once for each scope to create revision 0 and its sequence-0 checkpoint. Existing scopes are not overwritten.

`load(scope)` returns the head, checkpoint and ordered journal entries for that scope. The existing `recoverThermalPersistence()` validator remains responsible for validating the checkpoint-to-journal chain; this backend does not silently repair corrupt records.

## Checkpoint compaction

`checkpoint()` checks both expected revision and expected journal sequence in one read-write transaction. It writes the new checkpoint and deletes journal entries covered by that checkpoint atomically. A concurrent commit causes the checkpoint request to return `false`.

## Boundaries

- Browser IndexedDB is the durable store; it is subject to browser quota, eviction and user-cleared site data.
- This backend is host-side only. Workers never receive the database handle.
- Global and Regional records remain separate; cross-scope thermal boundary reconciliation is not implicit.
- Offline catch-up and cross-device synchronization are outside this backend. IndexedDB schema upgrades create newly introduced stores without replacing existing scope records.
- Tests use Node's built-in IndexedDB implementation when available and skip only when the runtime does not expose it.


## Crash-recovery fault injection

The store exposes an optional deterministic `faultInjector` test seam. Production callers should omit it. Returning `true` at a named transaction point aborts the active IndexedDB transaction.

The IndexedDB tests inject faults after each individual commit write (journal, transaction identity, head) and during checkpoint compaction (after checkpoint write and after the first journal deletion). Each test reloads the durable view and verifies IndexedDB rolled the entire transaction back: no partial head, journal, transaction identity, checkpoint, or journal pruning is visible. Commit retries also prove that an aborted transaction ID remains reusable.

A fencing test expires one tab's lease, acquires a higher-generation lease in another tab, verifies the stale owner cannot commit, and confirms the new owner can commit. These tests exercise transactional rollback and lease fencing, not actual browser-process termination or power-loss behavior; browser-level crash testing remains a separate integration task.


## Controlled recovery repair

Schema version 5 adds durable repair audit and backup stores. The controlled repair path is deliberately narrow: it can reconstruct a missing or mismatched authoritative Head only when the existing checkpoint and journal form a valid recovery chain.

The adapter verifies the preflight evidence and backup, acquires the exclusive cross-tab lease, then asks the store to perform a single read-write transaction. That transaction rechecks the exact raw source records and lease fencing token, writes the recovered Head, persists the verified raw backup and audit metadata, and removes Regional quarantine. The checkpoint and journal are not rewritten.

If the source changed, the lease expired, a repair ID was already used, or any write fails, the transaction is rejected or rolled back as a unit. `readRepairBackup(repairId)` verifies the persisted evidence digest before returning it. Corrupt checkpoints and journals remain quarantined; this Head-only repair operation never fabricates a replacement chain.


## Post-commit repair verification

`PlanetaryThermalPersistenceRuntimeAdapter.verifyRepairCommit(repairId)` performs a read-only verification pass after controlled repair. It reloads the persisted audit and backup, verifies the backup SHA-256 seal, checks that the backup's prior Head matches the audit, reads the current raw IndexedDB records, validates the checkpoint+journal chain, and compares both the recovered state and authoritative Head with the audit's restored Head.

The preflight backup retains the source evidence export timestamp so its digest is identical to the source evidence digest recorded in the audit. This makes both digest fields independently checkable against the persisted backup.

Verification statuses are explicit: `verified`, `auditMissing`, `backupMissing`, `backupCorrupt`, `repairedHeadMismatch`, `recoveryChainInvalid`, `quarantineStillPresent`, `sourceEvidenceMismatch`, and `verificationFailed`. Verification never writes, repairs, clears quarantine, or alters backup/audit records.

A successful repair response is not treated as proof of durable correctness. Callers can run verification after a browser restart. If a commit completed but its response was lost, verification can establish the durable result from the audit and backup; the original execution response may still have reported failure. Duplicate repair retry/idempotency remains a separate concern.
