# Planetary Physical Event Model Live Tick Integration & Consistency

## Scope

This stage verifies consistency across one live Thermal Runtime tick with one Global scope and multiple Regional scopes. It does not introduce new physical event coefficients or model registrations.

## Per-scope transaction boundary

Global and Regional jobs share a scheduler target time but retain independent authoritative revisions and persistence transactions. Each successful scope atomically commits:

- the candidate thermal snapshot;
- the exact transfer batch;
- applied source-event identities;
- the next deterministic event cursor set;
- the new scope revision and journal sequence.

There is deliberately no cross-scope all-or-nothing transaction. A failed Regional compare-and-swap does not roll back already committed Global or other Regional scopes. The coordinator reports each scope independently in scheduler order.

## Partial failure and retry

After a tick with mixed outcomes, the application session updates its in-memory snapshots only for committed scopes. Rejected scopes retain their prior snapshots. A subsequent tick therefore schedules already-committed scopes only if they still need simulation, and retries a rejected scope from its own unchanged authoritative opening state.

If another tab has advanced a rejected scope, its old opening snapshot fails the persistence revision check. The host must reload/recover that scope before retrying; it must not force a write using a stale revision.

## Event idempotency

The source-event identity ledger and event cursors are committed in the same transaction as the transfer batch and candidate snapshot. Recovery rebuilds both from the checkpoint and journal. Duplicate source-event identities are rejected by persistence/recovery, while an already committed scope is not scheduled again when its recovered snapshot is already at the requested target time.

Checkpoint compaction preserves applied identities and the latest complete cursor set. A failed transaction must leave all of these unchanged.

## Verification added

- Coordinator partial-failure test: Global and Regional 8 commit while Regional 3 fails CAS.
- Isolated retry test: the next tick schedules only Regional 3; successful scopes are not replayed.
- Interval test: jobs use contiguous, non-overlapping intervals from their own opening timestamps.
- Multi-scope runtime + persistence adapter test: Global and two Regional scopes each commit a distinct event identity, cursor, snapshot and revision, then recover those values from their own checkpoint/journal chains.

## Limits

- Scope transactions are independent; there is no distributed atomic commit across Global and Regional.
- This design guarantees durable per-scope consistency, not instantaneous cross-scope visibility at every CPU instruction.
- The scheduler uses one target game time, while each scope advances from its own last accounted timestamp.
- A stale cross-tab scope must be recovered before retry.
- Tests are authored but must be run by the repository CI or a local checkout before claiming verification.
- No Local scale or continuous inactive-planet simulation is introduced.
