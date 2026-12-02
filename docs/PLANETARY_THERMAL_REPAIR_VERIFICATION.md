# Planetary Thermal Repair Commit Verification

## Purpose

A controlled repair transaction returning `committed` confirms that IndexedDB accepted one atomic write transaction. It is not, by itself, an independent post-commit integrity proof. Call `PlanetaryThermalPersistenceRuntimeAdapter.verifyRepairCommit(repairId)` to verify the durable result from fresh readonly reads.

## Verification sequence

1. Locate the durable audit by repair ID.
2. Load the durable evidence backup and verify its SHA-256 payload seal.
3. Require the audit source and backup digests to match the sealed source snapshot.
4. Compare the backup's prior Head with the prior Head recorded in the audit.
5. Read current Head, checkpoint, journal and quarantine metadata from IndexedDB.
6. Require Regional quarantine to be absent after repair.
7. Replay the checkpoint and journal with the normal recovery validator.
8. Compare both the recovered Head and stored authoritative Head against the audit's restored Head and sequence.

The preflight backup uses the original evidence export timestamp. Because preflight first proves that the raw records have not changed, this preserves a verifiable source digest while storing a separately frozen evidence bundle.

## Statuses

| Status | Meaning |
|---|---|
| `verified` | Audit, backup, source provenance, recovery chain and repaired Head agree |
| `auditMissing` | No durable audit exists for the repair ID |
| `backupMissing` | The audit exists but its backup is absent |
| `backupCorrupt` | Backup digest is invalid or differs from the audit |
| `repairedHeadMismatch` | Current or recovered Head differs from the audited restored Head |
| `recoveryChainInvalid` | Checkpoint+journal cannot reconstruct a valid state |
| `quarantineStillPresent` | Regional quarantine remains after the supposed repair |
| `sourceEvidenceMismatch` | Source digest, scope, or prior Head does not match the sealed backup |
| `verificationFailed` | Storage or verification itself failed |

## Safety properties

- Verification is readonly. It never writes Head, checkpoint, journal, audit, backup, lease or quarantine.
- A failed verification never triggers an automatic repair or quarantine removal.
- Verification can run after closing and reopening the database or after a browser restart.
- If the repair transaction committed but its response was lost, a later verification can still establish the durable result from the audit and backup.
- This stage does not make duplicate repair execution idempotent; retry semantics remain a separate guarded change.
- The repair still only restores a missing or mismatched authoritative Head when the existing checkpoint+journal chain is valid. It does not reconstruct damaged checkpoints or journals.


## Idempotent retry semantics

A repair request uses `repairId` as its durable idempotency key.

- The first valid request may return `committed` after its atomic IndexedDB transaction.
- A retry with the same `repairId` is accepted as `alreadyCommitted` only when the existing audit, sealed backup, source digest, scope, diagnostic status, prior Head and restored Head all match the original request, and a fresh `verifyRepairCommit` returns `verified`.
- The retry does not acquire a new lease or write another Head, backup, audit, or quarantine mutation.
- Reusing an ID for another scope/source/repair result is rejected.
- An orphan backup without its audit is treated as an ID collision and is not overwritten.
- If the first response was lost after the IndexedDB transaction committed, a subsequent identical request can return `alreadyCommitted` from durable records.
- If the existing records cannot be independently verified, the retry fails closed. It does not attempt a second write.

This is operation-level idempotency, not a general retry of arbitrary repair inputs. The caller must retain the original evidence and preflight request for a retry. Re-exporting evidence after the repair changes the source snapshot and is intentionally not considered the same operation.
