import { execFileSync, spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { cheiApeluri, comparaPlafon } from './fs-sync-ui.mjs'
import { esteRebazareInainte } from './gard-nou.mjs'

const git = (repo, args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 32 << 20 })
const revizie = (repo, ref) => git(repo, ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim()
const citeste = (repo, cale) => readFileSync(path.join(repo, cale), 'utf8')

function inventariaza(repo, { cuvant, cuvinte = [cuvant], radacini, sursa, masoara }, commit) {
  const locatie = commit ? [commit] : ['--untracked']
  const termeni = cuvinte.flatMap(termen => ['-e', termen])
  const r = spawnSync('git', ['grep', '-I', '-l', '-z', '-F', ...termeni, ...locatie, '--', ...radacini], {
    cwd: repo, encoding: 'utf8', maxBuffer: 32 << 20,
  })
  if (r.status === 1) return []
  if (r.status !== 0) throw r.error ?? new Error(r.stderr.trim())
  const cai = r.stdout.split('\0').filter(Boolean)
    .map(cale => commit ? cale.slice(commit.length + 1) : cale)
    .filter(sursa)
  return [...new Set(cai)].flatMap(cale => {
    const text = commit ? git(repo, ['show', commit + ':' + cale]) : citeste(repo, cale)
    return masoara(cale, text)
  })
}

function listaDin(text, { schema, subiect }) {
  const lista = JSON.parse(text)
  if ((schema && lista?.schema !== schema) || !/^[a-f0-9]{40}$/u.test(lista?.revizieInitiala) || !lista.apeluri || Array.isArray(lista.apeluri)
    || typeof lista.apeluri !== 'object' || !Object.values(lista.apeluri).every(n => Number.isSafeInteger(n) && n > 0)) {
    throw new Error(`lista ${subiect} este invalidă`)
  }
  return lista
}

function plafoaneRidicate(repo, config, lista, baza) {
  const istoric = git(repo, ['log', '--first-parent', '--full-history', '--diff-merges=first-parent', '--no-patch',
    '--format=%H', '--', config.lista]).trim().split(/\r?\n/u)
  const revizii = new Set([...istoric, baza && !/^0+$/u.test(baza) ? revizie(repo, baza) : undefined].filter(Boolean))
  const ridicate = new Set()
  for (const ref of revizii) {
    if (!git(repo, ['ls-tree', ref, '--', config.lista]).trim()) {
      // A versioned registry removed in its own history has no remaining allowances.
      if (config.schema && istoric.includes(ref)) for (const cheie of Object.keys(lista.apeluri)) ridicate.add(cheie)
      continue
    }
    const veche = listaDin(git(repo, ['show', ref + ':' + config.lista]), config)
    if (lista.revizieInitiala !== veche.revizieInitiala) {
      if (esteRebazareInainte(repo, veche.revizieInitiala, lista.revizieInitiala)) continue
      throw new Error(`baza listei ${config.subiect} a fost schimbată`)
    }
    for (const cheie of comparaPlafon([], lista.apeluri, veche.apeluri).ridicate) ridicate.add(cheie)
  }
  return ridicate
}

function main(argv, config) {
  const opt = nume => argv.includes(nume) ? argv[argv.indexOf(nume) + 1] : undefined
  const repo = path.resolve(opt('--repo') ?? fileURLToPath(new URL('../..', import.meta.url)))
  const initiala = opt('--lista-initiala-de-la')
  if (initiala) {
    const commit = revizie(repo, initiala)
    console.log(JSON.stringify({ schema: config.schema, revizieInitiala: commit, apeluri: cheiApeluri(inventariaza(repo, config, commit)) }, null, 1))
    return 0
  }
  const lista = listaDin(citeste(repo, config.lista), config)
  const ridicate = plafoaneRidicate(repo, config, lista, opt('--fata-de'))
  const apeluri = inventariaza(repo, config)
  const masurat = cheiApeluri(apeluri)
  const { noi } = comparaPlafon(apeluri, lista.apeluri)
  const scazute = comparaPlafon([], lista.apeluri, masurat).ridicate
  const scrie = argv.includes('--scrie')
  for (const apel of noi) console.error(`OPRIT: ${config.mesajNou(apel)}`)
  for (const cheie of [...ridicate]) console.error(`OPRIT: plafonul ${config.subiect} a fost ridicat: ${cheie}.`)
  console.log(`${config.titlu}: ${apeluri.length} ${config.unitate ?? 'apeluri'}, ${noi.length} noi, ${ridicate.size} plafoane ridicate.`)
  if (noi.length || ridicate.size) return 1
  if (scazute.length && !scrie) {
    console.error(`OPRIT: ${config.mesajScade}`)
    return 1
  }
  if (scrie) writeFileSync(path.join(repo, config.lista), JSON.stringify({ ...lista, apeluri: masurat }, null, 1) + '\n')
  return 0
}

export function ruleazaGardApeluri(url, config) {
  if (!process.argv[1] || path.resolve(process.argv[1]) !== fileURLToPath(url)) return
  try {
    process.exitCode = main(process.argv.slice(2), config)
  } catch (error) {
    console.error(`OPRIT: gardul ${config.subiect}: ${error.message.split('\n')[0]}`)
    process.exitCode = 1
  }
}
