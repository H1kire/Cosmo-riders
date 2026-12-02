# Planetary Thermal Cross-Tab Lease & Lifecycle Integration

The application lifecycle now acquires a per-planet IndexedDB lease before loading or initializing thermal state. A competing tab is rejected with `thermalPlanetAlreadyOwnedByAnotherTab` while another owner has a live lease.

## Runtime behavior
- Default lease TTL is 15 seconds; heartbeat runs every 5 seconds. Both values are configurable through `crossTabLease` and validated so the heartbeat interval is less than half the TTL.
- Every active session renews its lease periodically. A failed renewal or uncertain ownership closes the session, aborts an in-flight tick, waits for it to settle, then releases the lease and disposes runtime/persistence resources.
- Normal deactivation stops the heartbeat, aborts and awaits active work, releases the exact owner+generation lease, and then closes persistence.
- A crash cannot run release; the lease expires and another tab may acquire it. IndexedDB fencing remains the final protection against writes from the stale owner.
- A fresh owner ID is generated per activation by default; hosts/tests may inject `createOwnerId`.

## Scope and limitations
One lease covers the entire planet database, so Global and all Regional scopes share a single owner. This prevents duplicate cross-tab scheduling without introducing a Local scale. IndexedDB remains authoritative; BroadcastChannel is not required.

Heartbeat failure is handled conservatively: the session stops rather than continuing with uncertain ownership. A future refinement may add visibility-aware heartbeat tuning and cross-tab status notifications, but correctness does not depend on either.

## Lease state observation and cross-tab notices

The IndexedDB store exposes `getLeaseStatus(ownerId)`. It returns one of:
- `free`: no lease record exists;
- `expired`: a retained lease record exists but its expiry has passed;
- `ownedByThisTab`: the caller owns a non-expired lease;
- `ownedByAnotherTab`: another owner holds a non-expired lease.

The read is performed against the authoritative `thermalLeases` object store. It does not mutate the lease or acquire it.

`ThermalLeaseCoordinator` optionally broadcasts typed `acquired`, `renewed`, `released`, and `lost` notices on a body-specific channel. The channel is an acceleration mechanism for UI/session awareness only: a notice can be delayed, duplicated, or missed, and must never authorize a commit or recovery. After receiving a notice, callers must query `getLeaseStatus`; commit fencing remains enforced atomically by IndexedDB.

If BroadcastChannel is absent or construction fails, the coordinator degrades to local notifications and IndexedDB status polling. It does not introduce another simulation scale or change Global/Regional state.


## Lifecycle notification integration

The application lifecycle creates one coordinator per activated planet. It publishes `acquired` after IndexedDB grants the lease, `renewed` after successful heartbeat, and `released` or `lost` during shutdown. Activation and active sessions subscribe to foreign-tab notices.

A foreign notice triggers an authoritative IndexedDB lease-status read. The session is closed only when the durable record no longer matches its exact owner and fencing generation, or when that check fails and ownership becomes uncertain. The notification itself never closes a session or grants ownership. Session shutdown aborts and awaits the active tick before releasing resources.


## Authoritative recovery after lease acquisition

After a new owner acquires the per-planet lease, the lifecycle refreshes Global and explicitly active Regional scopes from the verified checkpoint+journal chain before activation completes. It restores each scope's authoritative snapshot, revision, last sequence, applied significant-event IDs, and scheduler cursors.

Before every simulation tick, the session re-checks its exact owner and fencing generation in IndexedDB, then reloads active scopes from durable recovery. If ownership is absent, expired, unverifiable, or belongs to another generation, the tick is rejected and the session is shut down. BroadcastChannel is not used as recovery data.

After successful runtime commits, the session reloads durable heads again instead of treating returned candidate objects as final authority. This prevents stale in-memory snapshots or event cursors from being reused. Only Global and active Regional scopes are refreshed; inactive regions remain dormant until requested.
