# Planetary Thermal Application Lifecycle

## Ownership

Create one `PlanetaryThermalApplicationLifecycle` for the application runtime. It prevents duplicate activation of the same `bodyId` within that lifecycle instance and owns the active planet sessions.

The helper `openPlanetaryThermalPersistenceForBody(bodyId, options)` creates a body-specific IndexedDB database name:

`cosmo-riders-planetary-thermal:<encoded-body-id>`

This is required because persistence scope keys (`global`, `regional:<id>`) are intentionally local to a planet database. Never share one un-namespaced database between different planets.

## Construction

Provide three host dependencies:

- `openPersistence(bodyId)`: normally delegates to `openPlanetaryThermalPersistenceForBody`.
- `createRuntime(persistence)`: creates `createPlanetaryThermalRuntime({ policy, persistence, prepareBatch })`. Production defaults use the bounded Rust/WASM Worker pool and Rust validator.
- `createInitialSnapshot(scope)`: supplies a valid initial Global or Regional reservoir snapshot only when that scope has never been persisted.

Example wiring:

```ts
const lifecycle = new PlanetaryThermalApplicationLifecycle({
  openPersistence: bodyId => openPlanetaryThermalPersistenceForBody(bodyId, {
    createTransactionId: () => crypto.randomUUID(),
  }),
  createRuntime: persistence => createPlanetaryThermalRuntime({
    policy: thermalPolicy,
    persistence,
    prepareBatch: prepareThermalBatch,
  }),
  createInitialSnapshot: createInitialThermalSnapshot,
});
```

## Activation and planet switching

Call `activate({ bodyId, activeRegionIds })` when entering a planet's simulation. Activation:

1. Reserves the body ID immediately, so concurrent activation cannot create a second runtime.
2. Opens the body's isolated IndexedDB database.
3. Recovers and verifies the Global checkpoint+journal chain.
4. Loads only the explicitly active Regional scopes.
5. Initializes a scope only when it is genuinely absent; corruption is never overwritten.
6. Creates the runtime after successful recovery.

To switch planets, await `deactivate(previousBodyId)`, then activate the next body. Different planets use separate databases and independent snapshots.

## Ticks and lazy Regional loading

Call `session.tick({ activeRegionIds, targetGameMicros, signal? })` for each bounded simulation tick.

A Regional snapshot is loaded (or initialized) the first time its ID becomes active. Already loaded inactive regions may remain cached in memory, but the scheduler receives only the active IDs and does not continuously simulate inactive regions.

After a successful coordinator result, only committed snapshots replace the session's in-memory Global/Regional snapshots. Rejected scopes retain their previous snapshot. The round-robin Regional cursor is retained between ticks.

## Shutdown

`session.close()`:
- aborts an in-flight tick;
- waits for that tick to settle;
- disposes the runtime and its owned Worker pool;
- closes the IndexedDB connection;
- releases the body's active-session reservation.

Use `lifecycle.dispose()` when the owning application runtime shuts down. Use `deactivate(bodyId)` for a planet switch.

## Scope and limitations

- Exactly Global and Regional simulation scopes; no Local scale.
- A lifecycle instance prevents duplicate runtime activation for the same body ID. Cross-tab ownership/lease coordination is a separate future concern.
- IndexedDB commits are durable per scope; closing a session does not need a special final write because every accepted tick is already committed atomically.
- Offline catch-up is bounded and runs lazily when a planet is activated; see the section below.
- Rendering resources and texture caches remain outside this simulation lifecycle.


## Bounded offline catch-up

Pass `currentGameMicros` to `activate()` to reconcile the planet's persisted simulation time before activation completes. The default catch-up budget is at most 8 scheduler steps and 12 ms of wall-clock time; callers may provide a stricter or larger explicit `catchUpBudget`.

The session exposes `catchUp({ targetGameMicros, activeRegionIds, budget, signal? })` and `catchUpResult`. Results are:
- `complete`: Global and the supplied active Regional scopes reached the target time;
- `budget-exhausted`: the bounded budget ended while some scopes remain behind;
- `blocked`: a scheduler, validation, or persistence failure prevented further progress.

Each scheduler step uses the existing max-step, event and reservoir budgets. Every successful step is independently validated and transactionally committed before the next step. Therefore a budget stop, tab close, or later activation resumes from the last committed checkpoint/journal head; no partial in-memory catch-up is treated as durable.

Global is always considered. Only Regional IDs supplied as active are caught up; inactive regions remain dormant and are reconciled when they next become active. If a tick commits some scopes but another scope is rejected, committed scopes keep their progress and catch-up stops with the rejected scope reported.

The host's `prepareBatch` implementation remains responsible for deterministic forcing and event generation. Events that affect visible outcomes must be derived from stable planet/region seeds and simulation-time intervals, not wall-clock randomness. The catch-up wall-clock budget controls only when work pauses; it must not influence generated physical results.

The wall-clock limit is checked between scheduler steps, so one already-running bounded step may finish after the nominal limit. Catch-up does not reconstruct every unobserved physical event: it advances the configured approximate thermal model in bounded deterministic intervals.


## Deterministic planetary event scheduling

`contracts/deterministic-event-scheduler.ts` provides a pure planning layer for event streams. Each stream is identified by a stable `eventTypeId`, cadence in game microseconds, and an importance class. Its phase is derived from the unsigned 64-bit planet seed, Global/Regional scope, and event type using a fixed FNV-1a 64-bit hash. Occurrence IDs are derived from the same identity plus the cadence bucket.

- Significant events are emitted individually up to a per-stream budget. The returned next-bucket cursor allows a later call to resume without repeating emitted occurrences.
- Background events are folded arithmetically into exact count, first-occurrence and last-occurrence summaries. Long inactive intervals do not require iterating every background occurrence.
- The interval is open at its start and closed at its end: `(intervalStartGameMicros, intervalEndGameMicros]`.
- Definitions are sorted by stable event type ID before planning; output ordering is deterministic.
- Invalid seeds, scopes, intervals, duplicate definitions, cursors and budgets are rejected without partial plans.

This stage only plans occurrences. It does not invent event rates, define environmental physics, mutate reservoirs, or apply event effects. The host must supply physically/ gameplay justified cadences and must integrate the returned plan into its deterministic batch-preparation path. Significant event IDs are recorded in the same atomic persistence transaction as the affected thermal snapshot. Checkpoint compaction carries the applied-event ledger forward, and recovery rejects duplicate identities across the checkpoint and retained journal. Background aggregates are summaries, not individual replayable events.


## Significant event execution and idempotency

`thermal-event-execution.ts` converts scheduled significant events into a bounded, same-scope `ThermalTransferBatch`. A host-supplied pure `resolveEffects` function maps each domain event to one or more physically justified thermal transfers; the executor does not invent energy values or environmental coefficients.

- Transfer event IDs are derived from the source event ID and effect index.
- The batch carries `sourceEventIds`, identifying the domain events represented by its thermal effects, and the complete `nextEventCursors` set returned by the matching scheduler plan.
- Events already present in the recovered applied-event ledger are skipped. Duplicate IDs in the input, malformed timestamps, empty effects, invalid energy, and exceeded budgets fail closed without returning a partial batch.
- The returned batch is passed through the existing Rust/WASM thermal transfer executor and candidate validator.

The persistence contract stores applied source IDs with each journal transaction. IndexedDB checks them against both the current checkpoint ledger and retained journal entries inside the same read-write transaction that advances the authoritative head. A repeated source event is rejected even if it arrives in a different transaction or after checkpoint compaction.

Checkpoint creation merges all covered event IDs and the latest complete event-cursor set into the new checkpoint before pruning journal rows. Recovery reconstructs the applied-event ledger and latest cursor set in journal sequence order, and rejects duplicate source IDs or malformed cursors across the checkpoint and journal. Existing records without the optional ledger field remain readable as empty-ledger legacy records.

The host must use the recovered `appliedEventIds` and `eventCursors` when building the next scheduling/execution plan and must commit the returned batch and candidate snapshot together. Cursor state and applied identities therefore advance atomically with the thermal state. The guarantee is scoped to this thermal persistence database and source-event IDs; it is not a cross-database or cross-tab lease mechanism. Background aggregate summaries are not executable individual events.


### Idempotency ledger retention

The current applied-event identity ledger is intentionally conservative: it retains significant source-event IDs across checkpoints so a replay of an older event is still rejected. Its storage size therefore grows with the number of significant events. IndexedDB commit checks the checkpoint ledger plus retained journal entries before accepting new IDs; checkpointing reduces journal scan work but does not yet compact the identity set. A future bounded compaction policy may replace old IDs with validated per-stream high-water cursors only after the scheduler guarantees that earlier buckets can never be reintroduced. Until then, do not discard applied IDs merely to reduce storage.


## Thermal event runtime integration

`createPlanetaryThermalRuntime` now accepts an optional `eventModelForScope` provider. When configured, every scheduled Global/Regional job performs the following inside the coordinator's existing prepare/execute/validate/commit transaction:

1. Prepare the host's ordinary thermal transfer batch.
2. Load and verify the authoritative recovered scope, including applied source-event IDs and the last committed event cursors.
3. Require the recovered snapshot to match the exact opening snapshot being processed.
4. Ask the host for the planet seed, event definitions, bounded scheduling/execution budgets, and a pure deterministic `resolveEffects` model.
5. Run `planDeterministicPlanetaryEvents` over the exact job interval using recovered cursors.
6. Convert significant events to thermal transfers with `buildThermalEventExecutionPlan`, skipping IDs already in the durable ledger.
7. Merge those transfers and the complete next cursor set into the same batch sent to the Rust/WASM Worker.
8. The existing Rust/WASM execution, Rust candidate validation, and IndexedDB compare-and-commit persist the candidate, event identities and cursor advancement together.

The event provider is opt-in and must be supplied by the host. It must provide physically justified definitions and deterministic effects; the runtime does not invent event rates, reservoir mappings, energy magnitudes, or coefficients. A missing durable recovery API is a hard rejection when event integration is enabled. A changed opening snapshot is also rejected rather than scheduling from stale cursors.

Only significant events are currently executable. Background aggregates remain analytical summaries and are not silently converted into physical transfers. The event planner's per-definition and execution budgets bound work. Global and Regional scopes use their own recovered cursors and applied-event ledgers; there is no Local scope.


## Authoritative cross-tab recovery

Lease acquisition is followed by verified recovery of Global and all requested active Regional scopes. The session retains recovered metadata per scope: snapshot, revision, journal sequence, applied event IDs, and event cursors.

Before each tick, it verifies the exact lease owner and fencing generation against IndexedDB and reloads those scopes from checkpoint+journal. It replaces in-memory snapshots with recovered heads. After a successful tick, it reloads durable state again, including event identities and scheduler cursors. A stale or unverifiable lease rejects the tick and schedules session shutdown.

Inactive Regional scopes are not loaded or advanced until active. There is no Local scope.

## Recovery activation gate and Regional quarantine

Activation is fail-closed for Global state and scope-isolated for Regional state:

1. Global checkpoint+journal recovery is completed and verified before a simulation runtime is created. A missing Global scope may be initialized; any existing but invalid Global chain aborts activation. The lifecycle never replaces corrupt persisted data with an initial snapshot.
2. Requested Regional scopes are recovered independently. A scope whose checkpoint/journal chain or authoritative head is corrupt is placed in an in-memory quarantine for this session. Its IndexedDB checkpoint and journal records are left untouched.
3. Healthy Regional scopes remain available. A quarantined region is omitted from the session's loaded Regional snapshots and cannot be passed to `tick` or offline catch-up. The runtime is not called for a request containing a quarantined region.
4. The session exposes `quarantinedRegionalIds`, `getRegionalQuarantineReason(regionId)`, and `retryQuarantinedRegion(regionId)`. Retry is explicit and read-only: it re-runs verified recovery after an external repair or migration. The quarantine is cleared only after recovery succeeds.
5. A failed retry preserves quarantine. Transient storage/lease failures are not silently interpreted as an empty scope; only recognized persisted-state integrity failures are Regional-quarantined. Unknown failures still abort activation or the current operation.

The initial quarantine implementation was session-local. The durable IndexedDB registry described below supersedes that temporary stage; the original corrupt checkpoint/journal bytes remain available for diagnostics and repair.
## Durable Regional quarantine registry

IndexedDB schema version 3 adds the `thermalQuarantines` object store. It is separate from `thermalHeads`, `thermalCheckpoints`, and `thermalJournal`; quarantine operations never rewrite, compact, or delete authoritative thermal history.

Each record is versioned (`schemaVersion: 1`) and contains the Regional scope, a bounded diagnostic reason, and the first detection timestamp. The database itself is already isolated per `bodyId`, so records are planet-local and use the same `regional:<id>` scope identity.

Activation reads the registry after acquiring the planet lease. A persisted quarantine remains effective after page reload or browser restart: that region is not loaded or passed to the simulation until an explicit `retryQuarantinedRegion(regionId)` succeeds.

Quarantine writes and compare-and-delete clears are fenced by the current IndexedDB lease token. Clearing compares the expected record fields inside one read-write transaction; stale metadata cannot clear a newer quarantine. The record is removed only after checkpoint+journal recovery and authoritative-head validation succeed. A failed recovery leaves the record intact.

If the metadata store is missing or invalid, activation fails closed rather than assuming the region is healthy. Version 2 databases are upgraded by adding the new object store without changing existing checkpoint, journal, head, transaction, or lease records.

## Read-only quarantine recovery diagnostics

`PlanetaryThermalPersistenceRuntimeAdapter.inspectRecovery(scope)` produces a metadata-only diagnostic report for one Global or Regional scope. It reads the persisted head, checkpoint and journal through the store's read-only `load` operation, then validates the checkpoint → journal chain and compares the recovered result with the authoritative head.

Statuses distinguish:
- `healthy`: the complete chain and authoritative head agree;
- `missingCheckpoint` / `missingHead`: required persisted anchor or head is absent;
- `corruptCheckpoint`: checkpoint validation failed;
- `corruptJournal`: a journal entry, sequence, revision chain, event identity or cursor failed validation;
- `authoritativeHeadMismatch`: the recovered chain does not match the stored head;
- `inspectionFailed`: storage access or diagnostic evaluation itself failed.

The report includes checkpoint revision/sequence, journal entry and replay counts, authoritative/recovered head summaries, and a bounded failure code/detail. It deliberately does not export raw checkpoint or journal payloads; raw evidence export is a separate later step.

Inspection is strictly read-only. It does not acquire a repair lease, clear quarantine, initialize missing scopes, write audit records, alter checkpoint/journal/head data, or retry recovery automatically. A healthy report is evidence that the current chain validates at inspection time; it is not authorization to clear quarantine or perform repair. Reports are observational and may become stale after another authorized writer changes storage.

## Raw quarantine recovery evidence export

`PlanetaryThermalPersistenceRuntimeAdapter.exportRecoveryEvidence(scope)` creates a versioned forensic bundle from one read-only IndexedDB transaction. The IndexedDB store reads the raw stored head, checkpoint, ordered Regional/Global journal records and (for Regional scopes) quarantine metadata. Internal storage keys such as `scopeKey` are retained rather than stripped by the normal recovery adapter.

The bundle contains:
- format identifier and schema version;
- export timestamp and requested Global/Regional scope;
- original stored records, including storage metadata;
- SHA-256 digest over the canonical JSON representation of the complete payload.

`verifyThermalRecoveryEvidence(bundle)` recalculates the digest without opening persistence. Object keys are canonicalized for stable hashing; array order is preserved. Unsupported/non-JSON values, cycles and non-finite numbers fail closed. The returned bundle is deeply frozen to prevent accidental in-memory edits.

Export reads the raw source records through a readonly IndexedDB transaction, then writes the sealed bundle to the separate `thermalRecoveryEvidence` object store. The archive write is transactional and does not acquire a simulation lease, initialize missing data, clear quarantine, repair records, or modify authoritative Head, checkpoint, journal, or quarantine records. A missing raw-evidence reader or archive writer is an explicit unsupported error; the adapter does not silently fall back to a transformed recovery view.

Archive entries are immutable and idempotent by evidence ID, scope, capture timestamp, and digest. Reusing an ID for different evidence is rejected. Reads and scope-filtered or global listings validate the stored record shape, storage scope key, timestamp, digest metadata, and complete SHA-256 payload. Malformed or tampered archive records fail closed with a typed IndexedDB integrity error rather than escaping as an unhandled property-access exception. Archive corruption does not authorize changes to the source thermal state.

The digest detects accidental or post-export modification; it is not a digital signature and does not prove who created the bundle. Evidence remains available after browser restart and must be retained by the caller if needed for later repair or audit.

### Bounded evidence archive retention

`pruneRecoveryEvidence(policy)` provides explicit, bounded cleanup for the forensic archive only. It never modifies authoritative Head, Checkpoint, Journal, quarantine, repair audit, or durable repair backup records.

The caller supplies:
- `maxEntries` and `maxBytes`: archive targets;
- `minRetainedPerScope`: newest records always kept for each Global/Regional scope;
- `olderThanUnixMs`: only records strictly older than this timestamp are eligible;
- `maxDeletesPerRun`: hard upper bound on deletions in one transaction.

Before deletion, every archive bundle is SHA-256 verified. The method then opens one read-write transaction, rechecks that the archive has not changed since verification, validates quarantine metadata, and performs the selected deletions atomically. Every record belonging to a Regional scope with durable quarantine is pinned; it is never a deletion candidate. For all other scopes, the newest configured number of entries are pinned. Candidates are ordered oldest-first with evidence ID as a deterministic tie-breaker.

The result reports examined/remaining counts, estimated UTF-8 bytes before/after, deleted IDs, quarantined scopes and `overBudget`. Byte counts are serialized-record estimates, not browser quota measurements. If protected/new records prevent the target from being met, the operation leaves them intact and reports `overBudget: true`; it does not bypass the age cutoff, per-scope floor, quarantine pin, or per-run deletion limit to force a target. Repeated calls can make bounded progress when eligible records remain.



## Controlled repair preflight and verified backup

`PlanetaryThermalPersistenceRuntimeAdapter.prepareRepairPreflight(scope, evidence)` is a read-only gate before any controlled repair can be designed or executed. It reads the current raw head, checkpoint, ordered journal and Regional quarantine metadata in one IndexedDB readonly transaction, then:

1. Verifies the supplied evidence bundle SHA-256 and requested scope.
2. Requires every present source record to belong to the requested scope. Regional repair requires a valid matching durable quarantine record; Global records cannot contain Regional quarantine metadata.
3. Re-seals the current raw snapshot using the original evidence timestamp and compares its digest with the supplied evidence. A stale export is rejected as `sourceChanged`.
4. Diagnoses that exact raw snapshot. Healthy state, failed inspection and a missing checkpoint are not repair candidates. A missing authoritative head, corrupt checkpoint/journal or head mismatch can proceed to preflight.
5. Creates a separate deeply frozen in-memory backup bundle and verifies its SHA-256 before returning a `ready` plan.

The plan only authorizes the next design step. Regional preflight requires a matching durable quarantine record. Global state has no Regional quarantine record by design and is gated by its diagnostic status instead. It does not contain a repair algorithm and cannot execute a repair. It requires an exclusive lease and a fresh source revalidation inside the eventual repair transaction. No checkpoint, journal, head, quarantine or other IndexedDB record is written or modified by preflight. The backup exists only in memory until the caller explicitly exports or stores it through a separately designed mechanism; it is not a durable on-disk or IndexedDB backup.

Statuses are `ready`, `invalidEvidence`, `scopeMismatch`, `sourceChanged`, `backupVerificationFailed`, `diagnosticRejected` and `preflightFailed`. A successful preflight is a point-in-time authorization to design a controlled repair, not a guarantee that the source remains unchanged afterwards.


## Controlled Head repair transaction and durable audit trail

The first controlled execution path repairs only the authoritative Head when the checkpoint and journal independently form a valid recovery chain and diagnostics report `missingHead` or `authoritativeHeadMismatch`. Corrupt or missing checkpoints and corrupt journals are deliberately rejected by execution; they need a separate recovery source and are not reconstructed from incomplete data.

`executeControlledRepair` validates the original Evidence Bundle and the immutable preflight backup, confirms that both describe the same raw records, re-runs recovery and diagnostics, and acquires the global exclusive lease. The IndexedDB transaction then re-reads the raw Head, Checkpoint, ordered Journal, Regional Quarantine and lease. It compares the complete raw snapshot with the verified evidence and validates the lease owner, generation and expiry before any write.

A successful transaction writes the reconstructed authoritative Head from the validated checkpoint+journal result, stores the verified raw Evidence backup in `thermalRepairBackups`, stores a durable metadata record in `thermalRepairAudits`, and removes the Regional quarantine record. Checkpoint and Journal remain untouched.

All writes and quarantine removal share one IndexedDB transaction. A fault at any injected write boundary aborts the entire transaction. The source comparison and lease fencing are performed inside that same transaction, preventing a stale preflight or expired lease from authorizing a repair. Global repairs do not require Regional quarantine metadata.

Database schema version 5 adds the two repair stores. `listRepairAudits(scope?)` returns metadata-only audit records; `readRepairBackup(repairId)` retrieves the persisted evidence backup and verifies its SHA-256 before returning it. The backup is durable and separate from the authoritative simulation records.

This stage does not rewrite a corrupt checkpoint or journal, replay physics, alter thermal values, or clear quarantine after a failed transaction. The supported operation restores only the Head that is mathematically derivable from an intact checkpoint+journal chain.


## Recovery evidence retention maintenance

The application lifecycle can opt into periodic archive retention through `recoveryEvidenceMaintenance` (`intervalMs` and a bounded `ThermalRecoveryEvidenceRetentionPolicy`). The timer is session-owned and disabled unless configured. Each pass is skipped while a simulation tick is active, revalidates the current IndexedDB lease generation before destructive work, and delegates to the transactional archive-pruning operation. Concurrent requests are coalesced into one pass. A tick cannot begin while maintenance is in flight, and session close stops the timer and waits for an already-started maintenance transaction before releasing the lease and closing persistence. Retention failures are returned as a bounded diagnostic result; they do not mutate simulation state or automatically close a healthy session. Quarantined Regional evidence remains pinned by the storage-level retention policy.


### Recovery evidence maintenance diagnostics

Each session exposes a read-only `recoveryEvidenceMaintenanceDiagnostics` snapshot. It reports total attempts, completed/skipped/failed runs, lease losses, consecutive failures, and the timestamp of the last successful pass. A bounded in-memory history retains the latest 32 actual attempts with run ID, start/finish timestamps, duration, and the typed result (including bounded failure reason or retention report). Concurrent callers share one in-flight attempt and therefore do not create duplicate history entries. A successful pass resets the consecutive-failure counter; a failed pass or lease loss increments it. Diagnostics are observational and session-local: they are not persisted to IndexedDB and do not alter archive or simulation records.

### Recovery evidence maintenance backoff and circuit breaker

Archive maintenance uses bounded exponential backoff after failed retention passes. The base delay is the configured maintenance interval; each consecutive failure doubles the delay up to `maxBackoffMs` (default 15 minutes). A successful pass clears the failure streak and makes the next scheduled interval eligible again. Skipped calls caused by an active backoff do not count as failures.

The circuit opens after `failureThreshold` consecutive failed passes (default 3). While open, both timer-driven and explicit maintenance calls are skipped. The open period lasts at least `circuitCooldownMs` (default 60 seconds) and is never shorter than the current bounded backoff. Once the cooldown expires, the circuit enters half-open and permits one probe; concurrent callers coalesce into that same in-flight attempt. A successful probe closes the circuit and resets backoff. A failed probe increments the failure streak and opens a new cooldown.

The optional settings are validated at session creation: `failureThreshold` must be a positive safe integer, `maxBackoffMs` must be at least the maintenance interval, and `circuitCooldownMs` must be at least one second. The defaults preserve opt-in behavior: no maintenance runs unless `recoveryEvidenceMaintenance` is configured. Diagnostics expose the circuit state, open-until timestamp and next eligible timestamp. This mechanism only throttles archive retention; it does not pause or modify Global/Regional simulation state. Lease loss remains a terminal session-ownership failure, not a retryable archive error.

