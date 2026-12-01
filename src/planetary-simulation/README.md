# Planetary Simulation — TypeScript orchestration

This directory contains browser-side orchestration contracts and Worker execution. Rust remains the authoritative owner of numerical planetary state.

Implemented layers:
- typed contracts for planet definitions, snapshots, thermal reservoirs and transfer journals;
- deterministic Global/Regional thermal scheduling;
- bounded atomic thermal batch integration;
- bounded thermal Worker execution with revision/scope tagging and stale-result rejection.

Responsibilities reserved for later stages:
- scheduler-to-worker coordinator and proposal/forcing generation;
- Rust/WASM thermal validation inside the execution pipeline;
- transactional persistence and offline catch-up orchestration;
- authoritative revision checks immediately before commit.

Rules:
- exactly two simulation scopes: Global and Regional; no Local tier;
- inactive regions are not continuously simulated;
- Workers never persist state directly;
- rendering, mesh/LOD, texture pages and GPU caches are derived presentation data, not authoritative planetary state;
- do not duplicate planetary physics in TypeScript when a Rust/WASM implementation becomes available.
