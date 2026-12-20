import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'

// What a word left on disk: every file under the given folders that holds it (drum-25, drum-27).
export function filesUnder(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string) => {
    let entries: string[] = []
    try { entries = readdirSync(dir) } catch { return }
    for (const name of entries) {
      const full = path.join(dir, name)
      let s; try { s = statSync(full) } catch { continue }
      if (s.isDirectory()) walk(full); else if (s.isFile()) out.push(full)
    }
  }
  walk(root)
  return out
}

// Fiecare fișier care conține markerul, cu arhivele .gz citite dezarhivate.
export function holders(roots: string[], marker: string): string[] {
  const needle = Buffer.from(marker, 'utf8')
  const needle16 = Buffer.from(marker, 'utf16le')
  return roots.flatMap(filesUnder).filter(file => {
    let bytes: Buffer
    try { bytes = readFileSync(file) } catch { return false }
    if (file.endsWith('.gz')) { try { bytes = gunzipSync(bytes) } catch { /* nu e gzip întreg: citim octeții brut */ } }
    return bytes.includes(needle) || bytes.includes(needle16)
  })
}

/**
 * The same search, said in full: the files that hold the word AND the files that could not be read. While
 * the app runs it keeps some files to itself (WebView2's own databases among them), and a file nobody could
 * read proves nothing. The decisive search is made on the closed profile and must have read everything.
 */
export function scan(roots: string[], marker: string): { gasit: string[]; necitite: string[]; citite: number } {
  const needle = Buffer.from(marker, 'utf8')
  const needle16 = Buffer.from(marker, 'utf16le')
  const gasit: string[] = [], necitite: string[] = []
  let citite = 0
  for (const file of roots.flatMap(filesUnder)) {
    let bytes: Buffer
    try { bytes = readFileSync(file) } catch {
      // A file that cannot be opened but holds no bytes (WebView2's "lockfile") cannot hold the word either.
      let size = -1
      try { size = statSync(file).size } catch { /* gone meanwhile: nothing to read */ size = existsSync(file) ? -1 : 0 }
      if (size === 0) { citite++; continue }
      necitite.push(file); continue
    }
    citite++
    if (file.endsWith('.gz')) { try { bytes = gunzipSync(bytes) } catch { /* not a whole gzip: the raw bytes are searched */ } }
    if (bytes.includes(needle) || bytes.includes(needle16)) gasit.push(file)
  }
  return { gasit, necitite, citite }
}

/**
 * The same search on a profile that was just closed: the app's helper processes let go of their files a
 * moment after the window closes, so files still held get a few seconds before they count as unread.
 */
export async function scanInchis(roots: string[], marker: string, asteaptaMs = 20_000) {
  const until = Date.now() + asteaptaMs
  let result = scan(roots, marker)
  while (result.necitite.length > 0 && Date.now() < until) {
    await new Promise(resolve => setTimeout(resolve, 1000))
    result = scan(roots, marker)
  }
  return result
}
