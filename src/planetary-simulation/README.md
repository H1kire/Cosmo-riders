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
- Rust/WASM thermal snapshot validation and atomic transfer execution bridges for Global and Regional reservoir state.

Responsibilities reserved for later stages:
- concrete thermal forcing and exchange-proposal generation;
- complete planetary snapshot and transition validation through WASM;
- offline catch-up orchestration and automatic IndexedDB schema migration policy;
- checkpoint/journal recovery validation contracts and transactional storage API;
- full planetary environment simulation loop and Global/Regional reconciliation.

Rules:
- exactly two simulation scopes: Global and Regional; no Local tier;
- inactive regions are not continuously simulated;
- Workers never persist state directly;
- every commit must atomically compare the revision associated with its exact opening snapshot;
- Rust validation is authoritative; TypeScript only transports contracts and formats diagnostics;
- rendering, mesh/LOD, texture pages and GPU caches are derived presentation data, not authoritative planetary state.
