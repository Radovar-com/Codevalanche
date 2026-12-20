#!/usr/bin/env node
// Inventarul atelierului: copii de lucru, ramuri, predări. DOAR CITEȘTE.
// Nu șterge, nu mută, nu scrie nimic în depozit (folosește un index temporar).
//
//   node atelier-inventar.mjs --repo <depozit> --base <commit> --handoffs <dosar> --out <dosar>
//
// Fără dependențe; merge cu Node 22+ și git în PATH.
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, copyFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []))
const repo = path.resolve(args.repo ?? '.')
const base = args.base ?? 'HEAD'
const handoffs = args.handoffs ? path.resolve(args.handoffs) : null
const out = path.resolve(args.out ?? '.')
const since = args.since ?? '2026-10-01'
// Rădăcini pe care inventarul le arată, dar nu le propune niciodată la curățat.
const neatinse = ['\\.codex\\', '\\cvw\\', '\\codevalanche-build', '\\codevalanche-qa', '\\appdata\\']

const git = (argv, opts = {}) => execFileSync('git', argv, { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'ignore'], ...opts }).trim()
const gitOk = (argv, opts = {}) => spawnSync('git', argv, { cwd: repo, stdio: 'ignore', ...opts }).status === 0
const baseSha = git(['rev-parse', base])
const azi = Date.now()
const zile = iso => Math.round((azi - Date.parse(iso)) / 86400000)

// ---------- copii de lucru ----------
function copiiDeLucru() {
  const blocks = git(['worktree', 'list', '--porcelain']).split(/\r?\n\r?\n/)
  return blocks.filter(Boolean).map(block => {
    const get = key => block.split(/\r?\n/).find(l => l.startsWith(key + ' '))?.slice(key.length + 1) ?? null
    const dir = path.resolve(get('worktree'))
    const head = get('HEAD')
    const branch = get('branch')?.replace('refs/heads/', '') ?? null
    const row = { dir, branch, head: head?.slice(0, 10), peDisc: existsSync(dir), principal: path.resolve(dir) === repo }
    if (!head) return row
    row.intrat = gitOk(['merge-base', '--is-ancestor', head, baseSha])
    row.ultimulCommit = git(['log', '-1', '--format=%cI', head])
    row.zile = zile(row.ultimulCommit)
    row.inPlus = row.intrat ? 0 : Number(git(['rev-list', '--count', `${baseSha}..${head}`]))
    row.neatins = neatinse.some(n => dir.toLowerCase().includes(n))
    if (row.peDisc && row.intrat && !row.principal && !row.neatins) {
      const st = spawnSync('git', ['status', '--porcelain', '-uno'], { cwd: dir, encoding: 'utf8', timeout: 120000, maxBuffer: 1 << 28 })
      row.modificari = st.status === 0 ? st.stdout.split('\n').filter(Boolean).length : null
    }
    return row
  })
}

// ---------- ramuri ----------
function ramuri(worktrees) {
  const scoase = new Set(worktrees.map(w => w.branch).filter(Boolean))
  const intrate = new Set(git(['branch', '--merged', baseSha, '--format=%(refname:short)']).split(/\r?\n/).filter(Boolean))
  return git(['for-each-ref', 'refs/heads', '--format=%(refname:short)\t%(objectname:short)\t%(committerdate:iso-strict)']).split(/\r?\n/).filter(Boolean).map(line => {
    const [name, head, date] = line.split('\t')
    return { name, head, zile: zile(date), intrata: intrate.has(name), scoasa: scoase.has(name) }
  })
}

// ---------- predări ----------
function patchuri(dir, depth = 0) {
  if (depth > 3) return []
  let found = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) found = found.concat(patchuri(full, depth + 1))
    else if (e.name.endsWith('.patch')) found.push(full)
  }
  return found
}
function predari() {
  if (!handoffs) return []
  const tmp = mkdtempSync(path.join(tmpdir(), 'atelier-'))
  try {
    // Amprentele schimbărilor deja intrate în ramură (aceeași schimbare, alt commit).
    // Prin țeavă de shell: jurnalul cu diferențe e prea mare pentru memoria lui Node.
    const ids = spawnSync('sh', ['-c', `git log --no-merges -p --since=${since} ${baseSha} | git patch-id --stable`], { cwd: repo, encoding: 'utf8', maxBuffer: 1 << 30 })
    const intrate = new Set(ids.stdout.split('\n').map(l => l.split(' ')[0]).filter(Boolean))
    const baseIndex = path.join(tmp, 'baza.idx')
    git(['read-tree', baseSha], { env: { ...process.env, GIT_INDEX_FILE: baseIndex } })
    const rows = []
    for (const folder of readdirSync(handoffs, { withFileTypes: true }).filter(e => e.isDirectory())) {
      const dir = path.join(handoffs, folder.name)
      const files = patchuri(dir).sort()
      const row = { dosar: folder.name, zile: zile(statSync(dir).mtime.toISOString()), patchuri: files.length, intrate: 0, deja: 0, seAplica: 0, stricate: 0, detalii: [] }
      // Fiecare subdosar e o serie: patch-urile se aplică pe rând pe același index temporar.
      const serii = Map.groupBy(files, f => path.dirname(f))
      for (const [, serie] of serii) {
        const idx = path.join(tmp, 'serie.idx')
        copyFileSync(baseIndex, idx)
        const env = { ...process.env, GIT_INDEX_FILE: idx }
        for (const file of serie) {
          const id = spawnSync('git', ['patch-id', '--stable'], { cwd: repo, input: readFileSync(file), encoding: 'utf8', maxBuffer: 1 << 28 }).stdout.split(' ')[0]
          let stare
          if (id && intrate.has(id)) stare = 'intrat'
          else if (gitOk(['apply', '--cached', '--check', '-R', file], { env })) stare = 'deja'
          else if (gitOk(['apply', '--cached', file], { env })) stare = 'seAplica'
          else stare = 'stricat'
          row[stare === 'intrat' ? 'intrate' : stare === 'stricat' ? 'stricate' : stare]++
          row.detalii.push({ fisier: path.relative(handoffs, file), stare })
        }
      }
      rows.push(row)
    }
    return rows
  } finally { rmSync(tmp, { recursive: true, force: true }) }
}

const wts = copiiDeLucru()
const brs = ramuri(wts)
const hfs = predari()

const wtCurat = wts.filter(w => !w.principal && !w.neatins && w.intrat && (w.modificari === 0 || !w.peDisc))
const wtLipsa = wts.filter(w => !w.peDisc)
const brCurat = brs.filter(b => b.intrata && !b.scoasa)
const hfGata = hfs.filter(h => h.patchuri > 0 && h.seAplica === 0 && h.stricate === 0)
const hfVii = hfs.filter(h => h.seAplica > 0 && h.stricate === 0)
const hfStricate = hfs.filter(h => h.stricate > 0)
const hfFara = hfs.filter(h => h.patchuri === 0)

mkdirSync(out, { recursive: true })
writeFileSync(path.join(out, 'atelier-inventar.json'), JSON.stringify({ facut: new Date().toISOString(), repo, baza: baseSha, copiiDeLucru: wts, ramuri: brs, predari: hfs }, null, 1) + '\n')

const md = []
const tabel = (cap, rows) => { md.push('', `| ${cap.join(' | ')} |`, `|${cap.map(() => '---').join('|')}|`, ...rows.map(r => `| ${r.join(' | ')} |`)) }
md.push('# Inventarul atelierului', '', `Făcut ${new Date().toISOString().slice(0, 16).replace('T', ' ')} UTC, față de baza \`${baseSha.slice(0, 10)}\`. Doar citit, nimic șters.`)
md.push('', '## Cifrele')
tabel(['Ce', 'Total', 'Se pot curăța fără pierdere', 'De privit'], [
  ['Copii de lucru', wts.length, `${wtCurat.length} (intrate deja în versiune, fără modificări)`, `${wts.filter(w => w.intrat === false).length} au muncă neintrată`],
  ['Ramuri', brs.length, `${brCurat.length} (intrate deja, nefolosite de nicio copie)`, `${brs.filter(b => !b.intrata).length} neintrate`],
  ['Dosare de predări', hfs.length, `${hfGata.length} (tot ce au e deja în versiune)`, `${hfVii.length} încă se aplică, ${hfStricate.length} nu se mai aplică, ${hfFara.length} fără patch-uri`],
])
md.push('', `Copii de lucru înregistrate, dar dispărute de pe disc: ${wtLipsa.length}.`)
md.push('', '## Predări care NU se mai aplică pe vârful versiunii', '', 'Fiecare are cel puțin un patch care nu mai intră. Ori au fost refăcute altfel, ori s-au pierdut pe drum.')
tabel(['Dosar', 'Vechime (zile)', 'Patch-uri', 'Intrate', 'Se aplică', 'Stricate'], hfStricate.sort((a, b) => a.zile - b.zile).slice(0, 60).map(h => [h.dosar, h.zile, h.patchuri, h.intrate + h.deja, h.seAplica, h.stricate]))
md.push('', '## Predări care încă se aplică și nu sunt în versiune', '', 'Muncă predată și neintrată. De hotărât: intră sau se aruncă.')
tabel(['Dosar', 'Vechime (zile)', 'Patch-uri', 'Intrate', 'Se aplică'], hfVii.sort((a, b) => a.zile - b.zile).slice(0, 60).map(h => [h.dosar, h.zile, h.patchuri, h.intrate + h.deja, h.seAplica]))
md.push('', '## Copii de lucru cu muncă neintrată', '')
tabel(['Dosar', 'Ramură', 'Commit-uri în plus', 'Vechime (zile)', 'Pe disc'], wts.filter(w => w.intrat === false).sort((a, b) => a.zile - b.zile).slice(0, 80).map(w => [w.dir, w.branch ?? '(fără ramură)', w.inPlus, w.zile, w.peDisc ? 'da' : 'nu']))
md.push('', 'Lista întreagă, pe fiecare copie, ramură și patch: `atelier-inventar.json`, în același dosar.', '')
writeFileSync(path.join(out, 'ATELIER-INVENTAR.md'), md.join('\n'))
console.log(`copii de lucru ${wts.length} (curate ${wtCurat.length}, lipsă ${wtLipsa.length}); ramuri ${brs.length} (curate ${brCurat.length}); predări ${hfs.length} (gata ${hfGata.length}, vii ${hfVii.length}, stricate ${hfStricate.length}, fără patch ${hfFara.length})`)
