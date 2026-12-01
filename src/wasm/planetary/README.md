# Planetary Simulation Worker

Dedicated Worker boundary for the Rust planetary simulation core. It remains separate from the orbital PhysicsWorld Worker and the geodesic surface-generation Worker.

The protocol will use versioned commands, typed snapshots, transferable buffers, explicit cancellation/staleness handling and transactional publication. No SharedArrayBuffer or WASM threads are required for the initial design.
