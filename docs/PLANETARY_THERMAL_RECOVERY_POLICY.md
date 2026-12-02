# Planetary Thermal Recovery Failure Policy

## Purpose

The recovery policy is a pure decision layer between read-only checkpoint/journal/Head diagnostics and lifecycle side effects. It does not read or mutate IndexedDB, create evidence bundles, write quarantine records, or repair authoritative state.

## Decisions

| Diagnostic condition | Global | Regional |
| --- | --- | --- |
| Healthy chain and no existing quarantine | Allow activation | Allow activation |
| Deterministic checkpoint/journal/Head corruption | Block activation | Quarantine scope |
| Storage or inspection failure | Block activation | Block activation |
| Existing quarantine | Not applicable to the Regional registry | Remain quarantined |

## Safety rules

- The simulation has exactly two scopes: Global and Regional. No Local scope is introduced.
- The quarantine registry is Regional-only. A Global failure must never be converted into a fabricated Regional quarantine record.
- Storage/inspection failures do not prove that the persisted records are corrupt; they block activation and require evidence rather than triggering quarantine.
- Existing quarantine state takes precedence over a later healthy diagnostic. Only the separate controlled repair/verification workflow may clear it.
- Every non-healthy decision requires diagnostic evidence.
- The policy function is side-effect free. The application lifecycle consumes its decision after a failed authoritative load:

- Global block decisions abort activation and surface a `ThermalRecoveryPolicyError` containing the diagnostic report and any successfully exported evidence bundle.
- Regional quarantine decisions export the raw evidence bundle, retain it on the active session for retrieval by scope, and persist a quarantine record containing the failure code and SHA-256 digest.
- The session exposes `getRecoveryEvidence(scope)` for the captured Regional bundle.
- Session refresh uses the same policy; it does not silently continue after Global corruption or storage inspection failure.
- If evidence export itself fails, the original policy decision still blocks or quarantines as appropriate; the quarantine reason explicitly marks the digest as unavailable.
- Test persistence adapters may omit the optional diagnostic/evidence methods; the lifecycle retains its pre-existing guarded fallback for those adapters.

## API

The decideThermalRecoveryPolicy function returns an action, a stable reason code, the inspected scope, and whether evidence is required.


## Durable recovery evidence archive

- Recovery evidence is stored in the per-planet IndexedDB database in a dedicated `thermalRecoveryEvidence` object store (schema version 6).
- Each immutable entry is keyed by a unique evidence ID and indexed by Global or Regional scope. The archive stores the complete raw-record bundle, capture timestamp, and SHA-256 digest.
- The lifecycle evidence-export path archives the bundle before returning it for a Global block or Regional quarantine. If archive writing fails, no durable evidence is reported; Global activation remains blocked, while a Regional quarantine may still be written with the explicit `evidence-unavailable` marker.
- Read and list operations validate archive metadata and verify the complete bundle SHA-256 seal. Entries remain available after a browser restart.
- Archive records are forensic material only; they never replace or mutate authoritative Head, checkpoint, journal, or quarantine data. No Local scope is introduced.
