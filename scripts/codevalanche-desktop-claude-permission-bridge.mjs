// FN-3: the MCP server a native Claude run is given for Codevalanche's own
// tools (browser, preview) and permission prompts
// (desktop/native/rust/codevalanche-claude-permission-bridge, bin of the same
// name). The shell resolves it BESIDE its own executable
// (native_composition/agents_tools.rs `bridge_path`); a missing bridge gives
// Claude an empty `--mcp-config`, so the run silently loses the app's tools.
// So, like the agent process helper, it ships at the install root, next to
// Codevalanche.exe, in every payload profile (full and native included).
//
// Staged by scripts/prepare-codevalanche-engine-host-package.mjs into
// .creator/claude-permission-bridge-package/. Cargo names it with `.exe` on
// Windows only; the Linux package (build-codevalanche-desktop-tauri-linux.mjs)
// ships the bare name the shell's `executable!` resolves there.
export const CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME =
  `codevalanche-claude-permission-bridge${process.platform === "win32" ? ".exe" : ""}`
export const CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_SOURCE =
  `../../.creator/claude-permission-bridge-package/${CODEVALANCHE_DESKTOP_CLAUDE_PERMISSION_BRIDGE_FILE_NAME}`
