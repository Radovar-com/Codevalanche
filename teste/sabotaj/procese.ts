// Programele de pe calculator, văzute de probe: cine a pornit pe cine, câtă memorie și câte handle-uri ține.
// O singură citire a tuturor proceselor (Win32_Process), apoi totul se socotește aici. Nu oprește și nu atinge nimic.
import { execFileSync } from 'node:child_process'

export type Proces = { pid: number; parinte: number; nume: string; comanda: string; memorieMB: number; privatMB: number; handleuri: number; fire: number }

export function toateProcesele({ cuComanda = true } = {}): Proces[] {
  const campuri = ['ProcessId', 'ParentProcessId', 'Name', 'WorkingSetSize', 'PrivatePageCount', 'HandleCount', 'ThreadCount']
  if (cuComanda) campuri.push('CommandLine')
  const lista = campuri.join(',')
  const script = `ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process -Property ${lista} -ErrorAction Stop | Select-Object ${lista}) -Compress`
  const text = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true })
  const rows = JSON.parse(text.replace(/^﻿/u, '')) as Array<Record<string, unknown>>
  const mb = (value: unknown) => Math.round(Number(value ?? 0) / (1024 * 1024))
  return rows.map(row => ({
    pid: Number(row.ProcessId), parinte: Number(row.ParentProcessId), nume: String(row.Name ?? ''), comanda: String(row.CommandLine ?? ''),
    memorieMB: mb(row.WorkingSetSize), privatMB: mb(row.PrivatePageCount), handleuri: Number(row.HandleCount ?? 0), fire: Number(row.ThreadCount ?? 0),
  }))
}

/** Procesul dat și tot ce a pornit el, direct sau prin alții. */
export function arbore(toate: readonly Proces[], radacina: number): Proces[] {
  const copii = new Map<number, Proces[]>()
  for (const proces of toate) copii.set(proces.parinte, [...(copii.get(proces.parinte) ?? []), proces])
  const gasite: Proces[] = [], vazute = new Set<number>()
  const coada = toate.filter(proces => proces.pid === radacina)
  while (coada.length) {
    const proces = coada.shift()!
    if (vazute.has(proces.pid)) continue
    vazute.add(proces.pid); gasite.push(proces)
    coada.push(...(copii.get(proces.pid) ?? []))
  }
  return gasite
}

/** Programele al căror rând de comandă pomenește unul din nume (fișierul de script sau fișierul în care scriu). */
export function cuNume(toate: readonly Proces[], nume: readonly string[], fara: readonly number[] = []): Proces[] {
  return toate.filter(proces => !fara.includes(proces.pid) && nume.some(text => proces.comanda.includes(text)))
}

/** Suma pe un grup de procese, pe numele programului: ce se scrie în tabelul de resurse. */
export function sumar(procese: readonly Proces[]) {
  const peNume: Record<string, { procese: number; memorieMB: number; privatMB: number; handleuri: number; fire: number }> = {}
  for (const proces of procese) {
    const rand = (peNume[proces.nume] ??= { procese: 0, memorieMB: 0, privatMB: 0, handleuri: 0, fire: 0 })
    rand.procese += 1; rand.memorieMB += proces.memorieMB; rand.privatMB += proces.privatMB; rand.handleuri += proces.handleuri; rand.fire += proces.fire
  }
  const total = Object.values(peNume).reduce((sum, rand) => ({ procese: sum.procese + rand.procese, memorieMB: sum.memorieMB + rand.memorieMB, privatMB: sum.privatMB + rand.privatMB, handleuri: sum.handleuri + rand.handleuri, fire: sum.fire + rand.fire }), { procese: 0, memorieMB: 0, privatMB: 0, handleuri: 0, fire: 0 })
  return { total, peNume }
}

/** Numele programelor care au pornit, din aproape în aproape, procesul dat (părinte, bunic…). */
export function stramosi(toate: readonly Proces[], pid: number): string[] {
  const dupaPid = new Map(toate.map(proces => [proces.pid, proces]))
  const nume: string[] = []
  for (let curent = dupaPid.get(pid), pasi = 0; curent && pasi < 40; pasi++) {
    const parinte = dupaPid.get(curent.parinte)
    if (!parinte || parinte.pid === curent.pid) break
    nume.push(parinte.nume); curent = parinte
  }
  return nume
}
