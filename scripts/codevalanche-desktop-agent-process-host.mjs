// FN-3/FN-8: the trusted process helper every native agent run launches
// through (desktop/native/rust/codevalanche-agent-process, bin
// codevalanche-agent-process-host). The shell resolves it BESIDE its own
// executable (native_composition/agents_owners_plans.rs `helper_path`), and a
// missing helper keeps every native plan refused
// (`native_process_helper_unavailable`). So, unlike the hosts under
// resources/, it ships at the install root, next to Codevalanche.exe, in every
// payload profile (full and native included).
//
// Staged by scripts/prepare-codevalanche-engine-host-package.mjs into
// .creator/agent-process-host-package/. Cargo names it with `.exe` on Windows
// only; the Linux package (build-codevalanche-desktop-tauri-linux.mjs) ships the
// bare name the shell's `executable!` resolves there.
export const CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME =
  `codevalanche-agent-process-host${process.platform === "win32" ? ".exe" : ""}`
export const CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_SOURCE =
  `../../.creator/agent-process-host-package/${CODEVALANCHE_DESKTOP_AGENT_PROCESS_HOST_FILE_NAME}`
