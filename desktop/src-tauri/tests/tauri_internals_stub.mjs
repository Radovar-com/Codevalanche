// The two webview internals the desktop bridge talks to, for tests that run
// `src/desktop-host-bridge.js` outside a webview.
//
// `withGlobalTauri` is off (S1-CSP, 15 Oct 2026), so the page has no
// `window.__TAURI__`. What Tauri 2.11.5 injects into every webview regardless is
// `window.__TAURI_INTERNALS__` (the IPC: `invoke`, `transformCallback`) and
// `window.__TAURI_EVENT_PLUGIN_INTERNALS__` (the listener registry). The bridge
// uses them exactly as `@tauri-apps/api` does: `listen` is an invoke of
// `plugin:event|listen` whose `handler` is a `transformCallback` id, and the
// unlisten it resolves unregisters and invokes `plugin:event|unlisten`.
//
// This stub keeps the tests' old `{ invoke, listen }` recorders meaningful: an
// ordinary command reaches `invoke` unchanged, and `plugin:event|listen` reaches
// `listen(channel, handler)` with the very function the bridge registered, so a
// test can still fire a frame at it. The event-plugin commands are NOT passed to
// `invoke`, so a recording of host commands stays a recording of host commands.
//
// The function is self-contained so a test that runs the bridge inside a bundle
// can inline it through `String(codevalancheTauriInternalsStub)`.
export function codevalancheTauriInternalsStub(hooks) {
  const invoke = hooks && typeof hooks.invoke === "function" ? hooks.invoke : () => Promise.resolve(undefined)
  const listen = hooks && typeof hooks.listen === "function" ? hooks.listen : () => Promise.resolve(() => {})
  const callbacks = new Map()
  const unlisteners = new Map()
  let nextCallback = 1
  let nextEvent = 1
  const internals = {
    transformCallback(callback) {
      const id = nextCallback++
      callbacks.set(id, callback)
      return id
    },
    invoke(command, args, options) {
      if (command === "plugin:event|listen") {
        const handler = callbacks.get(args.handler)
        return Promise.resolve(listen(args.event, handler)).then((unlisten) => {
          const eventId = nextEvent++
          unlisteners.set(eventId, unlisten)
          return eventId
        })
      }
      if (command === "plugin:event|unlisten") {
        const unlisten = unlisteners.get(args.eventId)
        unlisteners.delete(args.eventId)
        if (typeof unlisten === "function") unlisten()
        return Promise.resolve(undefined)
      }
      return invoke(command, args, options)
    },
  }
  return {
    __TAURI_INTERNALS__: internals,
    __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener: () => {} },
  }
}
