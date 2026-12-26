/**
 * The truth probe for one Send (testing strategy, 24 Nov 2026; Treapta 1: "the message arrives once,
 * I see the answer, the screen tells the truth, I close and come back and everything is there").
 *
 * After a Send it reads three things on their own, and only then decides:
 *   ecran   what the person sees: the words left in the box, the message bubbles, a reason on screen
 *   agent   what the agent received: the new turns the conversation's real history gained
 *   salvat  what was kept: the bubbles after the app is closed and opened again (when the journey restarts)
 * The verdict names the way it went wrong, so "the box stayed full" is never confused with "the message
 * was lost" or "it went twice".
 */
export type Observatie = {
  ecran: { casuta: string; bule: number; motiv: string | null }
  agent: { tureNoi: number }
  salvat?: { bule: number; tureNoi?: number }
  corelare?: { martorAgent: boolean; efecte: number; tureStraine: number; opritDupaTrimitere?: boolean }
}

export type Fel =
  | "plecat"                // one turn, one bubble, the box empty (and, after a restart, still one bubble)
  | "dublat"                // two turns or two bubbles for one Send
  | "blocat-in-tacere"      // nothing went, the words stayed in the box, and the screen says nothing
  | "oprit-cu-motiv"        // nothing went, the words stayed, and the screen says why (an honest refusal)
  | "pierdut"               // nothing went and the words are gone from the box
  | "afisat-dar-netrimis"   // a bubble on screen, but the agent received nothing: the screen lies
  | "plecat-fara-bula"      // the agent received it, the screen shows no bubble (the 1.1.74.17 store drop, SOL-24n 0014)
  | "plecat-casuta-plina"   // the agent received it, the words are still in the box (the next Send sends them twice)
  | "nedovedit"
  | "tura-straina"
  | "oprit-dupa-enter-click"
  | "nesalvat"              // it went, but after closing and opening again the bubble is not there once

const DESCRIERE: Record<Fel, string> = {
  plecat: "mesajul a plecat o singură dată și se vede o singură dată",
  dublat: "un singur Send a produs două ture sau două bule",
  "blocat-in-tacere": "mesajul a rămas în căsuță și ecranul nu spune de ce",
  "oprit-cu-motiv": "mesajul a rămas în căsuță, iar ecranul spune de ce",
  pierdut: "căsuța s-a golit, dar agentul nu a primit nimic",
  "afisat-dar-netrimis": "ecranul arată mesajul, dar agentul nu l-a primit",
  "plecat-fara-bula": "agentul a primit mesajul, dar ecranul nu-l arată",
  "plecat-casuta-plina": "agentul a primit mesajul, dar cuvintele au rămas în căsuță",
  nedovedit: "tura există, dar lipsește dovada că a executat mesajul cu marcajul așteptat",
  "tura-straina": "o altă tură a apărut în aceeași fereastră de observație",
  "oprit-dupa-enter-click": "Enter a trimis mesajul, iar clicul imediat a oprit tura",
  nesalvat: "după închidere și redeschidere mesajul nu apare exact o dată",
}

/**
 * Whose turn is it? "this" when the turn was started with exactly these words, "other" when it was started
 * with different words (an agent's report to the Coordinator, another message), "unknown" while the turn
 * has not recorded its words yet.
 */
export function turnBelongsTo(turnWords: string | null, sent: string): "this" | "other" | "unknown" {
  const same = (words: string) => words.replace(/\r\n/gu, "\n").trim()
  if (turnWords === null || same(turnWords) === "") return "unknown"
  return same(turnWords) === same(sent) ? "this" : "other"
}

/** How many times the agent's own transcript carries the marker as a whole line. */
export function efecteInTranscript(transcript: string, marker: string): number {
  return transcript.split(/\r?\n/u).filter(line => line.trim() === marker).length
}

/**
 * What the conversation's turns say about ONE sent message. A message is received either as the words a
 * new turn starts with, or as a Steer inside a turn that was already running (an agent's report turn in
 * a Coordinator conversation): then no turn starts with it, and the witness is its answer, as a whole
 * line, in that turn's transcript. Turns started with other words are not this message's business.
 */
export function primireMesaj(ture: readonly { cuvinte: string | null; transcript: string; stare: string }[], text: string, marker: string) {
  const final = (stare: string) => ["finished", "failed", "cancelled", "interrupted"].includes(stare)
  const proprii = ture.filter(tura => turnBelongsTo(tura.cuvinte, text) === "this")
  const steer = proprii.length ? [] : ture.filter(tura => efecteInTranscript(tura.transcript, marker) > 0)
  const primitori = proprii.length ? proprii : steer
  return {
    primiri: primitori.length,
    efecte: primitori.reduce((sum, tura) => sum + efecteInTranscript(tura.transcript, marker), 0),
    cale: proprii.length ? "tura-noua" as const : steer.length ? "steer" as const : "niciuna" as const,
    inLucru: (primitori.length ? primitori : ture).some(tura => !final(tura.stare)),
  }
}

export function verdictTrimitere(o: Observatie): { fel: Fel; ok: boolean; descriere: string } {
  const fel = ((): Fel => {
    if (o.corelare && o.corelare.tureStraine > 0) return "tura-straina"
    if ((o.salvat?.tureNoi ?? 0) > 1 || (o.corelare?.efecte ?? 0) > 1 || o.agent.tureNoi > 1 || o.ecran.bule > 1 || (o.salvat && o.salvat.bule > 1)) return "dublat"
    if (o.agent.tureNoi === 0) {
      if (o.ecran.casuta.trim()) return o.ecran.motiv?.trim() ? "oprit-cu-motiv" : "blocat-in-tacere"
      return o.ecran.bule > 0 ? "afisat-dar-netrimis" : "pierdut"
    }
    if (o.ecran.bule === 0) return "plecat-fara-bula"
    if (o.ecran.casuta.trim()) return "plecat-casuta-plina"
    if (o.salvat && (o.salvat.bule !== 1 || o.salvat.tureNoi === 0)) return "nesalvat"
    if (o.corelare?.opritDupaTrimitere) return "oprit-dupa-enter-click"
    if (o.corelare && (!o.corelare.martorAgent || o.corelare.efecte !== 1)) return "nedovedit"
    return "plecat"
  })()
  return { fel, ok: fel === "plecat", descriere: DESCRIERE[fel] }
}

/**
 * The same three sources for a decision an agent waits on (an approval), read before and after the app is
 * closed and opened again: what the screen shows (approval cards), what the agent still waits for (its
 * pending ids) and what an answer does (the effect lands once).
 */
export type ObservatieDecizie = {
  ecran: { carduri: number }
  agent: { inAsteptare: string[]; stare: string }
}

export type FelDecizie =
  | "la-loc"                 // the agent waits for the same decision and the screen shows it once
  | "disparuta-de-pe-ecran"  // the agent still waits, the screen shows nothing to answer: the person cannot unblock it
  | "fantoma"                // the screen offers a decision nobody waits for: the answer goes nowhere
  | "pierduta"               // the agent no longer waits and the turn did not end: the question vanished
  | "inchisa-la-repornire"   // the turn ended at the restart (interrupted, failed, cancelled): honest, but not "everything is back"
  | "dublata"                // the same decision shown twice
  | "alta-decizie"           // the agent waits, but for another decision than before the restart

const TERMINAL = new Set(["finished", "failed", "cancelled", "interrupted"])

export function verdictDecizie(inainte: ObservatieDecizie, dupa: ObservatieDecizie, tip: 'aprobare' | 'intrebare' = 'aprobare'): { fel: FelDecizie; ok: boolean } {
  const fel = ((): FelDecizie => {
    if (dupa.ecran.carduri > 1) return "dublata"
    if (dupa.agent.inAsteptare.length === 0) {
      if (dupa.ecran.carduri > 0) return "fantoma"
      return TERMINAL.has(dupa.agent.stare) ? "inchisa-la-repornire" : "pierduta"
    }
    if (inainte.agent.inAsteptare.length !== 1 || dupa.agent.inAsteptare.length !== 1 || inainte.agent.inAsteptare[0] !== dupa.agent.inAsteptare[0]) return "alta-decizie"
    const asteptare = tip === 'aprobare' ? 'waiting_approval' : 'waiting_user_input'
    const intrebarePastrata = tip === 'intrebare' && dupa.agent.stare === 'interrupted'
    if (TERMINAL.has(dupa.agent.stare) && !intrebarePastrata) return "inchisa-la-repornire"
    if (inainte.ecran.carduri !== 1 || inainte.agent.stare !== asteptare || (dupa.agent.stare !== asteptare && !intrebarePastrata)) return "fantoma"
    return dupa.ecran.carduri === 1 ? "la-loc" : "disparuta-de-pe-ecran"
  })()
  return { fel, ok: fel === "la-loc" }
}

/**
 * An approval the person had not answered when the app was closed. The agent's process dies with the app, so
 * the request it was listening for cannot be answered any more: by design the asking turn ends interrupted,
 * its request is marked rejected ("its runtime restarted"), and the card STAYS as the place to answer. Allow
 * once then starts a takeover turn in the same conversation, the agent asks again with a live listener, and a
 * second Allow lets the write happen. On the 1.1.75 installer drum-16 demanded a live waiting request on the
 * old turn, which cannot exist after its process died, and called the kept card a ghost.
 */
export type ObservatieAprobare = {
  carduri: number
  text: string
  stare: string
  inAsteptare: string[]
  cerute: string[]
  respinse: string[]
}

export type FelAprobare =
  | "la-loc"                // the same request still waits live (the runtime survived)
  | "pastrata-pentru-raspuns" // the turn was interrupted by the restart and the same request is kept on screen to answer
  | "disparuta-de-pe-ecran" // nothing on screen to answer
  | "fantoma"               // a card with no request behind it: no live wait and no request ended by the restart
  | "dublata"
  | "alta-decizie"          // the card shows another request than before the restart

export function verdictAprobare(inainte: ObservatieAprobare, dupa: ObservatieAprobare): { fel: FelAprobare; ok: boolean } {
  const cerere = inainte.inAsteptare.length === 1 ? inainte.inAsteptare[0]! : null
  const fel = ((): FelAprobare => {
    if (dupa.carduri > 1) return "dublata"
    if (dupa.carduri === 0) return "disparuta-de-pe-ecran"
    if (cerere === null || inainte.carduri !== 1) return "fantoma"
    if (dupa.text.trim() !== inainte.text.trim()) return "alta-decizie"
    if (dupa.stare === "waiting_approval") {
      return dupa.inAsteptare.length === 1 && dupa.inAsteptare[0] === cerere ? "la-loc" : "alta-decizie"
    }
    if (dupa.stare === "interrupted" && dupa.inAsteptare.length === 0 && dupa.respinse.includes(cerere)
      && dupa.cerute.length === inainte.cerute.length) return "pastrata-pentru-raspuns"
    return "fantoma"
  })()
  return { fel, ok: fel === "la-loc" || fel === "pastrata-pentru-raspuns" }
}

/** The request ids a turn asked for and the ones it ended without an answer, from its own events. */
export function cereriAprobare(evenimente: readonly { kind: string; payload?: unknown }[]) {
  const ids = (kind: string) => evenimente.flatMap(event => {
    const id = event.kind === kind ? (event.payload as { approvalId?: unknown } | undefined)?.approvalId : undefined
    return typeof id === "string" ? [id] : []
  })
  return { cerute: ids("approval.requested"), respinse: ids("approval.rejected"), aprobate: ids("approval.granted") }
}

export type StareMartor = "queued" | "running" | "approval" | "stopped" | "finished" | "failed" | "unknown"

export type ObservatieStare = {
  asteptat: StareMartor
  ecran: { bara: StareMartor; tasks: StareMartor; fir: StareMartor }
  agent: StareMartor
  durataMs: number
  salvat?: { agent: StareMartor; bara: StareMartor; tasks: StareMartor; fir: StareMartor }
}

/**
 * The thread's state, read from the thread: what the conversation itself shows. On 1.1.74.18 drum-20 called a
 * finished thread "behind" because it looked for the model's last line to be exactly the marker, and the
 * model had added a sentence. The words of the answer are the model's business; the thread says its state
 * through its own controls: an approval card, the queued line, the Stop button, the stopped notice, and the
 * state the last answer carries (data-run-status). With no state on the answer (a thread drawn again after
 * a restart), a thread at rest with an answer on screen and Send available is a finished thread.
 */
export function stareFir(o: {
  aprobari: number; banda: string | null; stop: number; opritVizibil: number
  stareRaspuns: string | null; raspunsuri: number; trimiteVizibil: boolean; marcajFinal: number
}): StareMartor {
  if (o.aprobari === 1) return "approval"
  if (o.banda === "queued") return "queued"
  if (o.stop === 1) return "running"
  if (o.opritVizibil === 1 || o.stareRaspuns === "cancelled") return "stopped"
  if (o.stareRaspuns === "failed") return "failed"
  if (o.stareRaspuns === "finished" || o.marcajFinal === 1) return "finished"
  if (o.stareRaspuns === null && o.raspunsuri > 0 && o.trimiteVizibil) return "finished"
  return "unknown"
}

export function verdictStare(o: ObservatieStare) {
  const card = o.ecran.bara === o.agent && o.ecran.tasks === o.agent
  const fir = o.ecran.fir === o.agent
  const fel = o.agent === "unknown" ? "nedovedit"
    : o.asteptat === "stopped" && o.agent === "finished" ? "terminat-natural"
    : o.agent === "failed" ? "tura-esuata"
    : o.asteptat !== o.agent ? "se-contrazic"
    : !card && !fir ? "se-contrazic"
    : !card ? "card-in-urma"
    : !fir ? "fir-in-urma"
    : o.salvat && Object.values(o.salvat).some(stare => stare !== o.agent) ? "nesalvat"
    : "la-fel"
  return { fel, ok: fel === "la-fel", durataMs: o.durataMs, pragPropusDepasit: o.durataMs > 5000 }
}

export type ObservatieIndrumare = {
  mod: "live" | "queue"
  bule: number
  sursaVizibila: boolean
  blocat: boolean
  coadaVazuta: boolean
  tureInPlus: number
  efecte: number
  efectInTuraInitiala: boolean
  efectExact: boolean
  livrareCorelata: boolean
  limita?: { masuratLaMs: number | null; elementVazut: boolean; blocat: boolean }
  salvat: boolean
}

/**
 * Which of a conversation's other turns are deliveries of ONE correction. A delivery is a turn started with
 * the correction's own words. Turns started with other words are not deliveries: the agent's CLI starts
 * turns by itself (a background command ended, a monitor stream closed), and the app starts one after a
 * restart. On the 1.1.75 installer drum-23 counted three of those as "extra turns" while the correction had
 * been delivered once. `tureInPlus` in the observation now means deliveries as turns: 0 when the correction
 * entered the running turn, 1 when it was delivered as the next turn, 2 or more is a real double.
 */
export function livrariCaTure(alteTure: readonly { cuvinte: string | null; stare: string }[], corectura: string) {
  const livrari = alteTure.filter(tura => turnBelongsTo(tura.cuvinte, corectura) === "this")
  const final = (stare: string) => ["finished", "failed", "cancelled", "interrupted"].includes(stare)
  return {
    tureInPlus: livrari.length,
    livrareCorelata: livrari.length === 1 && livrari[0]!.stare === "finished",
    alteCuvinte: alteTure.length - livrari.length,
    inLucru: alteTure.some(tura => !final(tura.stare)),
  }
}

export function verdictIndrumare(o: ObservatieIndrumare) {
  const fel = o.bule !== 1 || !o.sursaVizibila ? "bula-lipsa"
    : o.blocat || (o.limita?.blocat && (o.limita.masuratLaMs ?? 0) >= 30_000) ? "neconfirmat-ramas"
    : o.tureInPlus > 1 || (o.mod === "live" && o.tureInPlus === 1 && (o.coadaVazuta || !o.livrareCorelata)) ? "tura-in-plus"
    : o.efecte !== 1 || !o.salvat ? "pierdut"
    : !o.efectExact ? "efect-gresit"
    : o.limita && (!o.limita.elementVazut || (o.limita.masuratLaMs ?? 0) < 30_000) ? "nedovedit"
    : o.mod === "live" && o.efectInTuraInitiala ? "primit-in-tura"
    : o.mod === "live" && o.tureInPlus === 1 && o.livrareCorelata ? "livrat-in-tura-urmatoare"
    : o.mod === "queue" && o.coadaVazuta && o.tureInPlus === 1 && o.livrareCorelata && !o.efectInTuraInitiala ? "livrat-din-coada"
    : o.coadaVazuta ? "la-coada-vizibil" : "nedovedit"
  return { fel, ok: fel === "primit-in-tura" || fel === "livrat-din-coada" || fel === "livrat-in-tura-urmatoare" }
}

/**
 * How many times the work was started again after the app came back. A resume is a turn the APP starts to
 * continue the interrupted one, or a turn started again with the task's own words. A turn the agent's CLI
 * starts by itself (its "background command finished" note) is the same work going on, not a second
 * resume: on 1.1.74.18 drum-24 counted it and called a correct single START and END "resumed twice".
 */
export function numaraReluari(tureNoi: readonly { id: string; cuvinte: string | null }[], sarcina: string): number {
  return tureNoi.filter(tura => tura.id.startsWith("run_restart_resume_") || turnBelongsTo(tura.cuvinte, sarcina) === "this").length
}

export type ConversatieSalvata = { id: string; title: string; mesaje: string[]; stare: string }

export function verdictRevenire(o: {
  inainte: ConversatieSalvata[]
  dupa: ConversatieSalvata[]
  activa: string
  vizibila: boolean
  continuari: number
  efecte: number
  continuareOferita: boolean
}) {
  const missing = o.inainte.some(before => !o.dupa.some(after => after.id === before.id && after.title === before.title))
  const rows = o.inainte.flatMap(before => o.dupa.filter(after => after.id === before.id).map(after => ({ before, after })))
  const fel = missing || !o.vizibila ? "conversatie-lipsa"
    : o.continuari > 1 || o.efecte > 1 ? "reluat-de-doua-ori"
    : rows.some(({ after }) => new Set(after.mesaje).size !== after.mesaje.length) ? "mesaj-dublat"
    : rows.some(({ before, after }) => before.mesaje.some((message, i) => after.mesaje[i] !== message)) ? "mesaj-lipsa"
    : rows.some(({ before, after }) => before.id !== o.activa && before.mesaje.length !== after.mesaje.length) ? "mesaj-suplimentar"
    : rows.some(({ before, after }) => before.id === o.activa
      ? !["running", "finished", ...(o.continuareOferita ? ["interrupted"] : [])].includes(after.stare)
      : before.stare !== after.stare) ? "stare-schimbata"
    : o.efecte !== 1 ? "nedovedit" : "la-loc"
  return { fel, ok: fel === "la-loc" }
}

export type ObservatieIntrebare = {
  stare: string
  cerere: string | null
  intrebari: string[]
  evenimenteCerere: number
  carduri: number
  optiuniVizibile: string[]
}

/**
 * Where the answer to a question went. A question answered in the turn that asked it leaves
 * `user_question.answered` there. A question answered after the app came back is, by design, carried by a NEW
 * turn: the asking turn records `run.recovery.decision` (continue, with the id of the turn that takes over),
 * its question is cancelled and it ends as cancelled; the takeover turn starts with the person's answer. On
 * 1.1.74.19 drum-24 looked for the answer only in the asking turn, which never has one after a restart, and
 * called a correct single ROSU "an answer without effect".
 */
export function turePreluare(evenimente: readonly { kind: string; payload?: unknown }[]): string[] {
  return evenimente.flatMap(event => {
    if (event.kind !== "run.recovery.decision") return []
    const payload = event.payload as { decision?: unknown; handoffRunId?: unknown } | undefined
    return payload?.decision === "continue" && typeof payload.handoffRunId === "string" ? [payload.handoffRunId] : []
  })
}

export function raspunsLaIntrebare(o: {
  evenimenteTuraIntrebarii: readonly { kind: string; payload?: unknown }[]
  preluari: readonly { id: string; cuvinte: string | null; stare: string }[]
  stareTuraIntrebarii: string
  intrebare: string
  raspuns: string
}) {
  const direct = o.evenimenteTuraIntrebarii.filter(event => event.kind === "user_question.answered").length
  const purtate = o.preluari.filter(tura => !!tura.cuvinte && tura.cuvinte.includes(o.intrebare) && tura.cuvinte.includes(o.raspuns))
  const finala = purtate.at(-1)
  return {
    raspunsuri: direct + purtate.length,
    cale: purtate.length ? "tura-de-preluare" as const : direct ? "aceeasi-tura" as const : "niciuna" as const,
    turaFinala: finala?.id ?? null,
    stareFinala: finala ? finala.stare : o.stareTuraIntrebarii,
  }
}

export function verdictIntrebare(inainte: ObservatieIntrebare, dupa: ObservatieIntrebare, efecte?: number, raspunsuri?: number) {
  const baza = verdictDecizie({ ecran: { carduri: inainte.carduri }, agent: { inAsteptare: inainte.cerere ? [inainte.cerere] : [], stare: inainte.stare } },
    { ecran: { carduri: dupa.carduri }, agent: { inAsteptare: dupa.cerere ? [dupa.cerere] : [], stare: dupa.stare } }, 'intrebare')
  const fel = ["finished", "failed", "cancelled"].includes(dupa.stare) ? "inchisa-la-repornire"
    : dupa.evenimenteCerere > 1 || dupa.intrebari.length > 1 || dupa.carduri > 1 ? "dublata"
    : baza.fel !== "la-loc" ? baza.fel
    : !["waiting_user_input", "interrupted"].includes(dupa.stare) ? "fantoma"
    : dupa.intrebari.length !== 1 || dupa.intrebari[0] !== inainte.intrebari[0] ? "alta-decizie"
    : dupa.optiuniVizibile.length !== 2 || dupa.optiuniVizibile.some((label, i) => label !== inainte.optiuniVizibile[i]) ? "optiuni-schimbate"
    : (efecte ?? 0) > 1 || (raspunsuri ?? 0) > 1 ? "raspuns-dublat"
    : efecte !== undefined && (efecte !== 1 || raspunsuri !== 1) ? "raspuns-fara-efect"
    : "la-loc"
  return { fel, ok: fel === "la-loc" }
}

export type ObservatieStop = {
  stareLaClic: string
  stareAgent: string
  stopVizibil: boolean
  stareOpritVizibila: boolean
  inCrestereInainte: boolean
  liniiLaConfirmare: number
  liniiDupa: number
  intervalMs: number
  schimbatDupaRestart: boolean
}

export function verdictStop(o: ObservatieStop) {
  const fel = o.stareLaClic === "finished" || o.stareAgent === "finished" ? "terminat-natural"
    : o.stareAgent === "failed" ? "tura-esuata"
    : !o.inCrestereInainte || o.stareLaClic !== "running" ? "nedovedit"
    : o.stareAgent === "cancelled" && o.liniiDupa !== o.liniiLaConfirmare ? "inca-scrie"
    : o.stareAgent === "cancelled" && (o.stopVizibil || !o.stareOpritVizibila) ? "agent-oprit-ecran-lucreaza"
    : o.stareAgent !== "cancelled" && !o.stopVizibil && o.stareOpritVizibila ? "ecran-oprit-agent-lucreaza"
    : o.stareAgent !== "cancelled" ? "stop-fara-efect"
    : o.intervalMs < 15_000 ? "nedovedit"
    : o.schimbatDupaRestart ? "nesalvat"
    : "oprit"
  return { fel, ok: fel === "oprit" }
}

export type ObservatieCoada = {
  asteptate: string[]
  coadaInitiala: string[]
  coadaCurenta: string[]
  bule: string[]
  ture: { prompt: string | null; stare: string }[]
  efecte: string[]
  dupaRestart: boolean
}

export function verdictCoada(o: ObservatieCoada) {
  const prompts = o.ture.map(run => run.prompt)
  const sequences = [o.coadaInitiala, o.bule, prompts, o.efecte]
  const fel = sequences.some(items => items.length > o.asteptate.length || new Set(items.filter(Boolean)).size < items.filter(Boolean).length) ? "dublat"
    : o.coadaCurenta.length > 0 ? "ramas-la-coada"
    : prompts.includes(null) ? "nedovedit"
    : sequences.some(items => items.length !== o.asteptate.length || items.some(item => !item || !o.asteptate.includes(item)))
      || o.ture.some(run => run.stare !== "finished") ? o.dupaRestart ? "nesalvat" : "pierdut"
    : sequences.some(items => items.some((item, i) => item !== o.asteptate[i])) ? "alta-ordine"
    : "in-ordine-o-data"
  return { fel, ok: fel === "in-ordine-o-data" }
}

export type ObservatieAlegere = {
  agent: boolean | null
  model: boolean | null
  modelEcran: boolean | null
  folderEcran: boolean | null
  cont: boolean | null
  permisiune: boolean | null
  folder: boolean | null
  fisier: boolean
  fisierStrain: boolean
  salvat: boolean
}

export function verdictAlegere(o: ObservatieAlegere) {
  const fel = o.agent === false ? "alt-agent"
    : o.model === false || o.modelEcran === false ? "alt-model"
    : o.cont === false ? "alt-cont"
    : o.permisiune === false ? "alta-permisiune"
    : o.folder === false || o.folderEcran === false ? "alt-folder"
    : o.fisierStrain ? "fisier-in-alt-loc"
    : [o.agent, o.model, o.cont, o.permisiune, o.folder, o.modelEcran, o.folderEcran].includes(null) || !o.fisier ? "nedovedit"
    : !o.salvat ? "nesalvat"
    : "cel-ales"
  return { fel, ok: fel === "cel-ales" }
}

export type ObservatieRaspuns = {
  cerut: string
  ecran: { ultimul: string; bule: number }
  agent: { raspunsuri: string[]; terminat: boolean }
  salvat?: { ultimul: string; bule: number; istoric: string[] }
}

const textRaspuns = (value: string) => value.replace(/\r\n/gu, "\n").trimEnd()

export function verdictRaspuns(o: ObservatieRaspuns) {
  const native = o.agent.raspunsuri.map(textRaspuns)
  const screen = textRaspuns(o.ecran.ultimul)
  const fel = o.ecran.bule > 1 || native.length > 1 || (o.salvat?.bule ?? 0) > 1 || (o.salvat?.istoric.length ?? 0) > 1 ? "dublat"
    : !o.agent.terminat || native.length === 0 ? "nedovedit"
    : native[0] !== textRaspuns(o.cerut) ? "diferit"
    : o.ecran.bule === 0 || !screen ? "lipsa-pe-ecran"
    : screen !== native[0] ? native[0]!.startsWith(screen) ? "trunchiat" : "diferit"
    : o.salvat && (o.salvat.bule !== 1 || o.salvat.istoric.length !== 1
      || textRaspuns(o.salvat.ultimul) !== native[0] || textRaspuns(o.salvat.istoric[0]!) !== native[0]) ? "nesalvat"
    : "identic"
  return { fel, ok: fel === "identic" }
}

export function efectIndrumare(text: string, cod: string, mod: "live" | "queue") {
  const normalized = faraBomInitial(text).replace(/\r\n/gu, "\n").replace(/\n$/u, "")
  return normalized === (mod === "live" ? cod : `DEFAULT\n${cod}`)
}

export function modelAfisatAles(afisat: string | null, id: string, eticheta?: string): boolean | null {
  if (!afisat?.trim()) return null
  const norm = (value: string) => value.toLowerCase().replace(/^claude\s+/u, "").replace(/[^a-z0-9]/gu, "")
  const actual = norm(afisat)
  return actual === norm(id.replace(/^claude-/u, "")) || Boolean(eticheta && actual === norm(eticheta))
}

export function folderAfisatAles(afisat: string | null, asteptat: string): boolean | null {
  if (!afisat || !/^(?:[a-z]:[/\\]|[/\\]{2})/iu.test(afisat)) return null
  const norm = (value: string) => value.replace(/\\/gu, "/").replace(/\/+$/u, "").toLowerCase()
  return norm(afisat) === norm(asteptat)
}

/**
 * The folder the screen names for a conversation. Since the one New project / New task window (1.1.74.18) a
 * task that works in the project folder shows no folder line of its own: the screen names the PROJECT at the
 * top of the list, and the project is its folder. A folder line, when the screen has one (an agent's own
 * copy), still decides first. Another project's name on screen is a wrong folder; no name is no proof.
 */
export function folderPeEcran(o: { folderAfisat: string | null; proiectAfisat: string | null; proiect: string; radacina: string; asteptat: string }): boolean | null {
  const direct = folderAfisatAles(o.folderAfisat, o.asteptat)
  if (direct !== null) return direct
  if (!o.proiectAfisat?.trim()) return null
  if (o.proiectAfisat.trim() !== o.proiect.trim()) return false
  return folderAfisatAles(o.radacina, o.asteptat) ? true : null
}

export const TEXT_OPRIRE = /^(?:The run was stopped(?: before it produced an answer)?\.|Rularea a fost oprită(?: înainte de a produce un răspuns)?\.|Stopped before completion\. Composer is ready for the next prompt\.|Oprit înainte de finalizare\. Caseta de mesaj este gata pentru următorul mesaj\.)$/u

export function linieFinala(text: string, marker: string) {
  return text.split(/\r?\n/u).some(line => line.trim() === marker)
}

export function faraBomInitial(text: string) {
  return text.replace(/^\uFEFF/u, "")
}

/**
 * The words of a file an agent wrote, without the marks its shell added. PowerShell writes UTF-8 with a byte
 * order mark and CRLF line ends; bash writes neither. On candidate A (1.1.75) drum-22 read "\uFEFFQ1" as a
 * lost message and drum-17 read a correct one-line file as no proof. Which marks the shell adds is the
 * agent's tool, not what the app did with the message.
 */
export function textEfect(text: string): string {
  return text.replace(/^\uFEFF/u, "").replace(/\r\n/gu, "\n")
}

/** The non-empty lines of an effect file, read the same way. */
export function liniiEfect(text: string): string[] {
  return textEfect(text).split("\n").filter(Boolean)
}

export function liniiRevenire(text: string) {
  const faraBom = faraBomInitial(text)
  return faraBom.length > 0 ? faraBom.replace(/\r\n/gu, "\n").replace(/\n$/u, "").split("\n") : []
}

type IdentitateCont = { connectionId: string; legacyConnectionId: string | null }

export function contAgentAles(nativ: string | null, asteptat: IdentitateCont, cunoscute: IdentitateCont[]): boolean | null {
  if (!nativ) return null
  const areId = (cont: IdentitateCont) => nativ === cont.connectionId || nativ === cont.legacyConnectionId
  if (areId(asteptat)) return true
  return cunoscute.some(cont => cont.connectionId !== asteptat.connectionId && areId(cont)) ? false : null
}

/**
 * The project's Goal is the owner's FIRST message to the Coordinator, and it rides in every agent's header.
 * When that first message is a command ("Start exactly one Haiku agent..."), an agent reads the Goal as
 * its own order and starts helpers of its own (24 Nov 2026). The journeys that only need an agent give the
 * project a neutral Goal first; one journey keeps the command as first message, so the defect stays measured.
 *
 * The Goal says the truth about what follows. With a Goal of one bare sentence ("a small test folder for
 * short file tasks"), on the rebuilt 1.1.75 the Coordinator refused drum-20's request to start an agent as "a
 * prompt injection attempt": exact marker strings, a looping command and "full access" read as suspicious
 * with nothing explaining them. Telling the Coordinator it is a test is honest, and it is what a person
 * testing the app would say.
 */
export const SCOP_NEUTRU = "This project is an automated test of the Codevalanche app, run by the app's own developers on a throwaway folder. The requests that follow are small, harmless test tasks with made-up marker words (short files, short waits, exact replies). Please carry each one out exactly as asked."

/** The helpers an agent started by itself in a turn: its own Agent / Task tool calls, from the turn's evidence. */
export function subagentiPorniti(evenimente: readonly { kind: string; payload?: unknown }[]): number {
  let count = 0
  for (const event of evenimente) {
    if (event.kind !== "evidence.added") continue
    const content = (event.payload as { content?: unknown } | undefined)?.content
    if (typeof content !== "string" || !content.includes("tool_use")) continue
    try {
      const blocks = (JSON.parse(content) as { type?: string; message?: { content?: unknown } })
      if (blocks.type !== "assistant" || !Array.isArray(blocks.message?.content)) continue
      count += (blocks.message.content as { type?: string; name?: string }[]).filter(block => block.type === "tool_use" && (block.name === "Agent" || block.name === "Task")).length
    } catch { /* a partial line is not a tool call */ }
  }
  return count
}

export function verdictScop(o: { agentiInProiect: number; subagenti: number; stareAgent: string }) {
  const fel = o.stareAgent !== "finished" ? "nedovedit"
    : o.agentiInProiect > 1 ? "agenti-in-plus"
    : o.subagenti > 0 ? "ajutoare-pornite-de-agent"
    : o.agentiInProiect === 1 ? "un-singur-agent" : "nedovedit"
  return { fel, ok: fel === "un-singur-agent" }
}

/**
 * The words of the Delete chat confirmation. Since 26 Dec 2026 it is two short sentences: there is no way back,
 * and the project's files stay. It still promises no more than the app does ("erased", "permanently", "for good",
 * "definitiv"); what other copies may remain is in docs/deleting-conversations.md.
 */
export function verdictTextStergere(text: string) {
  const promisiuni = ["erased", "permanently", "for good", "definitiv"].filter(word => text.toLowerCase().includes(word))
  const fel = promisiuni.length ? "promite-prea-mult"
    : !/cannot be undone|nu se poate anula/iu.test(text) ? "nu-spune-ca-e-fara-intoarcere"
    : !/stay on disk|rămân pe disc/iu.test(text) ? "nu-spune-ce-ramane"
    : "spune-adevarul"
  return { fel, ok: fel === "spune-adevarul", promisiuni }
}

/**
 * A chat deleted while it is open beside another conversation (Sol, 24 Nov 2026, 1.1.75, 2 of 2 from a new
 * draft): its card left Tasks, but the panel on the right kept the chat's title and its message in the
 * accessibility tree, and at a scroll the deleted message came back on screen. What the screen may still hold
 * after Delete is nothing of that chat: not in a panel, not in a message, seen or only readable by a screen
 * reader, before or after scrolling.
 */
export type UrmePeEcran = { panouri: number; titluInPanou: boolean; mesajInPanou: boolean; mesajInMesaje: boolean; mesajVizibil: boolean }

export function verdictChatStersDePeEcran(o: { cardInLista: boolean; dupaStergere: UrmePeEcran; dupaDerulare: UrmePeEcran }) {
  const are = (u: UrmePeEcran) => u.titluInPanou || u.mesajInPanou || u.mesajInMesaje || u.mesajVizibil
  const fel = o.cardInLista ? "card-ramas"
    : o.dupaStergere.mesajVizibil ? "mesaj-ramas-pe-ecran"
    : o.dupaStergere.mesajInPanou || o.dupaStergere.mesajInMesaje ? "mesaj-ramas-in-arbore"
    : o.dupaStergere.titluInPanou ? "titlu-ramas-in-panou"
    : are(o.dupaDerulare) ? "revenit-la-derulare"
    : "disparut"
  return { fel, ok: fel === "disparut" }
}

/**
 * Stopping ONE agent while another finishes (Treapta 1, "opresc": Sol could not check it by hand on 1.1.75).
 * Stop is for the agent the person stopped: it ends and writes nothing more; the other one is not touched and
 * finishes its work; each card says its own agent's state.
 */
export function verdictOprireSelectiva(o: {
  oprit: { stare: string; liniiLaConfirmare: number; liniiDupaAsteptare: number; card: StareMartor }
  celalalt: { stare: string; efectComplet: boolean; card: StareMartor }
}) {
  const fel = !["cancelled", "interrupted"].includes(o.oprit.stare) ? (o.oprit.stare === "finished" ? "terminat-natural" : "stop-fara-efect")
    : o.oprit.liniiDupaAsteptare !== o.oprit.liniiLaConfirmare ? "cel-oprit-inca-scrie"
    : ["cancelled", "interrupted", "failed"].includes(o.celalalt.stare) ? "oprit-si-celalalt"
    : o.celalalt.stare !== "finished" || !o.celalalt.efectComplet ? "celalalt-neterminat"
    : o.oprit.card !== "stopped" || o.celalalt.card !== "finished" ? "card-gresit"
    : "doar-cel-oprit"
  return { fel, ok: fel === "doar-cel-oprit" }
}

/**
 * Close and come back: the same conversation, the unsent words still in the box, the reading place kept.
 * `randSus` is the number of the answer's line at the top of the view (the answer is the numbers 1..N, one
 * a line), so the place is compared in lines, with a few lines of tolerance for the window's own rounding.
 */
export function verdictRevenireLoc(o: {
  inainte: { conversatie: string | null; ciorna: string; randSus: number | null }
  dupa: { conversatie: string | null; ciorna: string; randSus: number | null }
  tolerantaRanduri?: number
}) {
  const fel = o.dupa.conversatie !== o.inainte.conversatie ? "alta-conversatie"
    : o.dupa.ciorna !== o.inainte.ciorna ? (o.dupa.ciorna === "" ? "ciorna-pierduta" : "ciorna-schimbata")
    : o.inainte.randSus === null || o.dupa.randSus === null ? "loc-nedovedit"
    : Math.abs(o.dupa.randSus - o.inainte.randSus) > (o.tolerantaRanduri ?? 6) ? "loc-pierdut"
    : "la-loc"
  return { fel, ok: fel === "la-loc" }
}
