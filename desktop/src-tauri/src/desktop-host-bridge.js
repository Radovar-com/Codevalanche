// The `window.codevalancheDesktop` global, rebuilt on Tauri.
//
// THE CONTRACT IS "THE RENDERER CANNOT TELL". Studio talks to one object, and
// this file reproduces the object it has always been handed: same method
// names, same nesting, same argument order, and — the part that is easy to get
// wrong — the same REQUEST PAYLOAD for the same call. `tests/bridge_parity.rs`
// runs this file under node against `tests/bridge-execution.expected.json`, a
// recording captured from the bridge itself, and diffs what each method asked
// the host for.
//
// WHY THIS IS HAND-WRITTEN RATHER THAN GENERATED. The command paths and the
// subscription channels come from tables in `host_bridge.rs`, and a test asserts
// every one of them appears here — so nothing can be MISSING. But the argument
// marshalling is not uniform: `updates.observeRestart` injects a constant
// `operation`, `openExternal` and
// `accountAuth.start` send a bare value rather than an object, and the five
// banked commands keep bespoke Tauri signatures. A table expressive enough to
// generate all of that is harder to read than the code it would emit. Written
// out, differentially tested.
//
// NO-ARGUMENT CALLS SEND `null`, NOT `{}`. Agent B's validators use
// `empty_request`, which accepts `Value::Null` and REFUSES `{}` — an empty object
// is a request that forgot its fields, not a request with none.

;(() => {
  // NO GLOBAL TAURI API (S1-CSP, 15 Oct 2026). `withGlobalTauri` is off, so
  // the page is not handed the whole `@tauri-apps/api` bundle as a global. The
  // bridge talks to the two internals Tauri injects into every webview — the
  // IPC (`__TAURI_INTERNALS__`) and the event plugin's listener registry — the
  // same way `@tauri-apps/api/core` `invoke` and `@tauri-apps/api/event`
  // `listen` do (tauri 2.11.5 `scripts/bundle.global.js`): `invoke` is
  // `__TAURI_INTERNALS__.invoke`, `listen` is `plugin:event|listen` with a
  // `transformCallback` handler, and unlisten unregisters the handler and then
  // sends `plugin:event|unlisten`.
  const internals = window.__TAURI_INTERNALS__
  if (!internals || typeof internals.invoke !== 'function' || typeof internals.transformCallback !== 'function') return
  const core = { invoke: (command, args) => internals.invoke(command, args) }
  const events = {
    listen: (event, handler) =>
      internals
        .invoke('plugin:event|listen', { event, target: { kind: 'Any' }, handler: internals.transformCallback(handler) })
        .then((eventId) => () => {
          const registry = window.__TAURI_EVENT_PLUGIN_INTERNALS__
          if (registry && typeof registry.unregisterListener === 'function') registry.unregisterListener(event, eventId)
          return internals.invoke('plugin:event|unlisten', { event, eventId })
        }),
  }

  // The adapted commands all take one `request` argument; the five banked
  // commands keep their own named parameters and are called through `invokeRaw`.
  const invokeRaw = (command, args) => core.invoke(command, args)
  const call = (command, request) => core.invoke(command, { request: request === undefined ? null : request })
  const noArgs = (command) => core.invoke(command, { request: null })
  const userBrowserId = (value, maximum) =>
    typeof value === 'string' && value.length > 0 && value.length <= maximum && /^[a-zA-Z0-9_.:-]+$/.test(value)
  const userBrowserBoundedUrl = (value) =>
    typeof value === 'string' && value.length > 0 && value.length <= 2048 && !value.includes('\0')
  const userBrowserNavigationUrl = (value) => {
    if (!userBrowserBoundedUrl(value)) return false
    if (value === 'about:blank') return true
    try {
      const parsed = new URL(value)
      return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname.length > 0
    } catch {
      return false
    }
  }
  const userBrowserBounds = (value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value).length === 4
      && Object.keys(value).every((key) => ['x', 'y', 'width', 'height'].includes(key))
      && Number.isInteger(value.x) && Number.isInteger(value.y)
      && Number.isInteger(value.width) && Number.isInteger(value.height)
      && value.x >= 0 && value.y >= 0 && value.x <= 32768 && value.y <= 32768
      && value.width >= 1 && value.height >= 1 && value.width <= 32768 && value.height <= 32768
  const userBrowserEvent = (value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || typeof value.type !== 'string') return false
    const exact = (keys) => Object.keys(value).length === keys.length && Object.keys(value).every((key) => keys.includes(key))
    if (value.type === 'created') return exact(['type', 'tabId', 'workspaceDigest']) && userBrowserId(value.tabId, 128) && typeof value.workspaceDigest === 'string' && /^[a-f0-9]{16}$/.test(value.workspaceDigest)
    if (value.type === 'loadStarted' || value.type === 'loadFinished' || value.type === 'sameDocumentNavigation') return exact(['type', 'tabId', 'url']) && userBrowserId(value.tabId, 128) && userBrowserNavigationUrl(value.url)
    if (value.type === 'historyChanged') return exact(['type', 'tabId', 'canGoBack', 'canGoForward']) && userBrowserId(value.tabId, 128) && typeof value.canGoBack === 'boolean' && typeof value.canGoForward === 'boolean'
    // `downloadRefused` (a download the native browser refused) has the same exact,
    // bounded shape as a denied navigation; without this branch it never reached
    // the Studio's notice.
    if (value.type === 'navigationDenied' || value.type === 'popupDenied' || value.type === 'downloadRefused') return exact(['type', 'tabId', 'url']) && userBrowserId(value.tabId, 128) && userBrowserBoundedUrl(value.url)
    if (value.type === 'openUrlRequested') return exact(['type', 'tabId', 'url']) && userBrowserId(value.tabId, 128) && value.url !== 'about:blank' && userBrowserNavigationUrl(value.url)
    if (value.type === 'permissionDenied') return exact(['type', 'tabId', 'permissionKind']) && userBrowserId(value.tabId, 128) && Number.isInteger(value.permissionKind) && value.permissionKind >= -2147483648 && value.permissionKind <= 2147483647
    if (value.type === 'boundsChanged') return exact(['type', 'tabId', 'bounds']) && userBrowserId(value.tabId, 128) && userBrowserBounds(value.bounds)
    if (value.type === 'visibilityChanged') return exact(['type', 'tabId', 'visible']) && userBrowserId(value.tabId, 128) && typeof value.visible === 'boolean'
    if (value.type === 'closed') return exact(['type', 'tabId']) && userBrowserId(value.tabId, 128)
    // Owner, 12 Oct 2026: the page named itself (its browsing-history entry).
    if (value.type === 'titleChanged') return exact(['type', 'tabId', 'url', 'title']) && userBrowserId(value.tabId, 128) && value.url !== 'about:blank' && userBrowserNavigationUrl(value.url) && typeof value.title === 'string' && value.title.length > 0 && value.title.length <= 512 && !value.title.includes('\0')
    // The page's own icon, a PNG or empty (it has none), and whether the tab waits for a page.
    if (value.type === 'faviconChanged') return exact(['type', 'tabId', 'url', 'icon']) && userBrowserId(value.tabId, 128) && value.url !== 'about:blank' && userBrowserNavigationUrl(value.url) && typeof value.icon === 'string' && value.icon.length <= 87406 && (value.icon === '' || /^data:image\/png;base64,iVBORw0KGgo[A-Za-z0-9+/=]*$/.test(value.icon))
    if (value.type === 'loadingChanged') return exact(['type', 'tabId', 'loading']) && userBrowserId(value.tabId, 128) && typeof value.loading === 'boolean'
    if (value.type === 'inspector') return exact(['type', 'tabId', 'payload', 'pressed']) && typeof value.pressed === 'boolean' && userBrowserId(value.tabId, 128) && !!value.payload && typeof value.payload === 'object' && !Array.isArray(value.payload)
    return false
  }

  // Electron hands back an unsubscribe function synchronously. Tauri resolves
  // one, so the returned function has to close over a not-yet-known unlisten and
  // cope with being called before it arrives.
  const subscribe = (channel, callback, adapt) => {
    if (typeof callback !== 'function') return () => {}
    let disposed = false
    let detach = null
    events
      .listen(channel, (event) => {
        const value = adapt ? adapt(event.payload) : event.payload
        if (value !== undefined) callback(value)
      })
      .then((unlisten) => {
        if (disposed) {
          unlisten()
          return
        }
        detach = unlisten
      })
      .catch(() => {})
    return () => {
      disposed = true
      if (detach) detach()
    }
  }

  // Dedicated shell-only channel. A private answer is a binary frame,
  // never a JSON request on the general DesktopHost surface.
  Object.defineProperty(window, 'codevalancheCustody', {
    configurable: false, enumerable: true, writable: false,
    value: Object.freeze({
      pending: (scope) => invokeRaw('studio_custody_pending', { scope }),
      answer: (frame) => invokeRaw('studio_custody_answer', frame),
    }),
  })

  const api = {
    enabled: true,
    // The one field that deliberately differs: the renderer uses it for
    // telemetry and diagnostics, never to choose a code path.
    source: 'tauri',
    platform: '__PLATFORM__',

    pickWorkspaceFolder: () => noArgs('pick_workspace_folder'),
    pickGithubImportFolder: () => noArgs('pick_github_import_folder'),
    createWorkspaceFolder: () => noArgs('create_workspace_folder'),
    // The composer's attachment picker (Q64): a native dialog OWNED by this
    // window, instead of WebView2's own chooser, which opened unowned, tiny
    // and behind other apps. The page names only 'files' or 'folder'; the
    // host decides what was picked and hands back names, sizes and bytes.
    attachmentSelection: {
      pick: (kind) => call('attachment_selection_pick', { kind }),
    },
    listWorkspaceEditors: () => invokeRaw('list_workspace_editors'),
    openWorkspaceInEditor: (workspacePath, editor) =>
      invokeRaw('open_workspace_in_editor', { path: workspacePath, editor }),
    revealWorkspace: (workspacePath) => invokeRaw('reveal_workspace', { path: workspacePath }),
    computerUsePip: (workspaceId, action, url, sessionId, updatedAt) =>
      call('computer_use_pip', { workspaceId, action, url, sessionId, updatedAt }),
    realBrowserControl: (request) => call('real_browser_control', request),
    computerUseStatus: () => invokeRaw('computer_use_status'),
    computerUseOpenPermissionSettings: (permission) =>
      call('computer_use_open_permission_settings', { permission }),
    computerUseUpsertRule: (request) => call('computer_use_upsert_rule', request),
    computerUseRevokeRule: (grantId) => call('computer_use_revoke_rule', { grantId }),
    computerUseStop: () => invokeRaw('computer_use_stop'),
    // PC resources (18 Dec 2026): a lease the page renews; snapshots arrive on
    // the event while any watcher lives, and nothing is measured without one.
    hostLoad: {
      watch: (watcherId) => call('host_load_watch', watcherId ? { watcherId } : null),
      unwatch: (watcherId) => call('host_load_unwatch', { watcherId }),
      snapshot: () => noArgs('host_load_snapshot'),
      onSnapshot: (callback) =>
        subscribe('codevalanche-desktop:host-load', callback, (payload) =>
          payload && typeof payload === 'object' && payload.v === 1 ? payload : undefined,
        ),
    },
    // Host speech synthesis for the voice loop: the WAV comes back to the page
    // and is played through WebAudio, inside the echo canceller's reference.
    voiceSynthesis: {
      listVoices: () => invokeRaw('voice_synthesis_list_voices'),
      speak: (request) => call('voice_synthesis_speak', request),
    },
    getBuildInfo: () => noArgs('get_build_info'),
    openExternal: (targetUrl) => invokeRaw('open_external', { targetUrl }),

    notifications: {
      publish: (request) => call('notifications_publish', request),
    },

    onMenuAction: (callback) =>
      subscribe('__MENU_ACTION_EVENT__', callback, (payload) =>
        typeof payload === 'string' ? payload : undefined,
      ),

    secrets: {
      connectionsList: () => noArgs('secrets_connections_list'),
      connectionCreate: (request) => call('secrets_connection_create', request),
      connectionPrepare: (request) => call('secrets_connection_prepare', request),
      connectionActivate: (request) => call('secrets_connection_activate', request),
      connectionDiscard: (request) => call('secrets_connection_discard', request),
      connectionDelete: (request) => call('secrets_connection_delete', request),
      set: (providerId, value) => call('secrets_set', { providerId, value }),
      delete: (providerId) => call('secrets_delete', providerId),
      list: () => noArgs('secrets_list'),
    },

    windowMaterial: {
      // `ipcRenderer.send` returns undefined under Electron; returning a promise
      // here would be a difference the renderer could observe.
      set: (material, backgroundColor) => {
        const answer = call('window_material_set', { material, backgroundColor })
        if (answer && typeof answer.catch === 'function') answer.catch(() => {})
      },
    },

    appIcon: {
      get: () => noArgs('app_icon_get'),
      set: (iconId) => call('app_icon_set', { iconId }),
      setBadge: (count) => call('app_icon_set_badge', { count }),
    },

    // The renderer's one door into the shell's own boot timeline. Three
    // milestones the shell cannot observe from outside the page —
    // `session.restored`, `selection.authorized`, `studio.interactive` — land in
    // `main.log` beside `proxy.ready` and `studio.did-finish-load`, in the same
    // schema, so the boot is measurable to interactivity from one file. The
    // shell refuses any other name and records each one once per process.
    boot: {
      reportMilestone: (event, extra) => invokeRaw('boot_report_milestone', { event, extra }),
    },

    menuKeymap: {
      // Electron multiplexes get and set over one channel with an `action`
      // discriminator. Tauri has two commands, so the discriminator disappears —
      // the only request-shape divergence in the whole surface, and it is one the
      // renderer cannot observe because it never sends `action` itself.
      get: () => invokeRaw('menu_keymap_get'),
      set: (overrides, keymap) => invokeRaw('menu_keymap_set', { overrides, keymap }),
    },

    sidecar: {
      getState: () => noArgs('sidecar_get_state'),
      onEvent: (callback) => subscribe('codevalanche-desktop:sidecar-event', callback),
    },

    safeReset: {
      preview: (selectedProjectPaths) => call('safe_reset_preview', { selectedProjectPaths }),
      apply: (selectedProjectPaths, confirmedPlanId) =>
        call('safe_reset_apply', { selectedProjectPaths, confirmedPlanId }),
    },

    cliUpdates: {
      install: (cliId) => call('cli_updates_install', { cliId }),
      update: (cliId) => call('cli_updates_update', { cliId }),
      getState: (cliId) => call('cli_updates_get_state', { cliId }),
      onProgress: (callback) => subscribe('codevalanche-desktop:cli-update-event', callback),
    },

    power: {
      getStatus: () => noArgs('power_get_status'),
      publishActivity: (claims) => call('power_publish_activity', { claims }),
      openWindowsPowerSettings: () => noArgs('power_open_windows_power_settings'),
      onEvent: (callback) => subscribe('codevalanche-desktop:power-event', callback),
    },

    mobileBridge: {
      enable: () => noArgs('mobile_bridge_enable'),
      disable: () => noArgs('mobile_bridge_disable'),
      getState: (request) => call('mobile_bridge_get_state', request),
      openPairing: () => noArgs('mobile_bridge_open_pairing'),
      listDevices: () => noArgs('mobile_bridge_list_devices'),
      revokeDevice: (deviceId) => call('mobile_bridge_revoke_device', { deviceId }),
      renameDevice: (deviceId, name) => call('mobile_bridge_rename_device', { deviceId, name }),
      approveDevice: (deviceId) => call('mobile_bridge_approve_device', { deviceId }),
      revokeAllDevices: () => noArgs('mobile_bridge_revoke_all_devices'),
      readAudit: (limit) => call('mobile_bridge_read_audit', { limit }),
    },

    // Several PCs, part 4 (18 Dec 2026): Calculatoare. Secrets never cross here.
    remotePcs: {
      list: () => noArgs('remote_pcs_list'),
      connect: (key) => call('remote_pcs_connect', { key }),
      check: (pcId) => call('remote_pcs_check', { pcId }),
      rename: (pcId, name) => call('remote_pcs_rename', { pcId, name }),
      forget: (pcId) => call('remote_pcs_forget', { pcId }),
      readConversations: (pcId) => call('remote_pcs_read_conversations', { pcId }),
      // Part 5: writes. The shell mints the command id and finds the folder and model.
      send: (pcId, conversationId, text) => call('remote_pcs_send', { pcId, conversationId, text }),
      stop: (pcId, runId) => call('remote_pcs_stop', { pcId, runId }),
      answerApproval: (pcId, runId, approvalId, decision) => call('remote_pcs_answer_approval', { pcId, runId, approvalId, decision }),
      answerQuestion: (pcId, runId, requestId, answers) => call('remote_pcs_answer_question', { pcId, runId, requestId, answers }),
      followRun: (pcId, runId) => call('remote_pcs_follow_run', { pcId, runId }),
      pendingCommands: (pcId) => call('remote_pcs_pending_commands', { pcId }),
      resend: (pcId, commandId) => call('remote_pcs_resend', { pcId, commandId }),
      discard: (pcId, commandId) => call('remote_pcs_discard', { pcId, commandId }),
      // Part 6: a new conversation's first run on another PC ("auto" or a PC id).
      startRun: (target, projectRoot, modelId, text) => call('remote_pcs_start_run', { target, projectRoot, modelId, text }),
    },

    userBrowser: {
      agent: (request) => call('user_browser_agent', request),
      // Owner, 12 Oct 2026: `owner` (a conversation's tabs) only when given.
      createTab: (workspaceId, tabId, url, bounds, visible, owner) =>
        call('user_browser_create_tab', typeof owner === 'string'
          ? { workspaceId, tabId, url, bounds, visible, owner }
          : { workspaceId, tabId, url, bounds, visible }),
      navigateTab: (tabId, url) => call('user_browser_navigate_tab', { tabId, url }),
      traverseHistory: (tabId, direction) => call('user_browser_traverse_history', { tabId, direction }),
      setTabBounds: (tabId, bounds) => call('user_browser_set_tab_bounds', { tabId, bounds }),
      setTabCutouts: (tabId, cutouts) => call('user_browser_set_tab_cutouts', { tabId, cutouts }),
      setTabVisibility: (tabId, visible) => call('user_browser_set_tab_visibility', { tabId, visible }),
      closeTab: (tabId) => call('user_browser_close_tab', { tabId }),
      evalScript: (tabId, script) => call('user_browser_eval_script', { tabId, script }),
      onUserBrowserEvent: (callback) =>
        subscribe('codevalanche-desktop:user-browser-event', callback, (payload) =>
          userBrowserEvent(payload) ? payload : undefined,
        ),
    },

    accountAuth: {
      start: (mode) => call('account_auth_start', mode),
      cancel: () => noArgs('account_auth_cancel'),
      skip: () => noArgs('account_auth_skip'),
      getState: () => noArgs('account_auth_get_state'),
      signOut: () => noArgs('account_auth_sign_out'),
      listAccounts: () => noArgs('account_auth_list_accounts'),
      switchAccount: (accountRef) => call('account_auth_switch_account', { accountRef }),
      onState: (callback) => subscribe('codevalanche-desktop:account-auth-event', callback),
    },

    updates: {
      getState: () => noArgs('updates_get_state'),
      openStagedInstaller: (version) => call('updates_open_staged_installer', { version }),
      observeRestart: (version, rollback = false) =>
        call('updates_observe_restart', { operation: 'observe', version, rollback: rollback === true }),
      installAndRestart: (version, acknowledgement) =>
        call('updates_install_and_restart', { version, acknowledgement }),
      // Owner, 10 Oct 2026: arms the install for when the app has quit. Only
      // the literal `true` crosses when the person chose Quit over running work.
      // `{ version, check: true }` asks whether it could install at quit;
      // `{ skipped }` is why the quit gate armed nothing (main.log, live bug #38).
      installOnQuit: (version, quitConfirmed) =>
        call('updates_install_on_quit', version !== null && typeof version === 'object'
          ? (typeof version.skipped === 'string' ? { skipped: version.skipped } : { version: version.version, check: true })
          : quitConfirmed === true ? { version, quitConfirmed: true } : { version }),
    },

    pty: {
      plan: (request) => call('pty_plan', request),
      start: (request) => call('pty_start', request),
      write: (sessionId, data) => call('pty_write', { sessionId, data }),
      resize: (sessionId, cols, rows) => call('pty_resize', { sessionId, cols, rows }),
      interrupt: (sessionId) => call('pty_interrupt', { sessionId }),
      close: (sessionId) => call('pty_close', { sessionId }),
      list: () => noArgs('pty_list'),
      replay: (sessionId, fromOffset, maxBytes) =>
        call('pty_replay', maxBytes === undefined ? { sessionId, fromOffset } : { sessionId, fromOffset, maxBytes }),
      subscribe: (callback) => subscribe('codevalanche-desktop:pty-event', callback),
    },

    // Variant B titlebar. Not part of the DesktopHost contract — a shell surface
    // the product-layer titlebar consumes. `rendererDrawsControls` is false on
    // macOS, where the native traffic lights are already there.
    //
    // THE ONE PLACE A SHELL OPERATION CAN LIVE ON THIS OBJECT. Every other key
    // here is a DesktopHost contract method: the census
    // (scripts/codevalanche-desktop-host-contract-census.mjs) walks the bridge
    // and demands a descriptor in lib/desktop/codevalancheDesktopHostContract.ts
    // plus a row in desktop-host-contract.snapshot.json for each function it
    // finds — and it skips exactly this key, because these are shell
    // operations. `restartSidecar` is one of those: it reaches the supervisor,
    // not an adapter, and it is registered the way the three controls are (a
    // name in build.rs, in permissions/desktop-host.toml and in lib.rs's invoke
    // handler; tests/command_wiring.rs fails when those disagree).
    windowControls: Object.freeze({
      platform: '__PLATFORM__',
      rendererDrawsControls: __RENDERER_DRAWS_CONTROLS__,
      stripHeight: __STRIP_HEIGHT__,
      dragRegionAttribute: '__DRAG_REGION_ATTRIBUTE__',
      minimize: () => invokeRaw('window_minimize'),
      mixProjects: (request) => call('mix_projects', request),
      ...('__PLATFORM__' === 'windows' ? { mixExport: async (method, args, options) => {
        if (method === 'mix_export_append') {
          const id = options?.headers?.['x-mix-id']
          const offset = options?.headers?.['x-mix-offset']
          if (!(args instanceof Uint8Array) || !args.length || args.length > 1048576 ||
              typeof id !== 'string' || !/^[a-f0-9]{32}$/.test(id) || typeof offset !== 'string' ||
              !/^[0-9]{1,9}$/.test(offset)) throw new Error('mix_export_invalid')
          return internals.invoke(method, args, { headers: { 'x-mix-id': id, 'x-mix-offset': offset } })
        }
        if (!['mix_export_open', 'mix_export_run', 'mix_export_read', 'mix_export_close'].includes(method))
          throw new Error('mix_export_invalid')
        return invokeRaw(method, args)
      } } : {}),
      mixPost: async (request) => {
        const { jobId, kind, prompt } = request ?? {}
        if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(jobId) ||
            (kind !== 'post' && kind !== 'montage') || typeof prompt !== 'string' ||
            prompt.length > 98304 || !prompt.trim() || /[\0\p{Cs}]|;base64,/iu.test(prompt) ||
            [...prompt].length > (kind === 'post' ? 3800 : 49152) || Object.keys(request).length !== 3)
          throw new Error('mix_post_invalid')
        return call('mix_post', { jobId, kind, prompt })
      },
      mixStudioText: async (request) => {
        const { jobId, kind, prompt, driverId, modelId, connectionId, textOnlyConfirmed } = request ?? {}
        if (textOnlyConfirmed !== true || (driverId !== 'anthropic' && driverId !== 'gemini') ||
            typeof modelId !== 'string' || !/^[a-zA-Z0-9._-]{1,192}$/.test(modelId) ||
            /^(auto|codevalanche-auto)$/i.test(modelId) || typeof connectionId !== 'string' ||
            !/^cvconn_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(connectionId) ||
            typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(jobId) ||
            (kind !== 'post' && kind !== 'montage') || typeof prompt !== 'string' ||
            prompt.length > 98304 || !prompt.trim() || /[\0\p{Cs}]|;base64,/iu.test(prompt) ||
            [...prompt].length > (kind === 'post' ? 3800 : 49152) || Object.keys(request).length !== 7)
          throw new Error('mix_post_invalid')
        return call('mix_post', { jobId, kind, prompt, driverId, modelId, connectionId, textOnlyConfirmed })
      },
      mixPostCancel: async (request) => {
        const { jobId } = request ?? {}
        if (typeof jobId !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(jobId) || Object.keys(request).length !== 1)
          throw new Error('mix_post_invalid')
        return call('mix_post_cancel', { jobId })
      },
      toggleMaximize: () => invokeRaw('window_toggle_maximize'),
      close: () => invokeRaw('window_close'),
      // Help ▸ Restart Sidecar. Answers { ok, outcome } with outcome one of
      // 'accepted' | 'already-running' | 'stopped' — nothing technical, and
      // nothing the caller has to act on: the shell puts the workspace back on
      // screen itself once the service is healthy again.
      //
      // L2-E: a service that is running normally is answered 'already-running'
      // WITH a one-time `confirmation` ticket. The title bar asks the person,
      // and only their "Restart now" sends that ticket back, which is the one
      // request that restarts a healthy service. A string is all that crosses.
      saveDiagnosticPack: (zip, title) => invokeRaw('diagnostic_export_save', { zip, title }),
      restartSidecar: (confirmation) => invokeRaw('sidecar_request_restart', typeof confirmation === 'string' ? { confirmation } : {}),
      // The keyboard rows the shell performs itself — zoom, full screen,
      // DevTools, New Window — for the renderer's desktop-menu keyboard door,
      // where no native menu carries their accelerators (Windows). One menu
      // item id crosses; the shell honours only a rebindable keyboard row of
      // its own template whose action is the shell's, and answers { ok }.
      runMenuShellAction: (menuId) => invokeRaw('menu_run_shell_action', { menuId: typeof menuId === 'string' ? menuId : '' }),
      // Lot E — E5 (Q87): the Studio's answer when the shell holds a close to
      // ask about running tasks — 'listening' | 'not-listening' | 'asking' |
      // 'showing' | 'quit' | 'stay'. One word crosses; the shell honours only
      // those six and answers { ok }.
      closeGate: (signal) => invokeRaw('window_close_gate', { signal: typeof signal === 'string' ? signal : '' }),
      // The Studio page's heartbeat: a small object saying what the page is
      // doing. The shell keeps the latest and logs it when beats stop
      // (window::page_watchdog). Anything but a plain object crosses as {}.
      pageHeartbeat: (note) => invokeRaw('window_page_heartbeat', { note: note && typeof note === 'object' && !Array.isArray(note) ? note : {} }),
    }),

    capabilities: {
      accountAuth: true,
      localSidecar: true,
      localWorkspace: true,
      localWorkspacePicker: true,
      attachmentPicker: true,
      localGithubImportPicker: true,
      localWorkspaceCodevalanche: true,
      localTerminal: true,
      interactiveTerminal: true,
      localModels: true,
      mobileBridge: __MOBILE_BRIDGE_AVAILABLE__,
      safeReset: true,
      cliUpdates: true,
      secureSecrets: true,
      // Lot G — G3 (RS-16): the platform authority refuses `windowMaterial.set`
      // as not implemented, so the renderer must not be told it can ask.
      windowMaterial: false,
      appIcon: true,
      // The boot timeline exists only in a shell that keeps a `main.log`. A
      // page that reads this flag as false must not report and must not fail:
      // `session.restored` in a browser tab is a milestone of nothing.
      bootMilestones: true,
      menuKeymap: true,
      computerUsePip: true,
      nativeNotifications: true,
      windowControls: true,
      // Lot F — F3 (D-2): developer tools exist only in a debug build of the
      // shell; a release build has none, so the Studio lists no row for them.
      // A string comparison, so a harness that loads this file without the
      // shell's substitutions reads `false` instead of a ReferenceError.
      developerTools: '__DEVELOPER_TOOLS_AVAILABLE__' === 'true',
    },
  }

  // WHAT THE PAGE COULD NOT LOAD OR DID NOT CATCH goes to main.log (27 Nov
  // 2026: a Studio document loaded, never ran, and nothing said why). Installed
  // here, before any page script, so a script that fails to load is itself
  // reported. Bounded: twenty reports per document, short strings, no stack and
  // no page text. The shell refuses the call from any window but the Studio.
  ;(() => {
    // Hosts without DOM events (the bridge loaded in a test sandbox) have nothing to witness.
    if (typeof window.addEventListener !== 'function') return
    let reports = 0
    // The end of a message says what went wrong ("… is not a function"); keep both ends, not just the first 300.
    const short = (value) => {
      const text = String(value == null ? '' : value)
      return text.length <= 300 ? text : `${text.slice(0, 140)} … ${text.slice(-150)}`
    }
    const report = (pageError) => {
      if (reports >= 20) return
      reports += 1
      try {
        void Promise.resolve(invokeRaw('window_page_heartbeat', { note: { pageError } })).catch(() => undefined)
      } catch (_) {
        // A witness, never a reason to fail.
      }
    }
    window.addEventListener('error', (event) => {
      const target = event && event.target
      if (target && target !== window && typeof target.tagName === 'string') {
        report({ kind: 'resource', tag: target.tagName.toLowerCase(), url: short(target.src || target.href) })
        return
      }
      report({
        kind: 'error',
        message: short(event && event.message),
        source: short(event && event.filename),
        line: Number(event && event.lineno) || 0,
        column: Number(event && event.colno) || 0,
        stack: String((event && event.error && event.error.stack) || '').slice(0, 600),
      })
    }, true)
    window.addEventListener('unhandledrejection', (event) => {
      const reason = event && event.reason
      report({
        kind: 'unhandledrejection',
        message: short(reason && reason.message ? reason.message : reason),
        stack: String((reason && reason.stack) || '').slice(0, 600),
      })
    })
  })()

  Object.defineProperty(window, 'codevalancheDesktop', {
    configurable: false,
    enumerable: true,
    writable: false,
    value: Object.freeze(api),
  })
// The semicolon matters: the shell appends other initialization scripts after this one, and without it a
// script that starts with "(" is read as a call of this one's result ("… is not a function" on every load).
})();
