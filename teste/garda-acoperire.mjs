import { execFileSync } from 'node:child_process'
import manifest from './mapare-acoperire.mjs'
import { inspectCase, readInventory } from './genereaza-acoperire.mjs'

const exceptionTrailer = 'QA-Coverage-Exception'
const uiSource = /^(?:app|components|hooks|lib)\/.*\.(?:[jt]sx?|mjs)$/
const missionSource = /^(?:desktop\/native\/rust\/codevalanche-missions\/src\/.*\.rs|app\/studio\/.*[Mm]ission.*\.[jt]sx?)$/
const testSource = /(?:^|\/)(?:tests|__tests__|specs)(?:\/|$)|(?:[._](?:test|spec|tests)\.|_tests\.rs$)/
const nativeRoute = /^desktop\/(?=.*(?:\/routes?\/|[Rr]oute|\/http(?:\.rs|\/)|\/ingress\.rs$)).*\.rs$/
const settingsSource = /^app\/studio\/(?:settings\/|.*[Ss]ettings)/

function git(args, input) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    input, maxBuffer: 128 * 1024 * 1024, stdio: ['pipe', 'pipe', 'pipe'],
  })
}

const gitText = (args, input) => git(args, input).toString('utf8')
const splitPaths = text => text.split('\0').filter(Boolean)

function tree(commit, cache) {
  const files = new Map()
  for (const record of splitPaths(gitText(['ls-tree', '-r', '-z', commit]))) {
    const tab = record.indexOf('\t')
    const [mode, type, oid] = record.slice(0, tab).split(' ')
    if (type === 'blob' && mode !== '120000') files.set(record.slice(tab + 1), oid)
  }
  function preload(paths) {
    const oids = [...new Set(paths.map(path => files.get(path)).filter(oid => oid && !cache.has(oid)))]
    if (!oids.length) return
    const output = git(['cat-file', '--batch'], oids.join('\n') + '\n')
    let offset = 0
    for (const oid of oids) {
      const eol = output.indexOf(10, offset)
      const [reported, type, length] = output.toString('ascii', offset, eol).split(' ')
      const end = eol + 1 + Number(length)
      if (eol < 0 || reported !== oid || type !== 'blob' || output[end] !== 10) {
        throw new Error('Răspuns Git neașteptat pentru un blob din ' + commit)
      }
      cache.set(oid, output.toString('utf8', eol + 1, end))
      offset = end + 1
    }
  }
  const paths = [...files.keys()]
  preload([...paths.filter(path => uiSource.test(path) && !testSource.test(path)), ...manifest.routeFiles])
  return {
    read(path) {
      const oid = files.get(path)
      if (!oid) return null
      preload([path])
      return cache.get(oid)
    },
    paths,
  }
}

function inventory(snapshot) {
  return readInventory(null, snapshot.read, { files: snapshot.paths, allowIncomplete: true })
}

function fallback(path, groups) {
  if (missionSource.test(path)) return { key: 'tools', id: 'Misiuni', proof: Object.values(manifest.evidence.tools).flat() }
  if (settingsSource.test(path) && !/\/page\.[jt]sx?$/.test(path)) return { key: 'settings', id: path, proof: [] }
  if (/^app\/api\/.*\/route\.[jt]s$/.test(path) || nativeRoute.test(path)) return { key: 'routes', id: path, proof: [] }
  if (/^app\/(?:.*\/)?page\.[jt]sx?$/.test(path)) return { key: 'screens', id: path, proof: [] }
  if (!path.startsWith('app/')) return null
  const owners = groups.flatMap(group => group.key === 'screens' ? group.rows : [])
    .flatMap(({ id, sources }) => sources.filter(source => /\/page\.[jt]sx?$/.test(source.path))
      .map(source => ({ id, directory: source.path.slice(0, source.path.lastIndexOf('/') + 1) })))
    .filter(owner => path.startsWith(owner.directory))
    .sort((left, right) => right.directory.length - left.directory.length)
  return owners.length ? { key: 'screens', id: owners[0].id, proof: manifest.evidence.screens[owners[0].id] ?? [] } : null
}

function affectedAreas(paths, before, after, parent, commit) {
  const areas = new Map()
  const add = (area, path) => {
    const label = area.key + '\0' + area.id
    if (!areas.has(label)) areas.set(label, { ...area, paths: new Set() })
    areas.get(label).paths.add(path)
  }

  for (const path of paths) {
    const candidates = new Map()
    for (const [side, groups] of [['old', before], ['new', after]]) {
      for (const group of groups) {
        for (const row of group.rows) {
          const refs = row.sources.filter(ref => ref.path === path)
          if (!refs.length) continue
          const label = group.key + '\0' + row.id
          if (!candidates.has(label)) candidates.set(label, {
            key: group.key, id: row.id, old: [], new: [], proof: manifest.evidence[group.key]?.[row.id] ?? [],
          })
          candidates.get(label)[side].push(...refs.map(ref => ref.line))
        }
      }
    }
    const rows = [...candidates.values()]
    const hasSurface = rows.some(row => row.key === 'screens' || row.key === 'settings' || row.key === 'tools')
    if (!hasSurface && (rows.length === 0 || path.startsWith('app/studio/_components/'))) {
      const unmatched = fallback(path, [...after, ...before])
      if (unmatched && !rows.some(row => row.key === unmatched.key)) add(unmatched, path)
    }
    if (!rows.length) continue
    const spans = rows.length > 1
      ? [...gitText(['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--unified=0',
        parent, commit, '--', path]).matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)]
      : []
    for (const key of new Set(rows.map(row => row.key))) {
      const category = rows.filter(row => row.key === key)
      if (!spans.length || category.length === 1) {
        for (const row of category) add(row, path)
        continue
      }
      for (const [, oldStart, oldCount = '1', newStart, newCount = '1'] of spans) {
        const inside = (line, start, count) => line >= Number(start) && line < Number(start) + Number(count)
        const anchored = category.filter(row => row.old.some(line => inside(line, oldStart, oldCount))
          || row.new.some(line => inside(line, newStart, newCount)))
        // A shared file can change behavior outside its inventory anchors.
        for (const row of anchored.length ? anchored : category) add(row, path)
      }
    }
  }
  return areas.values()
}

function checkCommit(parent, commit, cache) {
  const changed = new Set(splitPaths(gitText(['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', parent, commit])))
  const product = [...changed].filter(path => !testSource.test(path)
    && (uiSource.test(path) || missionSource.test(path) || nativeRoute.test(path) || manifest.routeFiles.includes(path)))
  if (!product.length) return []
  const before = tree(parent, cache)
  const after = tree(commit, cache)
  const areas = affectedAreas(product, inventory(before), inventory(after), parent, commit)
  const playlist = new Set([...(after.read('teste/PLAYLIST.md') ?? '').matchAll(/^\|\s*(T\d{3,})\s*\|/gm)].map(match => match[1]))
  return [...areas].filter(area => !area.proof.some(proof => {
    if (!changed.has(proof.path) || (proof.playlistId && !playlist.has(proof.playlistId))) return false
    const language = proof.path.endsWith('.rs') ? 'rs' : 'js'
    const next = inspectCase(after.read(proof.path) ?? '', proof, language)
    if (!next) return false
    const previous = inspectCase(before.read(proof.path) ?? '', proof, language)
    return next.body !== previous?.body
  }))
}

function main([baseArg, headArg, ...rest]) {
  if (!baseArg || !headArg || rest.length) throw new Error('Utilizare: node teste/garda-acoperire.mjs <base> <head>')
  const resolve = ref => gitText(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']).trim()
  const base = resolve(baseArg)
  const head = resolve(headArg)
  const commits = gitText(['rev-list', '--reverse', '--first-parent', base + '..' + head]).trim().split(/\s+/).filter(Boolean)
  if (base !== head && (!commits.length || resolve(commits[0] + '^1') !== base)) {
    throw new Error('Base trebuie să fie pe lanțul primilor părinți ai lui head.')
  }

  let parent = base
  const cache = new Map()
  for (const commit of commits) {
    const missing = checkCommit(parent, commit, cache)
    parent = commit
    if (!missing.length) continue
    const message = gitText(['show', '-s', '--format=%B', commit])
    const trailers = gitText(['interpret-trailers', '--parse'], message)
    const reasons = trailers.split(/\r?\n/).flatMap(line => {
      const prefix = exceptionTrailer + ':'
      if (!line.startsWith(prefix)) return []
      const reason = line.slice(prefix.length).trim()
      return /\p{L}/u.test(reason) && !/^(?:<[^>]+>|todo|tbd|n\/a)$/i.test(reason) ? [reason] : []
    })
    if (reasons.length) {
      console.log('Excepție de acoperire ' + commit.slice(0, 12) + ': ' + reasons.join(' | '))
      continue
    }
    process.exitCode = 1
    for (const { key, id, paths, proof } of missing) {
      console.log('Lipsește acoperire în ' + commit.slice(0, 12) + ' pentru ' + key + ' / ' + id
        + ' (' + [...paths].join(', ') + ').')
      if (proof.length) console.log('  Cazuri mapate: ' + proof.map(({ path, test }) => path + ' — ' + test).join(' | '))
    }
    console.log('Adaugă sau modifică un caz activ mapat, ori scrie ' + exceptionTrailer + ': <motiv> în mesajul commitului.')
  }
}

try {
  main(process.argv.slice(2))
} catch (error) {
  console.error('Garda de acoperire: ' + error.message)
  process.exitCode = 2
}
