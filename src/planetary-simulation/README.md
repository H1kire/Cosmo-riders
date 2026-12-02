# Planetary Simulation — TypeScript orchestration

This directory contains browser-side orchestration contracts and Worker execution. Rust remains the authoritative owner of numerical planetary state.

Implemented layers:
- typed contracts for planet definitions, snapshots, thermal reservoirs and transfer journals;
- deterministic Global/Regional thermal scheduling;
- bounded atomic thermal batch integration;
- bounded thermal Worker execution in Rust/WASM with revision/scope tagging and stale-result rejection;
- one-tick thermal coordinator with candidate validation and transactional compare-and-swap adapter boundaries;
- composed planetary thermal runtime wiring scheduler, bounded Rust/WASM Workers, Rust validation, and host-provided atomic persistence;
- hybrid thermal checkpoint/journal contracts with deterministic revision-chain recovery validation;
- browser IndexedDB persistence with per-scope heads, atomic head+journal+idempotency commits, abort rollback and checkpoint compaction;
- runtime persistence adapter that verifies checkpoint+journal recovery before exposing revisions, forwards transfer batches into atomic CAS commits, and supports recovered-state loading and checkpoint creation;
- application lifecycle manager with per-planet IndexedDB isolation, one live runtime per planet, Global startup recovery, lazy Regional loading, tick snapshot refresh, and orderly Worker/connection shutdown;
- browser page lifecycle binding that serializes `pagehide` shutdown and `pageshow` recovery, releases leases before BFCache suspension, and rejects stale activation races;
- physical event model lifecycle integration: exact configuration restore/validation, first-run explicit configuration, scope-bound provider injection into Thermal Runtime, lazy Regional default binding persistence, guarded configuration updates, and orderly configuration-store shutdown;
- production lifecycle runtime factory (`thermal-application-runtime-factory.ts`) that forwards the restored per-scope model provider into `createPlanetaryThermalRuntime` and refuses persistence adapters without transactional revision reads and atomic compare-and-commit;
- live tick consistency: per-scope Global/Regional commits, partial-failure isolation, retry from committed snapshots, durable source-event identity/cursor recovery, and multi-scope event integration tests;
- bounded, resumable offline thermal catch-up on activation, with per-step validation and transactional commits, max-step/event/reservoir budgets, and wall-clock pause limits;
- pure deterministic Global/Regional event scheduling from planet seed, scope, event cadence and game-time interval, with stable event IDs, resumable significant-event cursors, and arithmetic aggregation of background occurrences;
- bounded significant-event execution planning that maps domain events to validated thermal transfer proposals without inventing physical coefficients;
- runtime composition that reads recovered event IDs/cursors, schedules significant events per Global/Regional scope, resolves host-defined physical effects, and commits event transfers with the candidate snapshot;
- strict versioned physical event model registry with Global/Regional scope declarations, typed parameter contracts, explicit model selection, duplicate stream detection, and a runtime provider adapter;
- per-planet physical model configuration persistence with exact descriptor/parameter/planet-seed/budget snapshots, Global/Regional version pinning, IndexedDB CAS revisions, restart validation and explicit migration;
- durable source-event idempotency ledger and deterministic event cursors committed atomically with thermal snapshots, carried through IndexedDB checkpoint compaction, and verified during recovery;
- Rust/WASM thermal snapshot validation and atomic transfer execution bridges for Global and Regional reservoir state.

Responsibilities reserved for later stages:
- concrete physical event model implementations, calibrated parameter values and their provenance (the registry validates contracts but does not invent or scientifically validate coefficients);
- concrete thermal forcing and exchange-proposal generation;
- complete planetary snapshot and transition validation through WASM;
- automatic IndexedDB schema migration policy;
- full planetary environment simulation loop and Global/Regional reconciliation.

Rules:
- exactly two simulation scopes: Global and Regional; no Local tier;
- inactive regions are not continuously simulated;
- Workers never persist state directly;
- every commit must atomically compare the revision associated with its exact opening snapshot;
- Rust validation is authoritative; TypeScript only transports contracts and formats diagnostics;
- rendering, mesh/LOD, texture pages and GPU caches are derived presentation data, not authoritative planetary state.


## Cross-tab ownership

The application lifecycle acquires one IndexedDB lease per planet before activation, renews it with a bounded heartbeat, and stops the session if ownership is lost. The lease fencing generation is checked atomically on every thermal persistence commit. See `docs/PLANETARY_THERMAL_CROSS_TAB_LEASE.md`.


### Cross-tab lease observation and notifications
- `getLeaseStatus(ownerId)` reads the lease record directly from IndexedDB and distinguishes free, expired, locally owned, and remotely owned states.
- `ThermalLeaseCoordinator` provides optional BroadcastChannel notifications for lease acquired/renewed/released/lost events. Notifications are hints only; consumers must re-read IndexedDB before changing ownership or reusing state.
- Environments without BroadcastChannel continue to work through IndexedDB polling/status reads.


- cross-tab lifecycle notification integration: per-planet BroadcastChannel notices are emitted on lease acquire/heartbeat/release/loss; foreign notices trigger an authoritative IndexedDB status check and stale sessions stop before further work.


- authoritative cross-tab recovery: after lease acquisition and before each tick, Global and active Regional state is reconstructed from verified checkpoint+journal data, including revision, applied event IDs and deterministic event cursors; stale lease generations reject work.


## Event replay and recovery verification

The event execution tests assert that a source event already present in the recovered identity ledger is skipped before its physical effect resolver is called. Runtime integration tests restore the ledger and cursor set, execute a replayed interval without emitting a duplicate transfer, persist the recovered cursor set atomically, and plan the following interval from that cursor. Checkpoint compaction tests verify that applied IDs and cursor state survive journal truncation.

The idempotency guarantee is scoped to each durable Global or Regional stream and depends on atomic snapshot+journal+event-ledger commits. It does not claim exactly-once execution for side effects outside this persistence transaction.


## Browser page lifecycle binding

`ThermalBrowserLifecycleBinding` connects an application lifecycle instance to browser page events. Start it after the host has selected the current planet; provide `eventTarget: window` and a resolver for the current `PlanetaryThermalActivation`. `pagehide` queues orderly session shutdown and lease release. `pageshow` reopens the selected planet and runs the normal lease-acquisition plus authoritative checkpoint/journal recovery path before exposing a session. Transitions are serialized, duplicate pageshow events are idempotent, and a pagehide racing a pending activation invalidates that activation. Call `stop()` when the owning application shell is disposed.

This event bridge improves normal navigation and BFCache behavior. Browsers do not guarantee that `pagehide` runs during process termination, power loss, or a forced kill. Those cases rely on IndexedDB transaction atomicity, lease expiry/fencing, and recovery on the next activation. The bridge is an exported integration point; the main application entry point must explicitly instantiate it with the actual selected-planet provider.
