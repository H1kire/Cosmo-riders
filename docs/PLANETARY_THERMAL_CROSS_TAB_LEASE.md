# Planetary Thermal Cross-Tab Lease & Fencing Foundation

The per-planet thermal IndexedDB database now owns one durable lease record. A lease contains an owner ID, monotonically increasing fencing generation, heartbeat timestamp, and expiry timestamp.

## Rules
- One active owner per planet database; Global and Regional jobs therefore cannot be independently owned by competing tabs.
- Acquisition rejects a different owner while the lease is unexpired.
- An expired lease may be taken over; takeover increments the fencing generation.
- Renewal and release require an exact owner ID + generation match. Renewal rejects an already-expired lease.
- A thermal commit carrying a lease token reads the lease record inside the same IndexedDB readwrite transaction that updates the head, journal, and transaction identity. A stale tab cannot pass a preflight check and then write after takeover.
- A commit that omits a token retains legacy behavior. Production lifecycle integration must acquire a lease and pass the token on every commit; the next integration step wires this requirement automatically.
- IndexedDB is authoritative. BroadcastChannel may later provide notifications, but is not a correctness dependency.

## API
PlanetaryThermalIndexedDbStore exposes acquireLease(ownerId, ttlMs), renewLease(token, ttlMs), and releaseLease(token). ThermalPersistenceCommit.leaseToken enables atomic fencing.

The database schema defaults to version 2 and creates the lease store during upgrade. Existing version-1 thermal data remains in its original stores.

## Boundaries
This stage supplies persistence-level ownership and fencing primitives. Automatic heartbeat scheduling, lifecycle activation rejection, abort-on-lease-loss, and guaranteed release on session close are wired in the next integration step. No Local simulation scale is introduced.