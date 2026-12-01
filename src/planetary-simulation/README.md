# Planetary Simulation — TypeScript orchestration

This directory will contain browser-side orchestration only. Rust remains the authoritative owner of numerical planetary state.

Planned responsibilities:
- typed contracts for planet definitions and snapshots;
- Worker client/bridge and lifecycle coordination;
- Global/Regional activation scheduling;
- offline catch-up requests and presentation-cache invalidation.

Do not add duplicate planetary physics or rendering/LOD implementation here. There is no Local simulation tier.
