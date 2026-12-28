# Connected browser for desktop

An agent can work in your own Chrome, Edge or Brave, on the sites you approve. The Codevalanche desktop app for Windows and Linux, from version 1.1.93, already contains the extension and the native host, so you do not build anything. You add the extension to the browser yourself, as an unpacked folder. It is not in the browser stores.

## Connect it in five steps

1. In the installed desktop app, open a saved, ordinary conversation with Claude Code, Codex or Gemini CLI. The choice is not offered in a Coordinator conversation, with other agents or in the web preview.
2. Open **+ → Connect browser** and choose **Set up** next to Chrome, Edge or Brave. The app registers itself as the browser's native host for your user account, writes the extension to a folder, opens that folder and the browser's Extensions page, and shows the folder's path. If the Extensions page does not open, open it yourself. On Linux the app looks for Chrome, Edge or Brave installed from their own packages, in `/usr/bin`. Other Chromium builds, Snap and Flatpak are not detected.
3. In the browser profile you want to use, turn on **Developer mode** on the Extensions page, choose **Load unpacked** and select that folder. The browser says that the extension can read and change data on all websites. It needs that access to work on the sites you approve. Pin the extension and check in its popup that it says **Connected**.
4. Back in the app, compare the eight-character profile label with the one in the popup and choose **Use this profile**. Send your next message within five minutes. For example, ask to open a web page, search for a word and report the first three results. Specify any data you want transferred between sites. Review the site and the proposed action in the extension.
5. Sign in personally if required. Keep passwords, verification codes and CAPTCHA answers in the browser. After completing that step use the extension to resume. An interrupted edit or screenshot requires a fresh read and is never automatically repeated. Stop from the conversation, popup, page or the browser's debugging banner. The choice covers one message, so choose the profile again for the next one.

New tabs open in the background in a named group. To use an existing ungrouped, unpinned tab, open the popup on that tab and choose **Use the current tab** for the relevant task. A persistent permission is scoped to the exact origin. The popup lets you change or remove these rules. An approval for one task expires with it. Full-access mode in Studio does not bypass browser confirmations.

## Where the boundary is

Studio calls one desktop-only control through the existing main-window capability. That control accepts inspect, install, uninstall, start, status and stop. It takes no browser command, executable, arbitrary path or script. The run authority checks the tenant and actor against the Studio subject, the workspace and the conversation. It binds the grant to the issued run ID at reservation. Only the owner's foreground turn can receive this grant. For Codex, the durable thread keeps its original catalog. The desktop configures a turn-specific MCP server and disables actions from the built-in browser until the turn ends. Both Codex and Claude need a current build of the permission bridge and the agent process host beside the desktop executable. There is no browser listener on TCP.

The extension connects to `com.codevalanche.browser` on Chrome and to the corresponding `.edge` or `.brave` host on those browsers. The same desktop executable starts in native messaging mode when invoked by the browser. It accepts only the origin of the bundled extension and relays framed messages to the per-installation broker over a Windows named pipe or Unix socket. A versioned handshake associates one connection with one random profile identifier. Commands carry a random task token and a per-request ID. The model supplies neither. Interrupted actions are never automatically replayed.

The native protocol uses UTF-8 JSON with a native-endian 32-bit length. The host checks both [Chrome limits](https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging). The application limits reassembled messages to 16 MiB, uses 512 KiB chunks, limits raw upload files to 4 MiB, and requests compressed JPEG screenshots. See also [debugger sessions](https://developer.chrome.com/docs/extensions/reference/api/debugger?hl=en) and [worker lifetime](https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle?hl=en).

## Tools

The registry in `desktop/native/rust/codevalanche-claude-permission-bridge/src/real_browser_catalog.json` defines `browser_status`, `browser_list` and the following actions with a `browser_user_` prefix.

| Group | Actions |
| --- | --- |
| Tabs | tabs_list, tab_open, tab_close, tab_select |
| Navigation | navigate, back, forward, reload |
| Read | read_page, get_text, find, screenshot |
| Interact | click, double_click, hover, type, press_key, scroll, drag, select_option, fill_form |
| Other | wait_for, read_console, read_network, upload_file, handle_dialog |

Image tools require a model that supports images. Use the reference returned by read_page. When a reference expires, read the page again. Coordinates are CSS pixels relative to the frame viewport. The screenshot includes CSS clip and viewport metadata. A document can change after an action, so check the returned state before proceeding.

## Extension permissions

| Permission | Purpose |
| --- | --- |
| nativeMessaging | Talk to the registered desktop host |
| debugger | Observe and pause document navigations, handle dialogs, capture pages and attach child frames |
| scripting | Run fixed, bundled operations in isolated document worlds and toggle the page indicator |
| HTTP and HTTPS host access | Apply the indicator and inspect approved documents, including cross-origin frames |
| webNavigation | Check document identity, child frames and navigation changes |
| tabGroups | Label and color the tabs owned by each task |
| storage | Keep the random profile ID and site decisions, and remember interrupted work during a browser session |
| alarms | Retry a disconnected host when a worker has been suspended |

The browser displays its debugger notice. The extension has no cookie, history or bookmark API permission. The chosen agent may receive content visible on an approved site through tool results, including images you authorize. Its provider and CLI have their own retention policies. The local browser action log records action names without arguments.

## Limits and troubleshooting

- A detected browser or a registered host alone is insufficient. A profile is ready only after the handshake. If missing, open that browser and profile, check the extension is enabled, open Studio's picker and retry in the popup. Update both sides together after a protocol mismatch. Check for an existing registration owned by another installation before changing it.
- Reopening the transport never reactivates a stopped task. A Chrome restart or worker interruption requires a new selection. A new app version can come with a new extension folder. Choose **Set up** again after such an update and load the new folder.
- **Disconnect** removes the native registration owned by this application. Remove the extension in the browser to clear its own rules. A Windows uninstall also cleans registrations owned by that installation. Disconnect before switching between development and installed builds or moving an app. On macOS, disconnect before deleting the .app. Removing the app in Finder leaves per-user browser manifests in place.
- The semantic tree is built from visible DOM roles, labels and relationships. Canvas, closed shadow roots and some synthetic mouse interactions may require manual work. On pages with frames a key may target only the confirmed element without performing the browser default action. Check `nativeDefault` before assuming Enter submitted anything. Read network and console return limited metadata. Browser-internal pages and extension stores are unsupported.
- Confirmation shows declared destinations and the values supplied by the agent. Existing autofill and secret values are excluded. Page JavaScript can implement its own requests. The extension cannot guarantee the contents of arbitrary site traffic. Sensitive-field detection and warnings about hidden instructions are conservative checks with limits. Only approve trusted sites and intentional actions.

## Development checks

Run the following from the repository root with the pinned toolchain and Playwright's Chrome for Testing installed. The Windows test creates a unique temporary registration and a disposable profile. It does not use a personal profile or real accounts.

```text
node --test --test-concurrency=1 browser-extension/tests/*.test.mjs
node --test tests/adapters/real-browser/connected-browser.test.mjs
cargo test --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-browser-bridge
cargo build --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-browser-bridge --example bridge_probe
node tests/adapters/real-browser/native-roundtrip.mjs <path-to-bridge_probe>
./scripts/test-real-browser-windows.ps1 -Probe <path-to-bridge_probe.exe>
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml --lib real_browser
cargo test --locked --manifest-path desktop/src-tauri/Cargo.toml --test command_wiring --test bridge_parity
node scripts/package-real-browser.mjs
```

For a Windows check of the actual native host entry point, set `CV_BROWSER_TEST_DESKTOP_EXE` to the absolute path of your newly compiled `codevalanche-desktop-shell.exe` and run `node --test tests/adapters/real-browser/native-shell.test.mjs`. It runs a temporary copy with a distinct broker address, checks rejection of an invalid origin, and checks the framed response when the broker is absent. It never starts the desktop UI.

### Optional Windows checks with the real provider clients

Set `CODEVALANCHE_CLAUDE_PERMISSION_BRIDGE` to a matching build of `codevalanche-claude-permission-bridge.exe`, `CODEVALANCHE_TEST_CODEX_EXE` to the installed Codex CLI executable and `CODEVALANCHE_TEST_CLAUDE_EXE` to the installed Claude Code executable. Use absolute paths. Run `node --test tests/adapters/real-browser/agent-providers.mjs` to verify MCP availability and conversation continuity against the isolated local model fixtures. For the browser test set `CV_BROWSER_TEST_SEARCH=1` in the same process, then run the Windows script above with `-Package <path-to-zip>` and `-Evidence <existing-output-directory>`. The test substitutes a unique host name in a temporary copy, leaving any existing browser registration untouched.

Both clients talk to a synthetic model over loopback. The model emits tool calls using references taken from the actual test page. The fixture adapts the permission endpoint to the native broker in place of a Studio run, and Playwright accepts the prompts on that local page. This verifies the clients and browser together. It does not certify the installed application, a model provider, an authenticated account or the human approval experience.

### Distribution

Use desktop, renderer and bridge binaries from the same revision. A prebuilt tool directory from an earlier release may lack the browser MCP entry point. For an unsigned macOS development bundle, build the matching `codevalanche-agent-process-host` and `codevalanche-claude-permission-bridge` for the target architecture. Before signing or creating the disk image, run `node scripts/prepare-connected-browser-macos.mjs --app <Codevalanche.app> --bin-dir <release>` with the directory holding those executables. Verify both tools in `Contents/MacOS`. The staging helper is a separate manual build step. It does not sign, notarize or install the application. Check the actual bundle on a Mac before distribution.

The desktop app embeds the runtime extension in its own executable, so the Windows and Linux installers need no extra file for it. The zip from `scripts/package-real-browser.mjs` is a development aid and contains the runtime extension only. It is unsigned and has not been submitted to the store. Before a store release, reconcile the store-assigned public key and ID with the exact native origin, rebuild, and repeat registration and end-to-end testing. Never use a wildcard allowed origin or ship a private signing key.
