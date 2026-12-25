// W6 item 3 (owner, 16 Oct 2026): automatic return to the previous version.
// "The previous version is kept. If the new one fails to start twice, the old
// one is restored; the person sees 'Am revenit la versiunea anterioară'
// (localized); a crash report (version, stage, error) is sent ONLY with the
// telemetry consent; the crash information is kept locally."
//
// The native half (counting starts, the journal event, the local record, the
// remote switch) is unit-tested in update_boot_health_tests.rs; the two-version
// path through real installers is scenario B1 of
// scripts/codevalanche-tauri-install-rollback-scenarios.mjs (operator step).
// This file pins the installer shape, the renderer notice and the report.

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  buildCodevalancheDesktopUpdateRollbackNoticeView,
  CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILURE_REPORTED_KEY,
  parseCodevalancheDesktopUpdateBootFailure,
} from "../../lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice.ts"
import {
  CODEVALANCHE_BOOT_FAILURE_REPORT_CATEGORY,
  reportCodevalancheBootFailureOnce,
} from "../../app/studio/_components/codevalancheStudioBootFailureReport.ts"
import { STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS } from "../../lib/codevalanche/studio/studioUiStateDocument.ts"
import {
  CODEVALANCHE_BOOT_FAILURE_JOURNAL_LINES,
  CODEVALANCHE_ROLLBACK_SCENARIOS,
  isNewerVersion,
  parseRollbackJournal,
} from "../../scripts/codevalanche-tauri-install-rollback-scenarios.mjs"
import { compareCodevalancheDesktopVersions } from "../../lib/desktop/updates/codevalancheDesktopUpdateStatus.ts"

const repoRoot = process.cwd()
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8").replace(/\r\n/gu, "\n")

function functionBody(source: string, name: string): string {
  const matches = [...source.matchAll(new RegExp(`^\\s*Function ${name}\\n([\\s\\S]*?)^\\s*FunctionEnd`, "gmu"))]
  assert.equal(matches.length, 1, `function ${name} must be defined exactly once`)
  return matches[0][1]
}

const BOOT_FAILED = {
  outcome: "rolled_back",
  targetVersion: "0.2.9500",
  restoredVersion: "0.2.9426",
  reason: "boot-failed:fatal:sidecar_start_failed",
  attemptId: "journal-4242.777",
} as const

// ----- installer ---------------------------------------------------------------

test("installer: a committed update keeps the previous version and its executor until the next update", () => {
  const forward = read("desktop/src-tauri/installer-rollback.nsh")
  const afterSuccess = functionBody(forward, "CodevalancheDesktopAfterSuccess")
  assert.doesNotMatch(afterSuccess, /RemoveUpdateAside|Delete\s/u, "the success removes nothing: the previous version stays in .cvprev")
  // The next installer run clears a finished attempt's aside before it arms.
  const recover = functionBody(forward, "CodevalancheDesktopRecoverPrevious")
  assert.match(recover, /recover_clear:[\s\S]*codevalancheDesktopRemoveUpdateAside "0"[\s\S]*Delete "\$INSTDIR\\\$\{CODEVALANCHE_DESKTOP_UPDATE_JOURNAL\}"/u)
  const hooks = read("desktop/src-tauri/installer-hooks.nsh")
  assert.ok(hooks.indexOf("codevalancheDesktopRecoverPreviousUpdate") < hooks.indexOf("codevalancheDesktopArmUpdate"), "cleared before the arm")
  // The uninstaller removes the kept version too.
  const preUninstall = hooks.slice(hooks.indexOf("!macro NSIS_HOOK_PREUNINSTALL"), hooks.indexOf("!macro NSIS_HOOK_POSTUNINSTALL"))
  assert.match(preUninstall, /\$\{If\} \$\{FileExists\} "\$INSTDIR\\\.cvprev\\\*\.\*"[\s\S]*codevalancheDesktopRemoveUpdateAside/u)
})

test("installer: boot-failed reopens a committed attempt exactly like armed", () => {
  const forward = read("desktop/src-tauri/installer-rollback.nsh")
  const readJournal = functionBody(forward, "CodevalancheDesktopReadJournal")
  assert.match(readJournal, /\$\{ElseIf\} \$1 == "boot-failed"\n(?:\s*;[^\n]*\n)*\s*StrCpy \$CvJState "armed"\n/u)
  // ...without resetting what the committed attempt moved and wrote (only "armed" does).
  const bootFailedBranch = readJournal.slice(readJournal.indexOf('$1 == "boot-failed"'), readJournal.indexOf('$1 == "writing"'))
  assert.doesNotMatch(bootFailedBranch, /CvJWriting|CvJMoving|CvJRevoked/u)
  // The executor and the next installer act on "armed": both now cover a boot failure.
  const restore = read("desktop/src-tauri/installer-rollback-restore.nsh")
  assert.match(functionBody(restore, "CodevalancheDesktopRecoveryMain"), /\$\{If\} \$CvJState != "armed"/u)
  assert.match(functionBody(forward, "CodevalancheDesktopRecoverPrevious"), /\$\{If\} \$CvJState == "armed"/u)
})

test("installer: the kept version's size counts as free space for the next update", () => {
  const forward = read("desktop/src-tauri/installer-rollback.nsh")
  const disk = functionBody(forward, "CodevalancheDesktopAssertDiskSpace")
  const kept = disk.indexOf('${If} ${FileExists} "$INSTDIR\\.cvprev\\*.*"')
  assert.ok(kept > 0, "the disk check looks at the kept version")
  const block = disk.slice(kept, disk.indexOf("!ifdef CODEVALANCHE_DESKTOP_PAYLOAD_UNPACKED_MIB"))
  assert.match(block, /Call CodevalancheDesktopReadJournal\n\s*\$\{If\} \$CvJState == "committed"/u, "only a finished attempt's aside is removed before the arm")
  assert.match(block, /\$\{GetSize\} "\$INSTDIR\\\.cvprev" "\/S=0M" \$2 \$3 \$4/u)
  assert.match(block, /IntOp \$1 \$1 \+ \$2/u)
  assert.ok(kept < disk.indexOf('codevalancheDesktopFaultFlag "disk-space"'), "the rehearsal fault still forces the refusal")
})

test("installer: the rehearsal still measures the aside removal, now where it happens", () => {
  const forward = read("desktop/src-tauri/installer-rollback.nsh")
  const recover = functionBody(forward, "CodevalancheDesktopRecoverPrevious")
  assert.match(recover, /!ifdef CODEVALANCHE_DESKTOP_REHEARSAL_FAULTS\n\s*(?:;[^\n]*\n\s*)*Call CodevalancheDesktopRehearsalAsideReport\n\s*!endif/u)
})

// ----- rehearsal scenarios ------------------------------------------------------

test("scenarios: the journal reader and the success scenario follow the kept version; B1 drives a boot failure", () => {
  const reopened = parseRollbackJournal("from=0.2.9426\r\nto=0.2.9500\r\narmed\r\nwriting\r\ncommitted\r\nboot-failure=fatal:x\r\nboot-failed\r\n")
  assert.equal(reopened.state, "armed")
  assert.equal(parseRollbackJournal("armed\r\ncommitted\r\nboot-failed\r\nrolled-back\r\n").state, "rolled-back")
  assert.deepEqual(CODEVALANCHE_ROLLBACK_SCENARIOS.B1, { kind: "boot-failure", fault: "" })
  const script = read("scripts/codevalanche-tauri-install-rollback-scenarios.mjs")
  assert.match(script, /unhealthyStarts: 2/u)
  assert.match(script, /"update-boot-health\.json"/u)
  assert.match(script, /boot_failure_not_journaled/u)
  assert.match(script, /boot_failure_not_recorded_locally/u)
  assert.match(script, /previous_version_not_kept/u)
})

test("scenarios: rehearsal orders the numbered installers without offering them as public updates", () => {
  assert.equal(isNewerVersion("1.1.77+12", "1.1.77+2"), true)
  assert.equal(isNewerVersion("1.1.77.12", "1.1.77+11"), true)
  assert.equal(isNewerVersion("1.1.77+1", "1.1.77"), true)
  assert.equal(isNewerVersion("1.1.78", "1.1.77+12"), true)
  assert.equal(isNewerVersion("1.1.77+2", "1.1.77+12"), false)
  assert.equal(isNewerVersion("1.1.77.12", "1.1.77+12"), false)
  assert.equal(isNewerVersion("1.1.77+12broken", "1.1.77+11"), false)
  assert.equal(compareCodevalancheDesktopVersions("1.1.77+2", "1.1.77+12"), 0)
  assert.equal(compareCodevalancheDesktopVersions("1.1.77-stable-c91e485acf54+12", "1.1.77"), 0)
})

// ----- the notice ---------------------------------------------------------------

test("notice: a rollback after failed starts is recognised by its reason, nothing else is", () => {
  assert.deepEqual(parseCodevalancheDesktopUpdateBootFailure("boot-failed:fatal:sidecar_start_failed"), { stage: "fatal", error: "sidecar_start_failed" })
  assert.deepEqual(parseCodevalancheDesktopUpdateBootFailure("boot-failed:first-paint:no_healthy_start"), { stage: "first-paint", error: "no_healthy_start" })
  for (const other of ["", "postinstall-verify", "interrupted:boot-failed", "boot-failed:", "boot-failed:a", "boot-failed:a:b:c", "boot-failed:a b:c", "Boot-failed:a:b"]) {
    assert.equal(parseCodevalancheDesktopUpdateBootFailure(other), null, other)
  }
  assert.deepEqual(buildCodevalancheDesktopUpdateRollbackNoticeView(BOOT_FAILED, ""), {
    attemptId: BOOT_FAILED.attemptId,
    targetVersion: "0.2.9500",
    restoredVersion: "0.2.9426",
    bootFailed: true,
  })
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView({ ...BOOT_FAILED, reason: "postinstall-verify" }, "")?.bootFailed, false)
  assert.equal(buildCodevalancheDesktopUpdateRollbackNoticeView(BOOT_FAILED, BOOT_FAILED.attemptId), null, "dismissed per attempt, as before")
})

const BUNDLES = ["ar", "de", "en", "es", "fr", "hi", "id", "it", "ja", "ko", "ptBR", "ro", "ru", "ta", "tr", "vi", "zhHans", "zhHant"]

test("notice: 'Restored the previous version' is translated in all 18 locales with both versions", async () => {
  assert.equal(BUNDLES.length, 18)
  const texts = new Map<string, string>()
  for (const locale of BUNDLES) {
    const source = read(`lib/localization/bundles/${locale}Studio.ts`)
    const match = /"studio\.update\.rollback\.bootFailedNotice": ("(?:[^"\\]|\\.)*"),/u.exec(source)
    assert.ok(match, `${locale}: the key is missing`)
    const text = JSON.parse(match[1]) as string
    assert.ok(text.includes("{target}") && text.includes("{restored}"), `${locale}: ${text}`)
    texts.set(locale, text)
  }
  assert.match(texts.get("ro") ?? "", /^Am revenit la versiunea anterioară/u)
  assert.match(texts.get("en") ?? "", /^Restored the previous version/u)
  // Translated, not copied: no locale but English carries the English sentence.
  for (const [locale, text] of texts) if (locale !== "en") assert.notEqual(text, texts.get("en"), locale)
  const registry = read("lib/localization/codevalancheStudioHardcodedCopyLocaleKeys.ts")
  assert.match(registry, /"studio\.update\.rollback\.bootFailedNotice", \/\//u)
  assert.match(registry, /"studio\.update\.rollback\.bootFailedNotice": \["target","restored"\],/u)
  const component = read("app/studio/_components/CodevalancheStudioSidebarRollbackNotice.tsx")
  assert.match(component, /view\.bootFailed\n\s*(?:\/\/[^\n]*\n\s*)?\? studioT\("studio\.update\.rollback\.bootFailedNotice"/u)
  assert.match(component, /: studioT\("studio\.update\.rollback\.notice"/u)
})

// ----- the report -----------------------------------------------------------------

function memoryStorage() {
  const entries = new Map<string, string>()
  return {
    entries,
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => { entries.set(key, value) },
    removeItem: (key: string) => { entries.delete(key) },
  }
}

type Sent = { url: string; init: RequestInit }

function fakeFetch(sent: Sent[], answer: () => Response = () => new Response(JSON.stringify({ ok: true, id: "fb_1" }), { status: 200 })) {
  return (async (url: string, init: RequestInit) => {
    sent.push({ url, init })
    return answer()
  }) as unknown as typeof fetch
}

const ORIGIN = "https://accounts.codevalanche.example"

test("report: nothing leaves the device without the analytics consent", async () => {
  const sent: Sent[] = []
  const storage = memoryStorage()
  const outcome = await reportCodevalancheBootFailureOnce({
    lastInstall: BOOT_FAILED, consent: false, legacyTransport: true, origin: ORIGIN, platform: "windows", storage: storage as never, fetchLike: fakeFetch(sent),
  })
  assert.equal(outcome, "no_consent")
  assert.equal(sent.length, 0)
  assert.equal(storage.entries.size, 0)
})

test("report: with consent, one report (version, stage, error) per attempt through the feedback transport", async () => {
  const sent: Sent[] = []
  const storage = memoryStorage()
  const input = { lastInstall: BOOT_FAILED, consent: true, legacyTransport: true, origin: ORIGIN, platform: "windows" as const, storage: storage as never, fetchLike: fakeFetch(sent) }
  assert.equal(await reportCodevalancheBootFailureOnce(input), "sent")
  assert.equal(sent.length, 1)
  assert.equal(sent[0].url, `${ORIGIN}/api/codevalanche/accounts/feedback`)
  assert.equal(sent[0].init.method, "POST")
  assert.equal(sent[0].init.credentials, "omit")
  const body = JSON.parse(String(sent[0].init.body)) as Record<string, string>
  // Exactly the keys the feedback client sends, the person's consent among them (CV-027).
  assert.deepEqual(Object.keys(body).sort(), ["category", "consent", "description", "platform", "screen"])
  assert.equal(body.category, CODEVALANCHE_BOOT_FAILURE_REPORT_CATEGORY)
  assert.equal(body.platform, "windows")
  for (const fact of ["0.2.9500", "0.2.9426", "fatal", "sidecar_start_failed"]) assert.ok(body.description.includes(fact), fact)
  assert.equal(storage.entries.get(CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILURE_REPORTED_KEY), BOOT_FAILED.attemptId)
  // The next window of the same attempt sends nothing; a new attempt does.
  assert.equal(await reportCodevalancheBootFailureOnce(input), "already_reported")
  assert.equal(sent.length, 1)
  assert.equal(await reportCodevalancheBootFailureOnce({ ...input, lastInstall: { ...BOOT_FAILED, attemptId: "journal-1.2" } }), "sent")
  assert.equal(sent.length, 2)
  // The durable list keeps the guard across a restart.
  assert.ok((STUDIO_DURABLE_RENDERER_PREFERENCE_KEYS as readonly string[]).includes(CODEVALANCHE_DESKTOP_UPDATE_BOOT_FAILURE_REPORTED_KEY))
})

test("report: only a rollback after failed starts is reported; a failed send is retried later", async () => {
  const sent: Sent[] = []
  const storage = memoryStorage()
  const base = { consent: true, legacyTransport: true, origin: ORIGIN, platform: "windows" as const, storage: storage as never }
  for (const lastInstall of [null, { ...BOOT_FAILED, reason: "postinstall-verify" }, { ...BOOT_FAILED, outcome: "incomplete" as const }, { ...BOOT_FAILED, outcome: "succeeded" as const }]) {
    assert.equal(await reportCodevalancheBootFailureOnce({ ...base, lastInstall, fetchLike: fakeFetch(sent) }), "not_a_boot_failure")
  }
  assert.equal(await reportCodevalancheBootFailureOnce({ ...base, lastInstall: BOOT_FAILED, origin: null, fetchLike: fakeFetch(sent) }), "not_configured")
  assert.equal(sent.length, 0)
  const refused = fakeFetch(sent, () => new Response("{}", { status: 503 }))
  assert.equal(await reportCodevalancheBootFailureOnce({ ...base, lastInstall: BOOT_FAILED, fetchLike: refused }), "failed")
  assert.equal(storage.entries.size, 0, "not marked: the next window tries again")
})

test("report: the sidebar sends it only through the consent reader, once per window", () => {
  const component = read("app/studio/_components/CodevalancheStudioSidebarRollbackNotice.tsx")
  assert.match(component, /consent: readDesktopAnalyticsConsent\(\),/u)
  assert.match(component, /if \(bootFailureReportStarted \|\| !lastInstall \|\| !parseCodevalancheDesktopUpdateBootFailure\(lastInstall\.reason\)\) return/u)
  assert.match(component, /reportBootFailureWithConsent\(value\)/u)
})

// ----- review fix round (W6-FIX-UPD-ROLLBACK) -------------------------------------

test("installer: the 'armed' appended after boot-failed (for pre-W6 readers) keeps what the committed attempt moved", () => {
  const forward = read("desktop/src-tauri/installer-rollback.nsh")
  const readJournal = functionBody(forward, "CodevalancheDesktopReadJournal")
  assert.match(readJournal, /StrCpy \$CvJBootFailed 0/u, "every read starts with no boot failure")
  const armed = readJournal.slice(readJournal.indexOf('${If} $1 == "armed"'), readJournal.indexOf('${ElseIf} $1 == "committed"'))
  const reopened = armed.indexOf("${If} $CvJBootFailed == 1")
  const otherwise = armed.indexOf("${Else}")
  const reset = armed.indexOf('StrCpy $CvJMoving "|"')
  assert.ok(reopened > 0 && otherwise > reopened && reset > otherwise, armed)
  // The reason stays "interrupted:boot-failed", not "interrupted:armed".
  assert.match(armed.slice(reopened, otherwise), /StrCpy \$CvJLast "boot-failed"/u)
  assert.match(readJournal, /\$1 == "boot-failed"\n(?:\s*;[^\n]*\n)*\s*StrCpy \$CvJState "armed"\n\s*StrCpy \$CvJBootFailed 1\n/u)
})

test("scenarios: B2 interrupts the boot-failure rollback after the previous exe is back; the previous build finishes it", () => {
  assert.deepEqual(CODEVALANCHE_ROLLBACK_SCENARIOS.B2, { kind: "boot-failure-interrupted", fault: "kill-rollback-after-exe" })
  const restore = read("desktop/src-tauri/installer-rollback-restore.nsh")
  const rollback = functionBody(restore, "CodevalancheDesktopRollback")
  const seam = rollback.indexOf('codevalancheDesktopFaultKill "kill-rollback-after-exe"')
  assert.ok(seam > rollback.indexOf('codevalancheDesktopJournal "rb=exe"'), "after the previous exe is back")
  assert.ok(seam < rollback.indexOf('codevalancheDesktopJournal "rolled-back"'), "before the attempt is closed")
  // The lines B appends are the native ones (update_boot_health.rs journal_lines).
  const native = read("desktop/src-tauri/src/commands/authorities/update_boot_health_tests.rs")
  assert.ok(native.includes(String.raw`"boot-failure=fatal:sidecar_start_failed\r\nboot-failed\r\narmed\r\n"`), "the native test pins the same lines")
  assert.ok(read("desktop/src-tauri/src/commands/authorities/update_boot_health.rs").includes(String.raw`{BOOT_FAILED_EVENT}\r\narmed\r\n`))
  assert.equal(CODEVALANCHE_BOOT_FAILURE_JOURNAL_LINES("first-paint:rehearsal_interrupted"), "boot-failure=first-paint:rehearsal_interrupted\r\nboot-failed\r\narmed\r\n")
  const reopened = parseRollbackJournal(`from=0.2.9426\r\nto=0.2.9500\r\narmed\r\ncommitted\r\n${CODEVALANCHE_BOOT_FAILURE_JOURNAL_LINES("x:y")}rb=begin\r\nrb=exe\r\n`)
  assert.equal(reopened.state, "armed")
  const script = read("scripts/codevalanche-tauri-install-rollback-scenarios.mjs")
  assert.match(script, /previous_exe_not_back_at_crash/u)
  assert.match(script, /result\.boot = bootIsolated\(path\.join\(dirs\.install, EXE\), dirs\.profile\)/u)
})

test("report: a build with account v2 never sends it over the Legacy transport (local record only)", async () => {
  const sent: Sent[] = []
  const storage = memoryStorage()
  const outcome = await reportCodevalancheBootFailureOnce({
    lastInstall: BOOT_FAILED, consent: true, legacyTransport: false, origin: ORIGIN, platform: "windows", storage: storage as never, fetchLike: fakeFetch(sent),
  })
  assert.equal(outcome, "account_transport")
  assert.equal(sent.length, 0)
  assert.equal(storage.entries.size, 0)
  const component = read("app/studio/_components/CodevalancheStudioSidebarRollbackNotice.tsx")
  assert.match(component, /legacyTransport: !isDesktopAccountSignalsEnabled\(\),/u)
})
