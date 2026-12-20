import { codevalancheRoutePath } from "../generated/contracts/workspace-routes/index.ts"
/**
 * The page's one way to tell the SIDECAR that the boot is over.
 *
 * WHY IT IS A SEPARATE MODULE FROM THE LATCH. `studio.interactive` already
 * travels to the Tauri shell through
 * `codevalancheDesktopBootMilestoneClient.ts`, and the shell writes it to
 * `main.log`. The sidecar never learns it, so every per-boot job the sidecar
 * owns is scheduled against a delay guessed from a stopwatch. The guess that
 * cost the most is the temporary sweep: on the owner's installed 0.2.7717 it
 * fired at boot+15.4 s and ran 8 256 ms — 4 994 sequential recursive `fs.rm`
 * calls holding libuv's four threadpool threads for eight seconds, which
 * starves every other filesystem call in the process, including the manifest
 * reads an authorization decision is awaiting.
 *
 * The server-side latch lives in `codevalancheDesktopStudioInteractiveSignal.ts`
 * and keeps process state; importing it from a client component would pull that
 * state into the browser bundle. This module is the browser half and holds
 * nothing but a per-document latch and a `fetch`.
 *
 * WHAT IT CARRIES: nothing. No body, no timestamp, no detail. "The shell says it
 * is interactive" is the whole fact. It is idempotent, and it can only make
 * housekeeping start EARLIER than the 60 s ceiling it already has — a page that
 * never calls it changes nothing except that the sweep waits the full ceiling.
 *
 * IT MUST NEVER THROW. It is called from the same commit that reports the
 * milestone, inside the Studio's boot render. A rejected `fetch` — no host, a
 * dev server, a Playwright page, a session that is not established yet — is
 * swallowed: a housekeeping job that starts on its ceiling instead of on a
 * signal is a slower sweep, and the page is worth more than the signal.
 */

export const CODEVALANCHE_DESKTOP_STUDIO_INTERACTIVE_PATH =
  codevalancheRoutePath("/api/codevalanche-desktop/diagnostics/boot-timeline")

/**
 * Reported once per DOCUMENT, latched here, for the same reason the milestone
 * client latches: a re-render must not make a second call. A reload is a second
 * boot and gets a fresh module instance, which is correct — the server latch is
 * per process and refuses the duplicate anyway.
 */
let reported = false

/**
 * Tell the sidecar the boot is over. Returns true only when the call was made,
 * so a caller can tell "already reported" from "reported now" without a log.
 */
export function reportCodevalancheDesktopStudioInteractiveToSidecar(): boolean {
  if (reported) return false
  // Latched BEFORE the call: a `fetch` that throws synchronously must not leave
  // the signal unlatched and get sent again on the next render.
  reported = true
  try {
    void globalThis.fetch(CODEVALANCHE_DESKTOP_STUDIO_INTERACTIVE_PATH, {
      method: "POST",
      cache: "no-store",
      keepalive: true,
    }).catch(() => {})
  } catch {
    // Deliberate: see the module comment.
  }
  return true
}
