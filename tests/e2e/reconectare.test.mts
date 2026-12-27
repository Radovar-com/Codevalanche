/**
 * Ș6 (28 Nov 2026), proba de reconectare: internetul pică în timp ce agentul răspunde, apoi revine.
 *
 * Ce trebuie să vadă omul, în oricare din cele 17 limbi:
 *  - cât lipsește rețeaua, rândul agentului spune în limba lui că nu e conexiune și a câta reîncercare e,
 *    cu cifrele puse la locul lor (în arabă apărea „{retry}” pe ecran până pe 28 nov);
 *  - când rețeaua revine, rândul se întoarce la starea lui normală, fără „nu e conexiune” rămas agățat;
 *  - eticheta veche a rândului nu e înlocuită cu nimic inventat cât timp nu e o eroare.
 */
import "../_helpers/codevalancheTestSandboxIsolate.mts"
import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_HARNESS_TRANSPORT_ERROR_FORMAT } from "../../lib/agent/codevalancheAgentHarnessTelemetry.ts"
import {
  createAgentChatHarnessTelemetry,
  decorateDesktopProtocolRunningStatusLabel,
} from "../../app/studio/_components/containers/agentChatRunEventHandlers.ts"
import { formatAgentChatDesktopProtocolFailure } from "../../app/studio/_components/containers/agentChatDesktopProtocolLifecycle.ts"
import { settleAgentChatDesktopFailedDraft } from "../../app/studio/_components/containers/agentChatFailedDraftSettlement.ts"
import { translateCodevalancheStudio } from "../../lib/localization/codevalancheStudioLocalization.ts"
import { resolveAgentChatDesktopRunStartedAtMs } from "../../app/studio/_components/containers/agentChatDesktopRunReattachment.ts"
import { followAgentChatDesktopRunToTerminal } from "../../app/studio/_components/containers/agentChatDesktopRunFollow.ts"
import type { CodevalancheAgentStudioProjection } from "../../lib/agent/codevalancheAgentStudioProjection.ts"
import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"
import {
  installCodevalancheLocalizationSource,
  refreshCodevalancheLocalization,
} from "../../lib/localization/codevalancheLocalizationRuntime.ts"

await Promise.all(CODEVALANCHE_UI_LOCALE_TAGS.map((tag) => loadCodevalancheLocaleBundle(tag)))
// Rândul agentului citește limba din fereastră, ca în aplicație; fără ea ar rămâne mereu în engleză.
Object.assign(globalThis, { window: new EventTarget() })
let uiLocale: string = "en"
installCodevalancheLocalizationSource(async () => ({ settings: { uiLocale, timeFormat: "24-hour" }, writable: true }) as never)

async function inLimba(tag: string) {
  uiLocale = tag
  const snapshot = await refreshCodevalancheLocalization({ invalidate: true })
  assert.equal(snapshot.locale ?? tag, tag)
}

const ETICHETA = "Running desktop agent..."
let englezește = ""

function farăRețea() {
  const telemetry = createAgentChatHarnessTelemetry()
  telemetry.transportError = {
    format: CODEVALANCHE_HARNESS_TRANSPORT_ERROR_FORMAT, source: "claude_cli", retryable: true,
    attempt: 3, status: null, code: null, reason: "fetch failed: ECONNRESET", maxAttempts: 10, retryDelayMs: 2_000, provider: null,
  } as typeof telemetry.transportError
  return telemetry
}

for (const tag of ["en", ...CODEVALANCHE_UI_LOCALE_TAGS.filter((t) => t !== "en")]) {
  test(`${tag}: rețeaua pică, apoi revine, iar rândul agentului spune adevărul în limba omului`, async () => {
    await inLimba(tag)
    const telemetry = farăRețea()
    const căzut = decorateDesktopProtocolRunningStatusLabel(ETICHETA, telemetry) ?? ""
    assert.notEqual(căzut, ETICHETA, `${tag}: pierderea rețelei trebuie să se vadă`)
    if (tag === "en") englezește = căzut
    else if (englezește) assert.notEqual(căzut, englezește, `${tag}: rândul a rămas în engleză`)
    assert.doesNotMatch(căzut, /[{}]/u, `${tag}: loc de completat rămas pe ecran: ${căzut}`)
    assert.doesNotMatch(căzut, /unknown|ECONNRESET|fetch failed/u, `${tag}: motivul tehnic nu ajunge pe ecran`)
    // Bengala, persana și altele își scriu cifrele cu semnele lor.
    const cifre = new Intl.NumberFormat(tag)
    for (const cifra of [3, 10, 2]) assert.ok(căzut.includes(cifre.format(cifra)), `${tag}: lipsește cifra ${cifra}: ${căzut}`)

    // Rețeaua revine: motorul șterge eroarea de transport, iar rândul nu rămâne pe „nu e conexiune”.
    telemetry.transportError = null
    assert.equal(decorateDesktopProtocolRunningStatusLabel(ETICHETA, telemetry), ETICHETA)
  })
}

// Legătura cu motorul pică în timp ce agentul scrie răspunsul, apoi revine (urmărirea rulării după ce fluxul s-a închis).
// Ce trebuie să rămână adevărat: ce e deja pe ecran nu e șters cât lipsește legătura, nimic dintr-o altă rulare
// nu ajunge în conversație, răspunsul continuă când legătura revine, iar un Stop apăsat în pană nu lasă nimic să vină târziu.
function proiecție(runId: string, status: string, răspuns: string): CodevalancheAgentStudioProjection {
  return { runId, status, answer: răspuns } as unknown as CodevalancheAgentStudioProjection
}

test("legătura cu motorul pică în mijlocul răspunsului: ce e pe ecran rămâne, altă rulare nu intră, răspunsul continuă", async () => {
  const pași: Array<() => Promise<{ ok: boolean; projection?: CodevalancheAgentStudioProjection | null }>> = [
    async () => ({ ok: true, projection: proiecție("run-zi", "running", "Partea 1") }),
    async () => { throw new Error("fetch failed: ECONNRESET") },
    async () => { throw new Error("fetch failed: ECONNREFUSED") },
    async () => ({ ok: false }),
    async () => ({ ok: true, projection: proiecție("run-alta", "finished", "Răspunsul altei conversații") }),
    async () => ({ ok: true, projection: proiecție("run-zi", "running", "Partea 1, partea 2") }),
    async () => ({ ok: true, projection: proiecție("run-zi", "finished", "Partea 1, partea 2, gata") }),
  ]
  const peEcran: string[] = []
  let final: CodevalancheAgentStudioProjection | null = null
  const rezultat = await followAgentChatDesktopRunToTerminal({
    runId: "run-zi",
    restore: () => (pași.shift() ?? (async () => ({ ok: false })))(),
    isCurrent: () => true,
    onProjection: (p) => { peEcran.push(`${p.runId}:${(p as unknown as { answer: string }).answer}`) },
    onTerminal: (p) => { final = p },
    sleep: async () => {},
    maxAttempts: 20,
  })
  assert.equal(rezultat, "terminal")
  assert.deepEqual(peEcran, ["run-zi:Partea 1", "run-zi:Partea 1, partea 2", "run-zi:Partea 1, partea 2, gata"],
    "în pană nu se publică nimic (deci nu se șterge nimic), iar răspunsul altei rulări nu intră")
  assert.equal((final as CodevalancheAgentStudioProjection | null)?.status, "finished")
})

test("Stop apăsat cât lipsește legătura: urmărirea se oprește imediat, iar răspunsul care vine târziu nu mai scrie nimic", async () => {
  const stop = new AbortController()
  let răspundeTârziu: (v: { ok: boolean; projection?: CodevalancheAgentStudioProjection | null }) => void = () => {}
  const peEcran: string[] = []
  const urmărire = followAgentChatDesktopRunToTerminal({
    runId: "run-zi",
    signal: stop.signal,
    restore: () => new Promise((resolve) => { răspundeTârziu = resolve }),
    isCurrent: () => true,
    onProjection: (p) => { peEcran.push(p.status) },
    onTerminal: () => { peEcran.push("terminal") },
    sleep: async () => {},
  })
  await new Promise((resolve) => setImmediate(resolve))
  stop.abort()
  assert.equal(await urmărire, "stale")
  răspundeTârziu({ ok: true, projection: proiecție("run-zi", "finished", "venit după Stop") })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(peEcran, [], "nimic de după Stop nu ajunge pe ecran")
})

// Motorul repornește în timpul rulării. Cât e oprit, citirea nu răspunde: asta nu e un verdict și urmărirea așteaptă.
// După pornire, motorul fie a încheiat rularea (ecranul arată finalul), fie spune clar că rularea nu mai există:
// atunci ecranul nu mai „lucrează” încă o oră, ci se oprește îndată și spune că rezultatul nu a putut fi confirmat.
test("motorul repornește în timpul rulării și a încheiat-o: urmărirea trece de pană și se oprește la final", async () => {
  const pași: Array<() => Promise<{ ok: boolean; projection?: CodevalancheAgentStudioProjection | null; restoreState?: string }>> = [
    async () => ({ ok: true, projection: proiecție("run-zi", "running", "Partea 1"), restoreState: "attached" }),
    async () => { throw new Error("fetch failed: ECONNREFUSED") },
    async () => ({ ok: false, restoreState: "reconnecting" }),
    async () => ({ ok: true, projection: proiecție("run-zi", "interrupted", "Partea 1"), restoreState: "attached" }),
  ]
  const peEcran: string[] = []
  const rezultat = await followAgentChatDesktopRunToTerminal({
    runId: "run-zi",
    restore: () => (pași.shift() ?? (async () => ({ ok: false })))(),
    isCurrent: () => true,
    onProjection: (p) => { peEcran.push(p.status) },
    onTerminal: () => {},
    sleep: async () => {},
    maxAttempts: 50,
  })
  assert.equal(rezultat, "terminal")
  assert.deepEqual(peEcran, ["running", "interrupted"])
})

test("motorul repornește și spune că rularea nu mai există: ecranul se oprește îndată, nu după o oră", async () => {
  let citiri = 0
  const rezultat = await followAgentChatDesktopRunToTerminal({
    runId: "run-zi",
    restore: async () => { citiri += 1; return citiri === 1 ? { ok: false, restoreState: "reconnecting" } : { ok: false, restoreState: "gone" } },
    isCurrent: () => true,
    onTerminal: () => { throw new Error("nu are final") },
    sleep: async () => {},
  })
  assert.equal(rezultat, "gone")
  assert.equal(citiri, 2, "după răspunsul clar „nu mai există” nu se mai întreabă")
})

// Rețeaua sau motorul cad chiar la Trimite: cererea nu ajunge. Cuvintele omului se întorc în căsuță (o singură
// dată: dacă motorul a luat mesajul, ele rămân doar în conversație), iar mesajul de pe ecran e în limba lui,
// fără textul tehnic englezesc al browserului („Failed to fetch”) lipit la început.
test("rețeaua cade la Trimite: cuvintele se întorc o singură dată", () => {
  const văzut: string[] = []
  const porți = {
    restoreSubmittedDraftToComposer: () => { văzut.push("înapoi în căsuță") },
    clearSubmittedComposerDraft: () => { văzut.push("căsuța golită") },
  }
  const ciornă = { id: "draft-1" } as never
  settleAgentChatDesktopFailedDraft(porți as never, ciornă, {} as never, null)
  settleAgentChatDesktopFailedDraft(porți as never, ciornă, {} as never, "run-luat")
  assert.deepEqual(văzut, ["înapoi în căsuță", "căsuța golită"], "fără rulare: înapoi; cu rulare: doar în conversație, nu de două ori")
})

for (const tag of ["en", ...CODEVALANCHE_UI_LOCALE_TAGS.filter((t) => t !== "en")]) {
  test(`${tag}: rețeaua cade la Trimite și mesajul e în limba omului, fără textul tehnic al browserului`, async () => {
    await inLimba(tag)
    for (const eroare of [new TypeError("Failed to fetch"), new TypeError("NetworkError when attempting to fetch resource."), new TypeError("Load failed"), new Error("fetch failed: ECONNREFUSED")]) {
      const pe = formatAgentChatDesktopProtocolFailure(eroare)
      assert.doesNotMatch(pe, /Failed to fetch|NetworkError|Load failed|fetch failed|ECONN/u, `${tag}: ${pe}`)
      assert.doesNotMatch(pe, /[{}]/u, `${tag}: ${pe}`)
    }
  })
}

// Somnul PC-ului: ceasul sare înainte cu ore, iar prima citire după trezire găsește rețeaua încă oprită.
// Urmărirea nu ia somnul drept final și nu se termină; ceasul rulării vine de la motor, nu de la ceasul local care a sărit.
test("PC-ul doarme 8 ore în timpul rulării: la trezire urmărirea continuă, iar ceasul rulării nu arată 8 ore în plus", async () => {
  const opt = 8 * 60 * 60 * 1000
  let acum = Date.parse("2026-11-28T10:00:00.000Z")
  const pași: Array<() => Promise<{ ok: boolean; projection?: CodevalancheAgentStudioProjection | null }>> = [
    async () => ({ ok: true, projection: proiecție("run-zi", "running", "Partea 1") }),
    async () => { acum += opt; throw new Error("fetch failed: ENETUNREACH") },
    async () => { throw new Error("Failed to fetch") },
    async () => ({ ok: true, projection: proiecție("run-zi", "finished", "Partea 1, gata") }),
  ]
  const peEcran: string[] = []
  const rezultat = await followAgentChatDesktopRunToTerminal({
    runId: "run-zi",
    restore: () => (pași.shift() ?? (async () => ({ ok: false })))(),
    isCurrent: () => true,
    onProjection: (p) => { peEcran.push(p.status) },
    onTerminal: () => {},
    sleep: async () => {},
  })
  assert.equal(rezultat, "terminal")
  assert.deepEqual(peEcran, ["running", "finished"])
  // Motorul a rulat 45 s din cele 8 ore (procesul a dormit și el): ecranul ia durata lui, nu ceasul local.
  const pornit = resolveAgentChatDesktopRunStartedAtMs({ serverElapsedMs: 45_000, nowMs: acum, fallbackStartedAtMs: acum - opt })
  assert.equal(acum - (pornit ?? 0), 45_000)
  // Un ceas al motorului care după trezire e înaintea celui local nu dă o durată negativă.
  const viitor = resolveAgentChatDesktopRunStartedAtMs({ serverStartedAt: new Date(acum + 60_000).toISOString(), serverElapsedMs: 45_000, nowMs: acum, fallbackStartedAtMs: null })
  assert.equal(acum - (viitor ?? 0), 45_000)
})

// Două ferestre deschise pe aceeași conversație: fiecare își urmărește singură rularea.
// Stop într-una nu lasă în ea nimic venit târziu și nu oprește cealaltă; iar un al doilea Trimite din cealaltă
// fereastră, cât rulează mesajul primei, e refuzat de motor cu o propoziție în limba omului, fără cod.
test("două ferestre urmăresc aceeași rulare: Stop într-una nu o atinge pe cealaltă", async () => {
  const motor = [proiecție("run-zi", "running", "Partea 1"), proiecție("run-zi", "running", "Partea 1, 2"), proiecție("run-zi", "finished", "gata")]
  const citește = (i: { n: number }) => async () => ({ ok: true, projection: motor[Math.min(i.n++, motor.length - 1)] })
  const stopA = new AbortController()
  const a: string[] = [], b: string[] = []
  const ia = { n: 0 }, ib = { n: 0 }
  const fereastraA = followAgentChatDesktopRunToTerminal({
    runId: "run-zi", signal: stopA.signal, restore: citește(ia), isCurrent: () => true,
    onProjection: (p) => { a.push(p.status); if (a.length === 1) stopA.abort() }, onTerminal: () => { a.push("final") }, sleep: async () => {},
  })
  const fereastraB = followAgentChatDesktopRunToTerminal({
    runId: "run-zi", restore: citește(ib), isCurrent: () => true,
    onProjection: (p) => { b.push(p.status) }, onTerminal: () => { b.push("final") }, sleep: async () => {},
  })
  assert.deepEqual(await Promise.all([fereastraA, fereastraB]), ["stale", "terminal"])
  assert.deepEqual(a, ["running"], "după Stop, fereastra A nu mai primește nimic")
  assert.deepEqual(b, ["running", "running", "finished", "final"], "fereastra B merge până la capăt")
})

for (const tag of ["en", ...CODEVALANCHE_UI_LOCALE_TAGS.filter((t) => t !== "en")]) {
  test(`${tag}: al doilea Trimite din altă fereastră, cât rulează primul, e refuzat cu o propoziție fără cod`, async () => {
    await inLimba(tag)
    const pe = formatAgentChatDesktopProtocolFailure(new Error("codevalanche_desktop_conversation_queue_claim_active"))
    assert.doesNotMatch(pe, /codevalanche_|_claim_|[{}]/u, `${tag}: ${pe}`)
    assert.equal(pe, translateCodevalancheStudio("studio.runStatus.queuedMessageStillRunning"), `${tag}: omul trebuie să afle că mesajul celeilalte ferestre încă rulează`)
    if (tag === "en") englezeșteCoadă = pe
    else assert.notEqual(pe, englezeșteCoadă, `${tag}: a rămas în engleză`)
  })
}
let englezeșteCoadă = ""
