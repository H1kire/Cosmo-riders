# Planetary Real Browser IndexedDB Recovery Tests

End-to-end Chromium coverage for the production IndexedDB persistence adapter and browser page lifecycle.

## Browser scenarios

1. Launch a real headless Chromium process with a persistent user-data directory and connect over Chrome DevTools Protocol.
2. Use the production PlanetaryThermalPersistenceRuntimeAdapter against native IndexedDB.
3. Persist independent Global and Regional snapshots, transfer journal entries, source event identities, and deterministic event cursors.
4. Compact Global into a checkpoint while Regional remains journal-backed.
5. Navigate away and back; require actual pagehide.persisted and pageshow.persisted BFCache events. The browser automation waits for navigation commit separately from restored-page readiness because a BFCache restoration does not necessarily dispatch a fresh DOMContentLoaded event.
6. Inject a transaction abort after the journal write and verify the head and recovered snapshot remain at revision zero.
7. Corrupt a Regional journal revision link and a Global checkpoint revision in native IndexedDB. Recovery must reject each corrupt scope, while the unaffected Global scope remains recoverable.
8. Verify readRevision returns null for a corrupt scope rather than exposing a partial candidate.
9. Terminate Chromium with SIGKILL and reopen the same profile; verify checkpoint/journal recovery, event IDs, cursors, duplicate-event rejection, and lease fencing generation.

## Run locally

```sh
npm install
npx playwright install --with-deps chromium
npm run test:browser
```

The browser test is part of npm run audit and the test branch GitHub Actions quality gate.

## Scope and limits

- SIGKILL tests abrupt Chromium process termination on the current host filesystem. It is not a physical power-loss or storage-controller failure test.
- BFCache coverage is strict: if Chromium does not actually restore from BFCache, the test fails rather than counting a normal reload.
- Tests use native Chromium IndexedDB, not fake-indexeddb or an in-memory store.
- Global and Regional are the only simulation scopes; there is no Local scope.
- The current browser CI target is Ubuntu Chromium. Other browser engines remain separate compatibility work.