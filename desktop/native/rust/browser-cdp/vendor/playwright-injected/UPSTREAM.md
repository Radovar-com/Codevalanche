# Browser selector utility

Source: playwright-core 1.64.1, generated injectedScriptSource from the locked installed package.
License: Apache-2.0; LICENSE and NOTICE are included unchanged.

Only the generated browser utility is included. No server bundle, SDK, Node driver, host callback or runtime package loading is used. The Rust CDP owner installs the utility in its isolated JavaScript world with no custom selector engines, and calls its parser/query methods.

Unmodified injected-script.js SHA-256: 852e40f938e72e6129b6c9a8bde3f4cc6cfe5cecb5ac734b6b06c8ad1fde42bf

Reproduce: Node 24.18.1 tests/adapters/fn5-browser-cdp-vendor.mjs.

Static keyboard-layout.json and mac-editing-commands.json are data-only extractions from the same pinned package. Keyboard layout applies the source alias/character description expansion; no server classes or modules are shipped.

launch-defaults.json copies chromiumSwitches/disabledFeatures and the no-proxy/default-sandbox _innerDefaultArgs data. No enable-automation flag is present in this pinned version. The Rust owner substitutes loopback CDP port transport for the source pipe. font-families.json preserves the same per-platform and per-script browser defaults.

launchTimeoutMs is the pinned DEFAULT_PLAYWRIGHT_LAUNCH_TIMEOUT scalar from coreBundle.js. Browser startup keeps cancellation active while awaiting its owned DevTools endpoint.

screenshot-prepare.js is the unmodified browser-only inPagePrepareForScreenshots function from the same Apache-2.0 package. The native caller fixes screenshotStyle=undefined, hideCaret=true, disableAnimations=false, syncAnimations=false, matching default Chromium page screenshots. It restores the per-frame cleanup in finally.
