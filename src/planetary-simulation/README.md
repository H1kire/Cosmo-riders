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
- physical event model lifecycle integration and per-planet version-pinned model configuration persistence;
- durable source-event idempotency ledger and deterministic event cursors committed atomically with thermal snapshots and preserved through checkpoint compaction;
- real Chromium integration coverage for actual IndexedDB Global/Regional recovery, event ID/cursor persistence, BFCache restoration, abrupt browser-process termination, and lease fencing.

Responsibilities reserved for later stages:
- concrete physical event model implementations, calibrated parameter values and their provenance;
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

See [Planetary Real Browser IndexedDB Recovery Tests](../../docs/PLANETARY_THERMAL_BROWSER_RECOVERY.md) for the Chromium crash/BFCache test protocol.
