This fixture runs Astro 5.13.5 with the pinned Vite 6.3.5 development server.
Its processed client script imports `src/scripts/matrix-value.js`, whose
self-accepting module updates the existing heading without replacing the
document. Changes to the `.astro` template still trigger a separate full reload.

Vite's bundled file watcher suppresses repeated `change` events for the same
path within 50 ms. A source restore triggered immediately after the browser
renders an HMR update can fall inside that interval. The watcher then misses the
restore, leaving the transformed module cached with the updated value, including
on a fresh page navigation.

The standard `server.watch.awaitWriteFinish` option observes completed writes
through the watcher's stability checks rather than that duplicate-event path.
This fixture uses a 100 ms stability threshold and 10 ms polling interval.
The browser driver uses no sleeps, reloads, or navigation to make HMR pass.

From the repository root, after installing the pinned fixture dependencies, run:

```sh
node --experimental-strip-types --test tests/shared/astra120-astro-hmr.test.mts
```

The rapid-save test restores the real source file from an exposed Node binding
as soon as a browser MutationObserver sees the updated heading. It records file
write, watcher, and WebSocket times, and requires both updates to preserve the
document and original main element. Set `ASTRA120_ASTRO_TRACE_FILE` to save its
JSON timing evidence.
