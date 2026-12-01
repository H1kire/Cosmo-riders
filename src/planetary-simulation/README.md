# Planetary Simulation — TypeScript orchestration

This directory contains browser-side orchestration contracts and Worker execution. Rust remains the authoritative owner of numerical planetary state.

Implemented layers:
- typed contracts for planet definitions, snapshots, thermal reservoirs and transfer journals;
- deterministic Global/Regional thermal scheduling;
- bounded atomic thermal batch integration;
- bounded thermal Worker execution with revision/scope tagging and stale-result rejection;
- one-tick thermal coordinator with candidate validation and transactional compare-and-swap adapter boundaries.

Responsibilities reserved for later stages:
- concrete thermal forcing and exchange-proposal generation;
- Rust/WASM thermal validation adapter;
- concrete persistent storage implementation and offline catch-up orchestration;
- full planetary environment simulation loop and Global/Regional reconciliation.

Rules:
- exactly two simulation scopes: Global and Regional; no Local tier;
- inactive regions are not continuously simulated;
- Workers never persist state directly;
- every commit must atomically compare the revision associated with its exact opening snapshot;
- rendering, mesh/LOD, texture pages and GPU caches are derived presentation data, not authoritative planetary state;
- do not duplicate planetary physics in TypeScript when a Rust/WASM implementation becomes available.
