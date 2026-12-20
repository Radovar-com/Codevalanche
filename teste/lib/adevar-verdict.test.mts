import assert from "node:assert/strict"
import test from "node:test"
import { verdictDecizie, verdictTrimitere, type Observatie, type ObservatieDecizie } from "./adevar-verdict.ts"

// Each known way a Send went wrong in November 2026 reads as its own verdict, and only the healthy one passes.
const o = (casuta: string, bule: number, tureNoi: number, motiv: string | null = null, salvat?: number): Observatie =>
  ({ ecran: { casuta, bule, motiv }, agent: { tureNoi }, ...(salvat === undefined ? {} : { salvat: { bule: salvat } }) })
const fel = (x: Observatie) => verdictTrimitere(x).fel

test("the healthy Send: one turn, one bubble, an empty box, still one bubble after a restart", () => {
  assert.deepEqual(verdictTrimitere(o("", 1, 1)), { fel: "plecat", ok: true, descriere: "mesajul a plecat o singură dată și se vede o singură dată" })
  assert.equal(fel(o("", 1, 1, null, 1)), "plecat")
})

test("drum-14 round 4 on 1.1.74.17: the words stayed in the box, no turn, nothing said", () => {
  assert.equal(fel(o("Reply exactly PING_4_mwust078. Nothing else.", 0, 0)), "blocat-in-tacere")
})

test("SOL-24n 0013: the same, but the screen says why, is an honest refusal and still not a pass", () => {
  const v = verdictTrimitere(o("Reply exactly PING", 0, 0, "Models are still loading"))
  assert.equal(v.fel, "oprit-cu-motiv")
  assert.equal(v.ok, false)
})

test("SOL-24n 0014: the agent received it and the bubble vanished from the screen", () => {
  assert.equal(fel(o("", 0, 1)), "plecat-fara-bula")
})

test("a Send lost on 'busy' or an expired model ticket: the box emptied, nothing went", () => {
  assert.equal(fel(o("", 0, 0)), "pierdut")
  assert.equal(fel(o("", 1, 0)), "afisat-dar-netrimis")
})

test("one Send, two turns or two bubbles, is a double", () => {
  assert.equal(fel(o("", 1, 2)), "dublat")
  assert.equal(fel(o("", 2, 1)), "dublat")
  assert.equal(fel(o("", 1, 1, null, 2)), "dublat")
})

test("it went but the words stayed in the box, so the next Send repeats them", () => {
  assert.equal(fel(o("Reply exactly PING", 1, 1)), "plecat-casuta-plina")
})

test("it went, but after closing and opening again the bubble is gone", () => {
  assert.equal(fel(o("", 1, 1, null, 0)), "nesalvat")
})

test("only one verdict passes", () => {
  const cases = [o("", 1, 1), o("x", 0, 0), o("x", 0, 0, "why"), o("", 0, 0), o("", 1, 0), o("", 0, 1), o("x", 1, 1), o("", 1, 2), o("", 1, 1, null, 0)]
  assert.deepEqual(cases.map(c => verdictTrimitere(c).ok), [true, false, false, false, false, false, false, false, false])
})


const d = (carduri: number, inAsteptare: string[], stare = "waiting_approval"): ObservatieDecizie => ({ ecran: { carduri }, agent: { inAsteptare, stare } })
const inainte = d(1, ["ap_1"])

test("a question can resume from interrupted only with the same live request and card", () => {
  const before = d(1, ["q1"], "waiting_user_input")
  assert.equal(verdictDecizie(before, d(1, ["q1"], "interrupted"), "intrebare").ok, true)
  assert.equal(verdictDecizie(before, d(1, ["q2"], "interrupted"), "intrebare").ok, false)
  assert.equal(verdictDecizie(inainte, d(1, ["ap_1"], "interrupted")).ok, false)
})

test("a decision still waiting after a restart, shown once, is back in place", () => {
  assert.deepEqual(verdictDecizie(inainte, d(1, ["ap_1"])), { fel: "la-loc", ok: true })
  assert.equal(verdictDecizie(inainte, d(1, ["ap_1", "ap_2"])).ok, false)
  assert.equal(verdictDecizie(inainte, d(1, ["ap_1"], "finished")).ok, false)
  assert.equal(verdictDecizie(inainte, d(1, ["ap_1"], "running")).ok, false)
  assert.equal(verdictDecizie(d(0, ["ap_1"]), d(1, ["ap_1"])).ok, false)
})

test("each way a decision goes missing after a restart has its own verdict", () => {
  assert.equal(verdictDecizie(inainte, d(0, ["ap_1"])).fel, "disparuta-de-pe-ecran")
  assert.equal(verdictDecizie(inainte, d(1, [], "running")).fel, "fantoma")
  assert.equal(verdictDecizie(inainte, d(0, [], "running")).fel, "pierduta")
  assert.equal(verdictDecizie(inainte, d(0, [], "interrupted")).fel, "inchisa-la-repornire")
  assert.equal(verdictDecizie(inainte, d(2, ["ap_1"])).fel, "dublata")
  assert.equal(verdictDecizie(inainte, d(1, ["ap_2"])).fel, "alta-decizie")
  for (const after of [d(0, ["ap_1"]), d(1, []), d(0, []), d(0, [], "interrupted"), d(2, ["ap_1"]), d(1, ["ap_2"])]) {
    assert.equal(verdictDecizie(inainte, after).ok, false)
  }
})

test("drum-20: only agreement with the expected native state passes", async () => {
  const { verdictStare } = await import("./adevar-verdict.ts")
  const base = { asteptat: "stopped", ecran: { bara: "stopped", tasks: "stopped", fir: "stopped" }, agent: "stopped", durataMs: 4000 } as const
  const cases: [Parameters<typeof verdictStare>[0], string][] = [
    [base, "la-fel"],
    [{ ...base, ecran: { ...base.ecran, bara: "running" } }, "card-in-urma"],
    [{ ...base, ecran: { ...base.ecran, tasks: "running" } }, "card-in-urma"],
    [{ ...base, ecran: { ...base.ecran, fir: "running" } }, "fir-in-urma"],
    [{ ...base, ecran: { bara: "running", tasks: "running", fir: "running" } }, "se-contrazic"],
    [{ ...base, agent: "finished" }, "terminat-natural"],
    [{ ...base, agent: "failed" }, "tura-esuata"],
    [{ ...base, agent: "unknown" }, "nedovedit"],
    [{ ...base, salvat: { ...base.ecran, agent: "running" } }, "nesalvat"],
  ]
  const verdicts = cases.map(([observatie, fel]) => {
    const v = verdictStare(observatie)
    assert.equal(v.fel, fel)
    return v
  })
  assert.equal(verdicts.filter(v => v.ok).length, 1)
  assert.equal(verdictStare({ ...base, durataMs: 5001 }).pragPropusDepasit, true)
})

test("drum-23: a queue label alone never proves delivery", async () => {
  const { verdictIndrumare } = await import("./adevar-verdict.ts")
  const base = { mod: "live", bule: 1, sursaVizibila: true, blocat: false, coadaVazuta: false,
    tureInPlus: 0, efecte: 1, efectInTuraInitiala: true, efectExact: true, livrareCorelata: true, salvat: true } as const
  const cases: [Parameters<typeof verdictIndrumare>[0], string][] = [
    [base, "primit-in-tura"],
    [{ ...base, bule: 0 }, "bula-lipsa"],
    [{ ...base, sursaVizibila: false }, "bula-lipsa"],
    [{ ...base, blocat: true }, "neconfirmat-ramas"],
    [{ ...base, tureInPlus: 2, efectInTuraInitiala: false }, "tura-in-plus"],
    [{ ...base, efecte: 0 }, "pierdut"],
    [{ ...base, efecte: 2 }, "pierdut"],
    [{ ...base, efectExact: false }, "efect-gresit"],
    [{ ...base, mod: "queue", efectInTuraInitiala: false, coadaVazuta: true, tureInPlus: 1, livrareCorelata: false }, "la-coada-vizibil"],
    [{ ...base, efectInTuraInitiala: false }, "nedovedit"],
    [{ ...base, mod: "queue", coadaVazuta: true, efectInTuraInitiala: false }, "la-coada-vizibil"],
    [{ ...base, mod: "queue", coadaVazuta: true, efectInTuraInitiala: false, tureInPlus: 1 }, "livrat-din-coada"],
  ]
  const verdicts = cases.map(([observatie, fel]) => {
    const v = verdictIndrumare(observatie)
    assert.equal(v.fel, fel)
    return v
  })
  assert.equal(verdicts.filter(v => v.ok).length, 2)
})

test("drum-24: a saved question has the same id and options, and an answer has one effect", async () => {
  const { verdictIntrebare } = await import("./adevar-verdict.ts")
  const base = { stare: "waiting_user_input", cerere: "q1", intrebari: ["q"], evenimenteCerere: 1, carduri: 1, optiuniVizibile: ["A", "B"] }
  assert.equal(verdictIntrebare(base, base, 1, 1).fel, "la-loc")
  assert.equal(verdictIntrebare(base, { ...base, stare: "failed" }).fel, "inchisa-la-repornire")
  assert.equal(verdictIntrebare(base, { ...base, evenimenteCerere: 2 }).fel, "dublata")
  assert.equal(verdictIntrebare(base, { ...base, intrebari: ["q", "unexpected"] }).fel, "dublata")
  assert.equal(verdictIntrebare(base, { ...base, carduri: 0 }).fel, "disparuta-de-pe-ecran")
  assert.equal(verdictIntrebare(base, { ...base, stare: "running" }).fel, "fantoma")
  assert.equal(verdictIntrebare(base, { ...base, cerere: "different" }).fel, "alta-decizie")
  assert.equal(verdictIntrebare(base, { ...base, optiuniVizibile: ["C", "D"] }).fel, "optiuni-schimbate")
  assert.equal(verdictIntrebare(base, base, 2, 1).fel, "raspuns-dublat")
  assert.equal(verdictIntrebare(base, base, 1, 2).fel, "raspuns-dublat")
  assert.equal(verdictIntrebare(base, base, 0, 1).fel, "raspuns-fara-efect")
})
test("drum-24: only a complete and once-resumed snapshot passes", async () => {
  const { verdictRevenire } = await import("./adevar-verdict.ts")
  const row = { id: "id", title: "title", mesaje: ["1"], stare: "running" }
  const base = { inainte: [row], dupa: [row], activa: row.id, vizibila: true, continuari: 0, efecte: 1, continuareOferita: false }
  const cases: [Parameters<typeof verdictRevenire>[0], string][] = [
    [base, "la-loc"],
    [{ ...base, dupa: [] }, "conversatie-lipsa"],
    [{ ...base, dupa: [{ ...row, mesaje: [] }] }, "mesaj-lipsa"],
    [{ ...base, dupa: [{ ...row, mesaje: ["1", "1"] }] }, "mesaj-dublat"],
    [{ ...base, dupa: [{ ...row, stare: "failed" }] }, "stare-schimbata"],
    [{ ...base, continuari: 2 }, "reluat-de-doua-ori"],
    [{ ...base, efecte: 0 }, "nedovedit"],
  ]
  const passive = { id: "passive", title: "other", mesaje: ["original"], stare: "finished" }
  const continued = { ...row, mesaje: [...row.mesaje, "legitimate next reply"] }
  assert.equal(verdictRevenire({ ...base, inainte: [row, passive], dupa: [continued, passive] }).fel, "la-loc")
  const passiveExtra = { ...passive, mesaje: [...passive.mesaje, "unexpected extra"] }
  assert.equal(verdictRevenire({ ...base, inainte: [row, passive], dupa: [continued, passiveExtra] }).fel, "mesaj-suplimentar")
  assert.equal(cases.map(([observation, fel]) => {
    const v = verdictRevenire(observation)
    assert.equal(v.fel, fel)
    return v
  }).filter(v => v.ok).length, 1)
})

test("drum-21: only a user-cancelled turn with a stable file and screen passes", async () => {
  const { verdictStop } = await import("./adevar-verdict.ts")
  const base = { stareLaClic: "running", stareAgent: "cancelled", stopVizibil: false, stareOpritVizibila: true,
    inCrestereInainte: true, liniiLaConfirmare: 11, liniiDupa: 11, intervalMs: 15_000, schimbatDupaRestart: false }
  const cases: [Parameters<typeof verdictStop>[0], string][] = [
    [base, "oprit"],
    [{ ...base, stareLaClic: "finished" }, "terminat-natural"],
    [{ ...base, stareAgent: "failed" }, "tura-esuata"],
    [{ ...base, inCrestereInainte: false }, "nedovedit"],
    [{ ...base, liniiDupa: 12 }, "inca-scrie"],
    [{ ...base, stopVizibil: true }, "agent-oprit-ecran-lucreaza"],
    [{ ...base, stareAgent: "running" }, "ecran-oprit-agent-lucreaza"],
    [{ ...base, stareAgent: "running", stopVizibil: true }, "stop-fara-efect"],
    [{ ...base, intervalMs: 14_999 }, "nedovedit"],
    [{ ...base, schimbatDupaRestart: true }, "nesalvat"],
  ]
  assert.equal(cases.map(([observation, fel]) => {
    const v = verdictStop(observation)
    assert.equal(v.fel, fel)
    return v
  }).filter(v => v.ok).length, 1)
})

test("drum-22: all queue witnesses agree on the same three deliveries", async () => {
  const { verdictCoada } = await import("./adevar-verdict.ts")
  const list = ["Q1", "Q2", "Q3"]
  const base = { asteptate: list, coadaInitiala: list, coadaCurenta: [], bule: list,
    ture: list.map(prompt => ({ prompt, stare: "finished" })), efecte: list, dupaRestart: false }
  const cases: [Parameters<typeof verdictCoada>[0], string][] = [
    [base, "in-ordine-o-data"],
    [{ ...base, bule: ["Q1", "Q2"] }, "pierdut"],
    [{ ...base, ture: [...base.ture, { prompt: "Q2", stare: "finished" }] }, "dublat"],
    [{ ...base, coadaInitiala: ["Q2", "Q1", "Q3"] }, "alta-ordine"],
    [{ ...base, ture: [base.ture[1]!, base.ture[0]!, base.ture[2]!] }, "alta-ordine"],
    [{ ...base, coadaCurenta: ["Q3"] }, "ramas-la-coada"],
    [{ ...base, efecte: ["Q1", "Q2"], dupaRestart: true }, "nesalvat"],
    [{ ...base, ture: [{ prompt: null, stare: "finished" }] }, "nedovedit"],
  ]
  assert.equal(cases.map(([observation, fel]) => {
    const v = verdictCoada(observation)
    assert.equal(v.fel, fel)
    return v
  }).filter(v => v.ok).length, 1)
})

test("drum-18: a late duplicate, foreign turn, or absent native proof can overturn Send", () => {
  const baseline = { ...o("", 1, 1, null, 1), corelare: { martorAgent: true, efecte: 1, tureStraine: 0 } }
  assert.equal(fel(baseline), "plecat")
  assert.equal(fel({ ...baseline, corelare: { ...baseline.corelare, opritDupaTrimitere: true, efecte: 0 } }), "oprit-dupa-enter-click")
  assert.equal(fel({ ...baseline, corelare: { ...baseline.corelare, martorAgent: false } }), "nedovedit")
  assert.equal(fel({ ...baseline, corelare: { ...baseline.corelare, tureStraine: 1 } }), "tura-straina")
  assert.equal(fel({ ...baseline, corelare: { ...baseline.corelare, efecte: 2 } }), "dublat")
  assert.equal(fel({ ...baseline, salvat: { bule: 1, tureNoi: 2 } }), "dublat")
  assert.equal(fel({ ...baseline, salvat: { bule: 1, tureNoi: 0 } }), "nesalvat")
  assert.equal(fel({ ...baseline, ecran: { ...baseline.ecran, casuta: "PING" } }), "plecat-casuta-plina")
})

test("drum-17: the chosen provider, model, account, permission and folder must agree", async () => {
  const { verdictAlegere } = await import("./adevar-verdict.ts")
  const base = { agent: true, model: true, modelEcran: true, cont: true, permisiune: true, folder: true, folderEcran: true, fisier: true, fisierStrain: false, salvat: true }
  const cases: [Parameters<typeof verdictAlegere>[0], string][] = [
    [base, "cel-ales"],
    [{ ...base, agent: false }, "alt-agent"],
    [{ ...base, model: false }, "alt-model"],
    [{ ...base, cont: false }, "alt-cont"],
    [{ ...base, permisiune: false }, "alta-permisiune"],
    [{ ...base, folder: false }, "alt-folder"],
    [{ ...base, fisierStrain: true }, "fisier-in-alt-loc"],
    [{ ...base, fisier: false }, "nedovedit"],
    [{ ...base, folder: null }, "nedovedit"],
    [{ ...base, salvat: false }, "nesalvat"],
  ]
  assert.equal(cases.map(([observation, fel]) => {
    const v = verdictAlegere(observation)
    assert.equal(v.fel, fel)
    return v
  }).filter(v => v.ok).length, 1)
})

test("drum-19: one native answer appears exactly once and in full", async () => {
  const { verdictRaspuns } = await import("./adevar-verdict.ts")
  const text = "COD_1\nCOD_2\nCOD_3"
  const base = { cerut: text, ecran: { ultimul: text, bule: 1 }, agent: { raspunsuri: [text], terminat: true },
    salvat: { ultimul: text, bule: 1, istoric: [text] } }
  const cases: [Parameters<typeof verdictRaspuns>[0], string][] = [
    [base, "identic"],
    [{ ...base, ecran: { ultimul: "COD_1\nCOD_2", bule: 1 } }, "trunchiat"],
    [{ ...base, ecran: { ultimul: "COD_1\nCOD_3\nCOD_2", bule: 1 } }, "diferit"],
    [{ ...base, ecran: { ultimul: text, bule: 2 } }, "dublat"],
    [{ ...base, ecran: { ultimul: "", bule: 0 } }, "lipsa-pe-ecran"],
    [{ ...base, salvat: { ultimul: text, bule: 1, istoric: [] } }, "nesalvat"],
    [{ ...base, agent: { raspunsuri: [], terminat: true } }, "nedovedit"],
  ]
  assert.equal(cases.map(([observation, fel]) => {
    const v = verdictRaspuns(observation)
    assert.equal(v.fel, fel)
    return v
  }).filter(v => v.ok).length, 1)
})

test("drum-23: DEFAULT followed by the correction is valid only in Queue", async () => {
  const { efectIndrumare } = await import("./adevar-verdict.ts")
  assert.equal(efectIndrumare("COD_X\n", "COD_X", "live"), true)
  assert.equal(efectIndrumare("DEFAULT\nCOD_X\n", "COD_X", "live"), false)
  assert.equal(efectIndrumare("DEFAULT\r\nCOD_X\r\n", "COD_X", "queue"), true)
  assert.equal(efectIndrumare("\uFEFFDEFAULT\r\nCOD_X\r\n", "COD_X", "queue"), true)
  assert.equal(efectIndrumare("\uFEFFDEFAULT\r\nCOD_X\r\n", "COD_X", "live"), false)
  assert.equal(efectIndrumare("\uFEFFCOD_X\r\n", "COD_X", "live"), true)
  assert.equal(efectIndrumare("DEFAULT\r\n\uFEFFCOD_X\r\n", "COD_X", "queue"), false)
  assert.equal(efectIndrumare("COD_X\nDEFAULT\n", "COD_X", "queue"), false)
  assert.equal(efectIndrumare("COD_X\nCOD_X\n", "COD_X", "live"), false)
})

test("drum-17: stable but wrong screen model and folder are rejected independently", async () => {
  const { folderAfisatAles, modelAfisatAles, verdictAlegere } = await import("./adevar-verdict.ts")
  assert.equal(modelAfisatAles("Haiku 5.5", "claude-haiku-5-5", "Claude Haiku 5.5"), true)
  assert.equal(folderAfisatAles("C:\\work\\copy", "C:/work/copy"), true)
  const expected = { agent: true, model: true, cont: true, permisiune: true, folder: true,
    fisier: true, fisierStrain: false, salvat: true }
  assert.equal(verdictAlegere({ ...expected, modelEcran: modelAfisatAles("Sonnet", "claude-haiku-5-5"), folderEcran: true }).fel, "alt-model")
  assert.equal(verdictAlegere({ ...expected, modelEcran: true, folderEcran: folderAfisatAles("C:/work/root", "C:/work/copy") }).fel, "alt-folder")
  assert.equal(verdictAlegere({ ...expected, modelEcran: true, folderEcran: folderAfisatAles(null, "C:/work/copy") }).fel, "nedovedit")
})

test("drum-20/21: Stop recognizes both observed copies without treating a failure as stopped", async () => {
  const { TEXT_OPRIRE } = await import("./adevar-verdict.ts")
  assert.equal(TEXT_OPRIRE.test("The run was stopped."), true)
  assert.equal(TEXT_OPRIRE.test("The run was stopped before it produced an answer."), true)
  assert.equal(TEXT_OPRIRE.test("Rularea a fost oprită."), true)
  assert.equal(TEXT_OPRIRE.test("The run failed."), false)
  assert.equal(TEXT_OPRIRE.test("The run finished."), false)
})

test("drum-23: a late confirmation cannot erase a Checking bubble at 30 seconds", async () => {
  const { verdictIndrumare } = await import("./adevar-verdict.ts")
  const base = { mod: "live", bule: 1, sursaVizibila: true, blocat: false, coadaVazuta: false,
    tureInPlus: 0, efecte: 1, efectInTuraInitiala: true, efectExact: true, livrareCorelata: true, salvat: true } as const
  assert.equal(verdictIndrumare({ ...base, limita: { masuratLaMs: 30_100, elementVazut: true, blocat: false } }).fel, "primit-in-tura")
  assert.equal(verdictIndrumare({ ...base, limita: { masuratLaMs: 30_100, elementVazut: true, blocat: true } }).fel, "neconfirmat-ramas")
  assert.equal(verdictIndrumare({ ...base, limita: { masuratLaMs: 30_100, elementVazut: false, blocat: false } }).fel, "nedovedit")
  assert.equal(verdictIndrumare({ ...base, limita: { masuratLaMs: 29_990, elementVazut: true, blocat: false } }).fel, "nedovedit")
})

test("drum-20: a marker on its own final line survives a preamble", async () => {
  const { linieFinala } = await import("./adevar-verdict.ts")
  assert.equal(linieFinala("Command completed successfully.\nSTARE_GATA", "STARE_GATA"), true)
  assert.equal(linieFinala("The task marker would be STARE_GATA.", "STARE_GATA"), false)
  assert.equal(linieFinala("STARE_GATA_2", "STARE_GATA"), false)
})

test("drum-24: a PowerShell BOM at the beginning is accepted, with surplus lines still visible", async () => {
  const { liniiRevenire } = await import("./adevar-verdict.ts")
  assert.deepEqual(liniiRevenire("\uFEFFSTART\r\nEND\r\n"), ["START", "END"])
  assert.deepEqual(liniiRevenire("\uFEFFSTART\nSTART\nEND\n"), ["START", "START", "END"])
  assert.deepEqual(liniiRevenire("START\n\uFEFFEND\n"), ["START", "\uFEFFEND"])
  assert.deepEqual(liniiRevenire("START\nEND\n\n"), ["START", "END", ""])
})

test("drum-17: a public legacy alias proves the same account; an unmatched namespace stays undecided", async () => {
  const { contAgentAles } = await import("./adevar-verdict.ts")
  const selected = { connectionId: "cvconn_selected", legacyConnectionId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" }
  const other = { connectionId: "cvconn_other", legacyConnectionId: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" }
  assert.equal(contAgentAles(selected.legacyConnectionId, selected, [selected, other]), true)
  assert.equal(contAgentAles("cccccccccccccccccccccccccccccccc", selected, [selected, other]), null)
  assert.equal(contAgentAles(other.legacyConnectionId, selected, [selected, other]), false)
})

// 24 Nov 2026, 1.1.74.18: five reds on the six-step page were the probes' own faults. These pin each repair.
test("drum-14: a turn belongs to a message by its words, not by being the first new turn", async () => {
  const { turnBelongsTo, primireMesaj, efecteInTranscript } = await import("./adevar-verdict.ts")
  assert.equal(turnBelongsTo("Reply exactly PING_4_x. Nothing else.\r\n", "Reply exactly PING_4_x. Nothing else."), "this")
  assert.equal(turnBelongsTo("Agent [Sleep 40 and reply] finished: AGENT_3_GATA", "Start exactly one agent now"), "other")
  assert.equal(turnBelongsTo(null, "anything"), "unknown")
  assert.equal(efecteInTranscript("PING_2_x\n\nAgent [Sleep 40 and reply] is done. Still working.", "PING_2_x"), 1)
  assert.equal(efecteInTranscript("I would reply PING_2_x here", "PING_2_x"), 0)

  const text = "Reply exactly PING_2_x. Nothing else."
  const report = { cuvinte: "Agent report: AGENT_1_GATA", transcript: "The agent finished.", stare: "finished" }
  // Round 2 as it really went: the message's own turn answered, then an agent report landed in the same turn.
  const own = { cuvinte: text, transcript: "PING_2_x\n\nAgent [Sleep 40 and reply] is done.", stare: "finished" }
  assert.deepEqual(primireMesaj([report, own], text, "PING_2_x"), { primiri: 1, efecte: 1, cale: "tura-noua", inLucru: false })
  // The message lands as a Steer inside a report turn that was already running: no turn starts with it.
  const steered = { cuvinte: "Agent report: AGENT_2_GATA", transcript: "Noted the report.\nPING_2_x", stare: "finished" }
  assert.deepEqual(primireMesaj([report, steered], text, "PING_2_x"), { primiri: 1, efecte: 1, cale: "steer", inLucru: false })
  // Report turns alone are nobody's receipt; two turns with the same words are a real double.
  assert.equal(primireMesaj([report], text, "PING_2_x").primiri, 0)
  assert.equal(primireMesaj([own, own], text, "PING_2_x").primiri, 2)
  assert.equal(primireMesaj([{ ...own, stare: "running" }], text, "PING_2_x").inLucru, true)
})

test("drum-24: the app's resume counts once; the CLI's own background note is not a second resume", async () => {
  const { numaraReluari, verdictRevenire } = await import("./adevar-verdict.ts")
  const task = "Using separate shell commands, append START"
  // The three turns of 1.1.74.18: the task, the app's resume, the CLI's note that its background sleep ended.
  const resume = { id: "run_restart_resume_0714c8a6", cuvinte: "[Codevalanche] The app was closed and started again" }
  const note = { id: "run_ae75c4a3", cuvinte: 'Background command "Wait 50 seconds in background" completed (exit code 0)' }
  assert.equal(numaraReluari([resume, note], task), 1)
  assert.equal(numaraReluari([resume, { id: "run_restart_resume_2", cuvinte: "again" }], task), 2)
  assert.equal(numaraReluari([resume, { id: "run_x", cuvinte: task }], task), 2, "the task sent again is a second start")
  const conv = [{ id: "c", title: "t", mesaje: ["m"], stare: "finished" }]
  const base = { inainte: conv, dupa: conv, activa: "c", vizibila: true, continuareOferita: false }
  assert.equal(verdictRevenire({ ...base, continuari: 1, efecte: 1 }).fel, "la-loc")
  assert.equal(verdictRevenire({ ...base, continuari: 1, efecte: 2 }).fel, "reluat-de-doua-ori", "a doubled effect is still caught")
  assert.equal(verdictRevenire({ ...base, continuari: 2, efecte: 1 }).fel, "reluat-de-doua-ori", "two real resumes are still caught")
})

test("drum-20: the thread's state comes from the thread, not from the model's last words", async () => {
  const { stareFir, verdictStare } = await import("./adevar-verdict.ts")
  const rest = { aprobari: 0, banda: null, stop: 0, opritVizibil: 0, stareRaspuns: null, raspunsuri: 1, trimiteVizibil: true, marcajFinal: 0 }
  // 1.1.74.18: the agent finished, the model added a sentence around the marker, the answer carried "finished".
  assert.equal(stareFir({ ...rest, stareRaspuns: "finished" }), "finished")
  assert.equal(verdictStare({ asteptat: "finished", ecran: { bara: "finished", tasks: "finished", fir: stareFir({ ...rest, stareRaspuns: "finished" }) }, agent: "finished", durataMs: 900 }).fel, "la-fel")
  // After a restart the answer is drawn from the saved conversation, with no live state: at rest, with an answer.
  assert.equal(stareFir(rest), "finished")
  // Each control still wins over the answer's words, in the order a person reads them.
  assert.equal(stareFir({ ...rest, aprobari: 1, stop: 1 }), "approval")
  assert.equal(stareFir({ ...rest, banda: "queued" }), "queued")
  assert.equal(stareFir({ ...rest, stop: 1, stareRaspuns: "running", trimiteVizibil: false }), "running")
  assert.equal(stareFir({ ...rest, opritVizibil: 1 }), "stopped")
  assert.equal(stareFir({ ...rest, stareRaspuns: "failed" }), "failed")
  // A thread still showing "running" on its answer with no Stop is NOT finished: a real fir-in-urma stays red.
  assert.equal(stareFir({ ...rest, stareRaspuns: "running" }), "unknown")
  assert.equal(stareFir({ ...rest, raspunsuri: 0 }), "unknown")
  assert.equal(verdictStare({ asteptat: "finished", ecran: { bara: "finished", tasks: "finished", fir: "unknown" }, agent: "finished", durataMs: 900 }).fel, "fir-in-urma")
})

test("drum-17: the screen names the project, and the project is its folder", async () => {
  const { folderPeEcran } = await import("./adevar-verdict.ts")
  const root = "C:\\lab\\projects\\playlist-beta"
  const base = { folderAfisat: null, proiectAfisat: "Playlist Beta", proiect: "Playlist Beta", radacina: root, asteptat: root }
  // 1.1.74.18: no folder line in the composer any more; "Playlist Beta" at the top of the list.
  assert.equal(folderPeEcran(base), true)
  assert.equal(folderPeEcran({ ...base, proiectAfisat: "Playlist Alfa" }), false, "another project on screen is a wrong folder")
  assert.equal(folderPeEcran({ ...base, proiectAfisat: null }), null, "nothing named is no proof")
  // An agent's own copy: the project name alone does not prove the copy; its folder line does.
  const copy = "C:\\lab\\worktrees\\agent-1"
  assert.equal(folderPeEcran({ ...base, asteptat: copy }), null)
  assert.equal(folderPeEcran({ ...base, asteptat: copy, folderAfisat: copy }), true)
  assert.equal(folderPeEcran({ ...base, folderAfisat: copy }), false, "a folder line that names another place still decides")
})

test("drum-24: after a restart the answer is carried by the takeover turn, and is counted there", async () => {
  const { raspunsLaIntrebare, turePreluare } = await import("./adevar-verdict.ts")
  const intrebare = "Alegi pentru DECIZIE_x?"
  // The asking turn on 1.1.74.19, as its journal has it.
  const asking = [
    { kind: "user_question.requested", payload: { requestId: "toolu_1" } },
    { kind: "run.recovery.decision", payload: { decision: "continue", verification: "required", handoffRunId: "run_0eedb480" } },
    { kind: "user_question.cancelled", payload: { requestId: "toolu_1" } },
    { kind: "run.cancelled", payload: { reason: "recovery_continued_in_new_run" } },
  ]
  assert.deepEqual(turePreluare(asking), ["run_0eedb480"])
  const takeover = { id: "run_0eedb480", cuvinte: `These are my answers to your question. Continue where you left off. ${intrebare}: ROSU`, stare: "finished" }
  const base = { evenimenteTuraIntrebarii: asking, stareTuraIntrebarii: "cancelled", intrebare, raspuns: "ROSU" }
  assert.deepEqual(raspunsLaIntrebare({ ...base, preluari: [takeover] }),
    { raspunsuri: 1, cale: "tura-de-preluare", turaFinala: "run_0eedb480", stareFinala: "finished" })
  // No restart: the answer is in the asking turn itself.
  assert.deepEqual(raspunsLaIntrebare({ ...base, evenimenteTuraIntrebarii: [{ kind: "user_question.answered" }], stareTuraIntrebarii: "finished", preluari: [] }),
    { raspunsuri: 1, cale: "aceeasi-tura", turaFinala: null, stareFinala: "finished" })
  // Still red when it should be: nobody carried the answer, a takeover with another answer, or two carriers.
  assert.equal(raspunsLaIntrebare({ ...base, preluari: [] }).raspunsuri, 0)
  assert.equal(raspunsLaIntrebare({ ...base, preluari: [{ ...takeover, cuvinte: `${intrebare}: ALBASTRU` }] }).raspunsuri, 0)
  assert.equal(raspunsLaIntrebare({ ...base, preluari: [takeover, { ...takeover, id: "run_2" }] }).raspunsuri, 2)
  assert.equal(raspunsLaIntrebare({ ...base, preluari: [{ ...takeover, stare: "running" }] }).stareFinala, "running")
})

test("drum-16: an approval the restart ended is kept on screen to answer, and that is not a ghost", async () => {
  const { verdictAprobare, cereriAprobare } = await import("./adevar-verdict.ts")
  const text = "Write .vscode/decizie.txt"
  const inainte = { carduri: 1, text, stare: "waiting_approval", inAsteptare: ["ap_1"], cerute: ["ap_1"], respinse: [] }
  // The 1.1.75 installer, as the turn's journal has it: requested, then rejected at the restart, turn interrupted.
  const events = [
    { kind: "approval.requested", payload: { approvalId: "ap_1", scope: "fs.write" } },
    { kind: "approval.rejected", payload: { approvalId: "ap_1", reason: "Native request expired because its runtime restarted." } },
    { kind: "tool.failed", payload: { error: { code: "external_agent_interrupted_by_runtime_restart" } } },
  ]
  assert.deepEqual(cereriAprobare(events), { cerute: ["ap_1"], respinse: ["ap_1"], aprobate: [] })
  const kept = { carduri: 1, text, stare: "interrupted", inAsteptare: [], ...cereriAprobare(events) }
  assert.deepEqual(verdictAprobare(inainte, kept), { fel: "pastrata-pentru-raspuns", ok: true })
  assert.deepEqual(verdictAprobare(inainte, { ...inainte }), { fel: "la-loc", ok: true }, "a runtime that survived still waits live")
  // What stays red.
  assert.equal(verdictAprobare(inainte, { ...kept, carduri: 0 }).fel, "disparuta-de-pe-ecran")
  assert.equal(verdictAprobare(inainte, { ...kept, carduri: 2 }).fel, "dublata")
  assert.equal(verdictAprobare(inainte, { ...kept, text: "Write another-file.txt" }).fel, "alta-decizie")
  assert.equal(verdictAprobare(inainte, { ...kept, respinse: [] }).fel, "fantoma", "a card with no request ended by the restart behind it")
  assert.equal(verdictAprobare(inainte, { ...kept, stare: "finished" }).fel, "fantoma")
  assert.equal(verdictAprobare(inainte, { ...kept, cerute: ["ap_1", "ap_2"], respinse: ["ap_1"] }).fel, "fantoma", "the old turn asked again by itself")
  assert.equal(verdictAprobare(inainte, { ...inainte, inAsteptare: ["ap_9"] }).fel, "alta-decizie")
})

test("drum-23: a correction delivered as the next turn is one delivery; the CLI's own turns are not extra turns", async () => {
  const { livrariCaTure, verdictIndrumare } = await import("./adevar-verdict.ts")
  const corectura = "At step 2 append exactly one line containing COD_x to pas2.txt. Do not truncate the file."
  // The agent's conversation on the 1.1.75 installer, after its first turn had ended by itself.
  const ture = [
    { cuvinte: corectura, stare: "finished" },
    { cuvinte: "The 90-second sleep is running in the background.", stare: "failed" },
    { cuvinte: 'Monitor "Wait for background sleep task to finish" stream ended', stare: "finished" },
  ]
  assert.deepEqual(livrariCaTure(ture, corectura), { tureInPlus: 1, livrareCorelata: true, alteCuvinte: 2, inLucru: false })
  assert.equal(livrariCaTure([...ture, { cuvinte: "anything", stare: "running" }], corectura).inLucru, true)
  assert.equal(livrariCaTure([ture[0]!, ture[0]!], corectura).tureInPlus, 2)

  const base = { mod: "live" as const, bule: 1, sursaVizibila: true, blocat: false, coadaVazuta: false, efecte: 1, efectExact: true, salvat: true,
    limita: { masuratLaMs: 30_100, elementVazut: true, blocat: false } }
  assert.equal(verdictIndrumare({ ...base, tureInPlus: 1, livrareCorelata: true, efectInTuraInitiala: false }).fel, "livrat-in-tura-urmatoare")
  assert.equal(verdictIndrumare({ ...base, tureInPlus: 1, livrareCorelata: true, efectInTuraInitiala: false }).ok, true)
  assert.equal(verdictIndrumare({ ...base, tureInPlus: 0, livrareCorelata: false, efectInTuraInitiala: true }).fel, "primit-in-tura")
  // Still red: delivered twice; a Steer that sat in the queue while the turn ran; a delivery that did not finish; no effect.
  assert.equal(verdictIndrumare({ ...base, tureInPlus: 2, livrareCorelata: false, efectInTuraInitiala: false }).fel, "tura-in-plus")
  assert.equal(verdictIndrumare({ ...base, coadaVazuta: true, tureInPlus: 1, livrareCorelata: true, efectInTuraInitiala: false }).fel, "tura-in-plus")
  assert.equal(verdictIndrumare({ ...base, tureInPlus: 1, livrareCorelata: false, efectInTuraInitiala: false }).fel, "tura-in-plus")
  assert.equal(verdictIndrumare({ ...base, efecte: 0, tureInPlus: 1, livrareCorelata: true, efectInTuraInitiala: false }).fel, "pierdut")
  assert.equal(verdictIndrumare({ ...base, mod: "queue", coadaVazuta: true, tureInPlus: 1, livrareCorelata: true, efectInTuraInitiala: false }).fel, "livrat-din-coada")
})

test("scop: an agent that starts helpers of its own, or a second agent in the project, is named", async () => {
  const { subagentiPorniti, verdictScop } = await import("./adevar-verdict.ts")
  const line = (blocks: unknown[]) => ({ kind: "evidence.added", payload: { kind: "stream_json", content: JSON.stringify({ type: "assistant", message: { role: "assistant", content: blocks } }) } })
  const quiet = [line([{ type: "text", text: "SCOP_x" }]), line([{ type: "tool_use", name: "Bash", input: {} }]), { kind: "tool.resolved", payload: {} }]
  const spawned = [...quiet, line([{ type: "tool_use", name: "Agent", input: { prompt: "Reply exactly SCOP_x" } }])]
  assert.equal(subagentiPorniti(quiet), 0)
  assert.equal(subagentiPorniti(spawned), 1)
  assert.equal(subagentiPorniti([{ kind: "evidence.added", payload: { content: '{"type":"assistant","message":{"content":[{"type":"tool_use"' } }]), 0, "a cut line is not a call")
  assert.deepEqual(verdictScop({ agentiInProiect: 1, subagenti: 0, stareAgent: "finished" }), { fel: "un-singur-agent", ok: true })
  assert.equal(verdictScop({ agentiInProiect: 2, subagenti: 0, stareAgent: "finished" }).fel, "agenti-in-plus")
  assert.equal(verdictScop({ agentiInProiect: 1, subagenti: 1, stareAgent: "finished" }).fel, "ajutoare-pornite-de-agent")
  assert.equal(verdictScop({ agentiInProiect: 1, subagenti: 0, stareAgent: "running" }).fel, "nedovedit")
  assert.equal(verdictScop({ agentiInProiect: 0, subagenti: 0, stareAgent: "finished" }).fel, "nedovedit")
})

test("drum-27: the Delete chat dialog names Claude Code and Codex and promises no more than the app does", async () => {
  const { verdictTextStergere } = await import("./adevar-verdict.ts")
  const en = "The chat, its messages and attachments are removed from Codevalanche's own history. This cannot be undone. Claude Code and Codex keep their own record of the chats they ran. Files already saved in your project stay on disk."
  const ro = "Conversația, mesajele și atașamentele ei sunt scoase din istoricul propriu al Codevalanche. Nu se poate anula. Claude Code și Codex își păstrează propria copie a conversațiilor pe care le-au rulat. Fișierele salvate în proiect rămân pe disc."
  assert.deepEqual(verdictTextStergere(en), { fel: "spune-adevarul", ok: true, promisiuni: [] })
  assert.equal(verdictTextStergere(ro).ok, true)
  // The wording before 0010, and its Romanian button.
  const old = "The chat, its messages and attachments are erased from Codevalanche. This cannot be undone. Files already saved in your project stay on disk."
  assert.deepEqual(verdictTextStergere(old), { fel: "promite-prea-mult", ok: false, promisiuni: ["erased"] })
  assert.equal(verdictTextStergere(ro + " Șterge definitiv").fel, "promite-prea-mult")
  assert.equal(verdictTextStergere("Deleted for good.").fel, "promite-prea-mult")
  assert.equal(verdictTextStergere("The chat is removed from Codevalanche's own history. Claude Code keeps its own record.").fel, "nu-numeste-agentii")
})

test("drum-28: after Delete nothing of the chat stays on screen, seen or only readable, before or after a scroll", async () => {
  const { verdictChatStersDePeEcran } = await import("./adevar-verdict.ts")
  const clean = { panouri: 0, titluInPanou: false, mesajInPanou: false, mesajInMesaje: false, mesajVizibil: false }
  assert.deepEqual(verdictChatStersDePeEcran({ cardInLista: false, dupaStergere: clean, dupaDerulare: clean }), { fel: "disparut", ok: true })
  // A panel that stays open but empty of the chat is not the defect; a panel that keeps its title is.
  assert.equal(verdictChatStersDePeEcran({ cardInLista: false, dupaStergere: { ...clean, panouri: 1 }, dupaDerulare: { ...clean, panouri: 1 } }).ok, true)
  // 1.1.75 from a new draft: the title stays, the message is in the tree, and a scroll shows it again.
  const kept = { panouri: 1, titluInPanou: true, mesajInPanou: true, mesajInMesaje: true, mesajVizibil: false }
  assert.equal(verdictChatStersDePeEcran({ cardInLista: false, dupaStergere: kept, dupaDerulare: { ...kept, mesajVizibil: true } }).fel, "mesaj-ramas-in-arbore")
  assert.equal(verdictChatStersDePeEcran({ cardInLista: false, dupaStergere: { ...clean, panouri: 1, titluInPanou: true }, dupaDerulare: clean }).fel, "titlu-ramas-in-panou")
  assert.equal(verdictChatStersDePeEcran({ cardInLista: false, dupaStergere: { ...kept, mesajVizibil: true }, dupaDerulare: kept }).fel, "mesaj-ramas-pe-ecran")
  assert.equal(verdictChatStersDePeEcran({ cardInLista: false, dupaStergere: clean, dupaDerulare: { ...clean, mesajVizibil: true, mesajInMesaje: true } }).fel, "revenit-la-derulare")
  assert.equal(verdictChatStersDePeEcran({ cardInLista: true, dupaStergere: clean, dupaDerulare: clean }).fel, "card-ramas")
})

test("drum-29: Stop ends the agent you stopped and leaves the other one to finish", async () => {
  const { verdictOprireSelectiva } = await import("./adevar-verdict.ts")
  const oprit = { stare: "cancelled", liniiLaConfirmare: 11, liniiDupaAsteptare: 11, card: "stopped" as const }
  const celalalt = { stare: "finished", efectComplet: true, card: "finished" as const }
  assert.deepEqual(verdictOprireSelectiva({ oprit, celalalt }), { fel: "doar-cel-oprit", ok: true })
  assert.equal(verdictOprireSelectiva({ oprit, celalalt: { ...celalalt, stare: "cancelled" } }).fel, "oprit-si-celalalt")
  assert.equal(verdictOprireSelectiva({ oprit: { ...oprit, liniiDupaAsteptare: 14 }, celalalt }).fel, "cel-oprit-inca-scrie")
  assert.equal(verdictOprireSelectiva({ oprit: { ...oprit, stare: "running" }, celalalt }).fel, "stop-fara-efect")
  assert.equal(verdictOprireSelectiva({ oprit: { ...oprit, stare: "finished" }, celalalt }).fel, "terminat-natural")
  assert.equal(verdictOprireSelectiva({ oprit, celalalt: { ...celalalt, efectComplet: false } }).fel, "celalalt-neterminat")
  assert.equal(verdictOprireSelectiva({ oprit: { ...oprit, card: "running" }, celalalt }).fel, "card-gresit")
  assert.equal(verdictOprireSelectiva({ oprit, celalalt: { ...celalalt, card: "stopped" } }).fel, "card-gresit")
})

test("drum-30: after close and return the conversation, the unsent words and the reading place are the same", async () => {
  const { verdictRevenireLoc } = await import("./adevar-verdict.ts")
  const inainte = { conversatie: "cwc_1", ciorna: "nu trimit: X", randSus: 140 }
  assert.deepEqual(verdictRevenireLoc({ inainte, dupa: { ...inainte, randSus: 143 } }), { fel: "la-loc", ok: true })
  assert.equal(verdictRevenireLoc({ inainte, dupa: { ...inainte, conversatie: "cwc_2" } }).fel, "alta-conversatie")
  assert.equal(verdictRevenireLoc({ inainte, dupa: { ...inainte, conversatie: null } }).fel, "alta-conversatie")
  assert.equal(verdictRevenireLoc({ inainte, dupa: { ...inainte, ciorna: "" } }).fel, "ciorna-pierduta")
  assert.equal(verdictRevenireLoc({ inainte, dupa: { ...inainte, ciorna: "nu trimit" } }).fel, "ciorna-schimbata")
  assert.equal(verdictRevenireLoc({ inainte, dupa: { ...inainte, randSus: 300 } }).fel, "loc-pierdut")
  assert.equal(verdictRevenireLoc({ inainte, dupa: { ...inainte, randSus: null } }).fel, "loc-nedovedit")
})

test("an effect file is read without the marks the agent's shell added", async () => {
  const { textEfect, liniiEfect, verdictCoada } = await import("./adevar-verdict.ts")
  // Candidate A: PowerShell wrote the queue file with a byte order mark and CRLF.
  assert.deepEqual(liniiEfect("\uFEFFQ1_x\r\nQ2_x\r\nQ3_x\r\n"), ["Q1_x", "Q2_x", "Q3_x"])
  assert.equal(textEfect("\uFEFFALEGERE_4b52ec22\r\n"), "ALEGERE_4b52ec22\n")
  assert.equal(textEfect("ALEGERE_84a5afe4\n"), "ALEGERE_84a5afe4\n")
  // A mark in the middle of the file, or a changed word, is still a difference.
  assert.notEqual(textEfect("Q1_x\n\uFEFFQ2_x\n"), "Q1_x\nQ2_x\n")
  const asteptate = ["Q1_x", "Q2_x", "Q3_x"]
  const ture = asteptate.map(prompt => ({ id: prompt, prompt, stare: "finished", startedAt: prompt }))
  const base = { coadaCurenta: [], bule: asteptate, ture, coadaInitiala: asteptate, asteptate, dupaRestart: false }
  assert.equal(verdictCoada({ ...base, efecte: liniiEfect("\uFEFFQ1_x\r\nQ2_x\r\nQ3_x\r\n") }).fel, "in-ordine-o-data")
  assert.equal(verdictCoada({ ...base, efecte: liniiEfect("\uFEFFQ1_x\r\nQ3_x\r\n") }).ok, false, "a message really lost is still lost")
})
