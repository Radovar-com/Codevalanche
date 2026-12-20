These fixtures run Express routes with Vite 6.3.5 in middleware mode. Vite
watches the real source file and sends module updates; `main.js` accepts
`value.js` and renders the new export without replacing the document.

The standard `server.watch.awaitWriteFinish` option uses a 100 ms stability
threshold and a 10 ms poll interval. The pinned watcher drops repeated change
notifications inside 50 ms. An immediate source revert after a rendered update
reproduces that loss without stable-write observation. This setting lets each
completed save produce its own real HMR update; the tests add no reload or delay.

The application WebSocket handles only `/events`; Vite owns its separate HMR
upgrade on the same HTTP or HTTPS server. Redirects, cookies, local TLS,
occupied-port fallback, delayed startup, forced crashes and gzip HTML remain
independent server behaviors in the required scenarios.
