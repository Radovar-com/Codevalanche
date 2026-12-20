// Uneltele probelor care strică intenționat: căutarea fișierelor de stare rupte și „internetul” care se poate tăia.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'

/** Fișierele .json din profil care nu se mai pot citi. Datele WebView2 și folderele proiectelor nu sunt ale aplicației. */
export function fisiereRupte(profileRoot: string): string[] {
  const rupte: string[] = []
  const sarite = new Set(['EBWebView', 'node_modules', '.git', 'projects', 'worktrees', 'providers'])
  const walk = (dir: string, adancime: number) => {
    let entries: import('node:fs').Dirent[] = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { if (!sarite.has(entry.name) && adancime < 8) walk(full, adancime + 1); continue }
      if (!entry.name.endsWith('.json') || entry.name.endsWith('.tmp.json')) continue
      try {
        if (statSync(full).size > 8 * 1024 * 1024) continue
        const text = readFileSync(full, 'utf8').replace(/^﻿/u, '')
        // Un fișier gol e la fel de rupt ca unul tăiat la jumătate: aplicația aștepta un document.
        JSON.parse(text)
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === 'ENOENT' || (cause as NodeJS.ErrnoException).code === 'EBUSY') continue
        rupte.push(path.relative(profileRoot, full))
      }
    }
  }
  walk(profileRoot, 0)
  return rupte
}

/** Ciornele de pe disc ale fiecărui proiect (studio-ui-state.json), citite cu aplicația oprită: arată ce găsește repornirea. */
export function ciorneDePeDisc(profileRoot: string): { conversatie: string; inceput: string; scrisLa: string | null; golitLa: string | null }[] {
  const radacina = path.join(profileRoot, 'live', 'projects')
  const iesire: { conversatie: string; inceput: string; scrisLa: string | null; golitLa: string | null }[] = []
  const walk = (dir: string, adancime: number) => {
    let entries: import('node:fs').Dirent[] = []
    try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) { if (adancime < 4 && entry.name !== 'node_modules' && entry.name !== '.git') walk(full, adancime + 1); continue }
      if (entry.name !== 'studio-ui-state.json') continue
      try {
        const doc = JSON.parse(readFileSync(full, 'utf8').replace(/^﻿/u, '')) as { composerDrafts?: Record<string, { body?: string; updatedAt?: string }>; composerDraftClearedAt?: Record<string, string> }
        const ids = new Set([...Object.keys(doc.composerDrafts ?? {}), ...Object.keys(doc.composerDraftClearedAt ?? {})])
        for (const id of ids) {
          const d = doc.composerDrafts?.[id]
          iesire.push({ conversatie: id, inceput: String(d?.body ?? '').slice(0, 60), scrisLa: d?.updatedAt ?? null, golitLa: doc.composerDraftClearedAt?.[id] ?? null })
        }
      } catch { /* rupt: îl numără fisiereRupte */ }
    }
  }
  walk(radacina, 0)
  return iesire
}

/**
 * „Internetul” aplicației de test: un proxy local prin care trec legăturile agentului (HTTPS_PROXY).
 * `taie()` rupe toate legăturile și le refuză pe cele noi; `leaga()` le primește iar. Internetul calculatorului
 * rămâne neatins: se strică doar drumul aplicației de test.
 */
export class Internet {
  private readonly server: net.Server
  private readonly deschise = new Set<net.Socket>()
  private taiat = false
  readonly gazde: string[] = []
  port = 0
  constructor() {
    this.server = net.createServer(client => {
      this.deschise.add(client)
      client.on('close', () => this.deschise.delete(client))
      client.on('error', () => undefined)
      if (this.taiat) { client.destroy(); return }
      client.once('data', first => {
        const head = first.toString('latin1')
        const connect = /^CONNECT ([^\s:]+):(\d+) HTTP\/1\.[01]\r\n/u.exec(head)
        if (!connect) { client.end('HTTP/1.1 501 Not Implemented\r\n\r\n'); return }
        this.gazde.push(connect[1]!)
        const upstream = net.connect(Number(connect[2]), connect[1]!, () => {
          client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
          upstream.pipe(client); client.pipe(upstream)
        })
        this.deschise.add(upstream)
        upstream.on('close', () => { this.deschise.delete(upstream); client.destroy() })
        upstream.on('error', () => client.destroy())
        client.on('close', () => upstream.destroy())
      })
    })
  }
  async porneste() {
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve))
    this.port = (this.server.address() as net.AddressInfo).port
    return `http://127.0.0.1:${this.port}`
  }
  /** Legăturile agentului către modelul lui, numărate după gazdă. */
  catre(fragment: RegExp) { return this.gazde.filter(host => fragment.test(host)).length }
  taie() { this.taiat = true; for (const socket of this.deschise) socket.destroy() }
  leaga() { this.taiat = false }
  async opreste() { this.taie(); await new Promise<void>(resolve => this.server.close(() => resolve())) }
}
