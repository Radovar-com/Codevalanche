#!/usr/bin/env node
// R300-O replacement ledger.
//
// The census (`scripts/r300-sloc-census.mjs`) answers "how much Rust is there".
// That is the wrong question on its own: Rust that grows while TypeScript stays
// put means two implementations of the same behaviour and one more place for it
// to break.
//
// This tool answers the question that matters: for each responsibility being
// moved, WHICH TypeScript is supposed to disappear, is it still live, and how
// far along is the replacement. A vertical only counts as progress when its
// incumbent is gone.
//
// Usage:
//   node scripts/r300-replacement-ledger.mjs
//   node scripts/r300-replacement-ledger.mjs --json

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";

const LEDGER_VERSION = "1.0.0";

/**
 * The ladder, shortened to what changes the answer.
 *
 * `wired` means the real product route calls the Rust path, not that a seam
 * exists. `default` means silence selects Rust. `retired` means the incumbent
 * TypeScript is deleted -- the only state in which the old failure mode is
 * actually gone.
 */
const STATE = {
  BUILT: "built",
  WIRED: "wired",
  DEFAULT: "default",
  RETIRED: "retired",
  /**
   * `cut` is the honest terminal state for a vertical whose Rust was built,
   * audited against the incumbent, and judged not worth adopting. It is not a
   * lesser `built`: nothing is under construction, the crate is deleted, and
   * the TypeScript in the incumbent column is the DECIDED answer rather than a
   * debt. Counting these as pending work would keep a permanent false deficit
   * on the board; hiding them would erase what the effort actually bought.
   */
  CUT: "cut",
};

/**
 * One responsibility, its Rust owner, and the exact TypeScript it is meant to
 * replace.
 *
 * `incumbent` paths are the deletion target. Listing a path here is a claim
 * that it becomes deletable, and the ledger checks whether it is still on disk,
 * so an over-optimistic claim shows up as work outstanding rather than as
 * credit taken.
 */
const VERTICALS = [
  {
    id: "text",
    crate: "codevalanche-text-core",
    state: STATE.RETIRED,
    note:
      "RETIRED 2026-08-31: the workspace route reaches codevalanche-text-core through the " +
      "native host for matching, checked edit application, and previews; the TypeScript " +
      "incumbent is deleted with no fallback.",
    incumbent: [
      "lib/codevalanche/workspace/patchRecovery.ts",
      "lib/codevalanche/workspace/workspaceSearchReplace.ts",
    ],
  },
  {
    id: "durable-write",
    crate: "codevalanche-fs-journal",
    state: STATE.DEFAULT,
    note:
      "DEFAULT 2026-08-17: codevalanche-fs-journal is the sole product writer/recovery authority. " +
      "workspaceMutationJournal.ts remains only as a fail-closed reader for legacy journals; " +
      "workspaceAtomicWrite.ts and operations history/undo still serve distinct callers.",
    incumbent: [
      "lib/codevalanche/workspace/workspaceAtomicWrite.ts",
      "lib/codevalanche/workspace/workspaceMutationJournal.ts",
      "lib/codevalanche/workspace/workspaceMutationFileTransaction.ts",
    ],
  },
  {
    id: "durable-state",
    crate: "codevalanche-durable-core",
    state: STATE.CUT,
    note: "CUT: the unkeyed Rust chain was deleted; the HMAC-keyed TypeScript durable state remains the approved authority.",
    incumbent: [
      "lib/agent/codevalancheAgentDurableEventLogCache.ts",
      "lib/codevalanche/workspace/codevalancheThreadRetention.ts",
    ],
  },
  {
    id: "account-credentials",
    crate: "codevalanche-account-credential-authority",
    state: STATE.RETIRED,
    note:
      "RETIRED R1 2026-08-29: the Rust DPAPI/v10 authority is the sole account-vault and pending-sign-out persistence owner; Electron calls it through the transport-only account-credential client.",
    incumbent: ["desktop/electron/account-token-store.cjs"],
  },
  {
    id: "electron-shell",
    crate: "codevalanche-desktop-shell",
    state: STATE.RETIRED,
    note:
      "RETIRED 2026-08-30 (atomic cutover, owner-approved): the Tauri shell is the only shell; " +
      "desktop/electron was deleted whole. The sidecar-shared OIDC/egress modules " +
      "(account-auth, account-offline-policy, outbound-http + the public auth config) are NOT " +
      "retired — they moved to lib/desktop/runtime-shared and remain the live product authority " +
      "until the account-auth Rust vertical lands. Installer authorities moved to " +
      "desktop/src-tauri/installer-assets, shell identity assets to desktop/src-tauri/app-icons, " +
      "the DesktopHost contract snapshot to desktop/src-tauri.",
    incumbent: [
      "desktop/electron/main.cjs",
      "desktop/electron/preload.cjs",
      "desktop/electron/codevalanche-desktop-host-api.cjs",
      "desktop/electron/account-auth-ipc.cjs",
      "desktop/electron/account-session-bridge.cjs",
      "desktop/electron/account-credential-client.cjs",
      "desktop/electron/activity-notifications.cjs",
      "desktop/electron/app-icon.cjs",
      "desktop/electron/application-menu.cjs",
      "desktop/electron/auth-session.cjs",
      "desktop/electron/automation-daemon.cjs",
      "desktop/electron/bootstrap-state.cjs",
      "desktop/electron/bridge-tls.cjs",
      "desktop/electron/build-info-ipc.cjs",
      "desktop/electron/cli-update.cjs",
      "desktop/electron/computer-use-pip-ipc.cjs",
      "desktop/electron/expo-push-notifications.cjs",
      "desktop/electron/graphics-recovery.cjs",
      // legacy-env-bridge.cjs is NOT retired: it aliases CREATOR_*/CODEVALANCHE_*
      // env for the product and moved to lib/desktop/runtime-shared.
      "desktop/electron/main-logger.cjs",
      "desktop/electron/menu-keymap.cjs",
      "desktop/electron/mobile-bridge.cjs",
      "desktop/electron/mobile-tunnel.cjs",
      "desktop/electron/navigation-guard.cjs",
      "desktop/electron/open-external.cjs",
      "desktop/electron/power-lease-monitor.cjs",
      "desktop/electron/process-supervisor-runtime.cjs",
      "desktop/electron/pty-authority.cjs",
      "desktop/electron/pty-ipc.cjs",
      "desktop/electron/pty-process-tree.cjs",
      "desktop/electron/pty-runtime.cjs",
      "desktop/electron/push-token-store.cjs",
      "desktop/electron/runtime-env.cjs",
      "desktop/electron/runtime-paths-session.cjs",
      "desktop/electron/safe-reset.cjs",
      "desktop/electron/secrets-ipc.cjs",
      "desktop/electron/session-permission-policy.cjs",
      "desktop/electron/sidecar-runtime.cjs",
      "desktop/electron/sidecar-secret-reload.cjs",
      "desktop/electron/software-update.cjs",
      "desktop/electron/splash-window.cjs",
      "desktop/electron/staged-install.cjs",
      "desktop/electron/static-assets.cjs",
      "desktop/electron/titlebar-chrome.cjs",
      "desktop/electron/user-browser-sessions.cjs",
      "desktop/electron/windows-power.cjs",
      "desktop/electron/workspace-ipc.cjs",
    ],
  },
  {
    id: "workspace-mutation",
    crate: "codevalanche-workspace-kernel",
    state: STATE.DEFAULT,
    note: "DEFAULT 2026-08-17: every product mutation executes through codevalanche-workspace-kernel; TypeScript retains authorization, containment preflight, serialization, and receipt verification only.",
    incumbent: [
      "lib/codevalanche/workspace/workspacePathPolicy.ts",
    ],
  },
  {
    id: "index",
    crate: "codevalanche-index-core",
    state: STATE.WIRED,
    note: "Reachable through the host; the product still walks and searches in TypeScript.",
    incumbent: [
      "lib/codevalanche/workspace/workspaceInventoryTraversal.ts",
      "lib/codevalanche/workspace/workspaceStoreFileTree.ts",
      "lib/codevalanche/workspace/tierResultCache.ts",
    ],
  },
  {
    id: "git",
    crate: "codevalanche-git-core",
    state: STATE.CUT,
    note: "CUT 2026-08-15. The incumbent is a sterile-env git RUNTIME; the crate reimplemented plumbing the product never asked Rust for.",
    incumbent: [
      "lib/codevalanche/workspace/git/codevalancheSterileGit.ts",
      "lib/codevalanche/workspace/git/codevalancheSterileGitRuntime.ts",
      "lib/codevalanche/workspace/git/gitStatusCache.ts",
    ],
  },
  {
    id: "mcp-transport",
    crate: "codevalanche-mcp-transport",
    state: STATE.CUT,
    note: "CUT 2026-08-15. Rust batch parsing would reopen an admission hole route.ts:151 closed on purpose. Three findings harvested into TypeScript instead; the id-collapse one was a live wrong-answer bug.",
    incumbent: ["lib/codevalanche/mcp-server", "lib/codevalanche/transport"],
  },
  {
    id: "update",
    crate: "codevalanche-downloader",
    state: STATE.RETIRED,
    note: "RETIRED 2026-08-29 (R3). Rust owns SHA-512 transfer, resume, inspect, clear, quarantine and publication; TypeScript retains feed/version policy, UI projection and signer/rollback handoff only.",
    incumbent: [
      "lib/desktop/codevalancheDesktopUpdateDownload.ts",
      "lib/desktop/codevalancheDesktopUpdateDownloadClient.ts",
      "lib/desktop/codevalancheDesktopUpdateTransferView.ts",
    ],
  },
  {
    id: "net",
    crate: "codevalanche-net-core",
    state: STATE.CUT,
    note: "CUT 2026-08-15. codevalancheOutboundHttpClient is stronger on address policy, redirects, budgets, streaming and encoding.",
    incumbent: ["lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts"],
  },
  {
    id: "config",
    crate: "codevalanche-config-core",
    state: STATE.CUT,
    note: "CUT 2026-08-15. A Rust hop reads a few KB and hands it back for TypeScript to re-validate: measured loss (1.34ms vs 0.62ms), and the crate schema cannot describe the document. Torn-write defect harvested instead.",
    incumbent: ["lib/desktop/codevalancheDesktopSettings.ts", "lib/desktop/codevalancheDesktopAutomationStore.ts"],
  },
];

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 128 * 1024 * 1024 });
}

/** Code lines: no blanks, no comment-only lines. Same rule as the census. */
function codeLines(path) {
  let text;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return 0;
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  let count = 0;
  let inBlock = false;
  for (const raw of text.split(/\r?\n/)) {
    let line = raw.trim();
    if (inBlock) {
      const end = line.indexOf("*/");
      if (end === -1) continue;
      line = line.slice(end + 2).trim();
      inBlock = false;
      if (line === "") continue;
    }
    const start = line.indexOf("/*");
    if (start !== -1 && line.indexOf("*/", start) === -1) {
      inBlock = true;
      line = line.slice(0, start).trim();
      if (line === "") continue;
    }
    if (line === "" || line.startsWith("//")) continue;
    count += 1;
  }
  return count;
}

/** Expands a directory entry to the tracked files inside it. */
function expand(entry) {
  if (!existsSync(entry)) return [];
  const listed = git("ls-files", "--", entry).split(/\r?\n/).filter(Boolean);
  return listed.length > 0 ? listed : [entry];
}

function main() {
  const rows = [];
  let liveTotal = 0;
  let retiredTotal = 0;
  // TypeScript that a CUT vertical leaves in place is not outstanding work. It
  // is the answer, and mixing it into the debt column would show a deficit that
  // no future commit is ever meant to close.
  let decidedTotal = 0;

  for (const vertical of VERTICALS) {
    const files = vertical.incumbent.flatMap(expand);
    let live = 0;
    const missing = [];
    for (const file of files) {
      if (existsSync(file)) live += codeLines(file);
      else missing.push(file);
    }
    // A claimed incumbent that is already gone counts as retired only when the
    // vertical says it retired it. Otherwise it is a stale claim, and saying so
    // is more useful than quietly counting it.
    for (const entry of vertical.incumbent) {
      if (!existsSync(entry) && vertical.state !== STATE.RETIRED) missing.push(entry);
    }
    if (vertical.state === STATE.CUT) decidedTotal += live;
    else liveTotal += live;
    if (vertical.state === STATE.RETIRED) retiredTotal += live;
    rows.push({
      id: vertical.id,
      crate: vertical.crate,
      state: vertical.state,
      incumbentFiles: files.length,
      incumbentLiveLines: live,
      staleClaims: [...new Set(missing)],
      note: vertical.note,
    });
  }

  const record = {
    ledgerVersion: LEDGER_VERSION,
    head: git("rev-parse", "HEAD").trim(),
    verticals: rows,
    totals: {
      incumbentStillLive: liveTotal,
      incumbentDecidedTypescript: decidedTotal,
      verticalsCut: rows.filter((row) => row.state === STATE.CUT).length,
      incumbentRetired: retiredTotal,
      verticalsRetired: rows.filter((row) => row.state === STATE.RETIRED).length,
      verticalsTotal: rows.length,
    },
  };

  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return;
  }

  process.stdout.write("R300-O replacement ledger\n\n");
  process.stdout.write(
    `${"vertical".padEnd(20)}${"state".padEnd(10)}${"TS still live".padStart(14)}  crate\n`,
  );
  process.stdout.write(`${"-".repeat(78)}\n`);
  for (const row of rows) {
    process.stdout.write(
      `${row.id.padEnd(20)}${row.state.padEnd(10)}${String(row.incumbentLiveLines).padStart(14)}  ${row.crate}\n`,
    );
    if (row.staleClaims.length > 0) {
      process.stdout.write(`${" ".repeat(20)}stale claim: ${row.staleClaims.join(", ")}\n`);
    }
  }
  process.stdout.write(`${"-".repeat(78)}\n`);
  process.stdout.write(
    `${"OUTSTANDING".padEnd(30)}${String(record.totals.incumbentStillLive).padStart(14)} TypeScript lines a live vertical still owes\n`,
  );
  process.stdout.write(
    `${"DECIDED (cut)".padEnd(30)}${String(record.totals.incumbentDecidedTypescript).padStart(14)} TypeScript lines kept on purpose\n`,
  );
  process.stdout.write(
    `${"RETIRED".padEnd(30)}${String(record.totals.incumbentRetired).padStart(14)} TypeScript lines deleted\n`,
  );
  process.stdout.write(
    `\n${record.totals.verticalsRetired} of ${record.totals.verticalsTotal} verticals have actually retired their incumbent; `
      + `${record.totals.verticalsCut} were cut after audit.\n`,
  );
  process.stdout.write(
    "A vertical below `retired` has not removed a failure mode; it has added a second implementation of one.\n",
  );
  process.stdout.write(
    "A vertical at `cut` removed nothing either -- but it is finished, and its TypeScript is the answer.\n",
  );
}

main();
