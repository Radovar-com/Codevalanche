// Ties each keyed object written in Rust to the screen code that names the same
// keys, so a key renamed on one side stops the gate even after a refresh.
//
//   node scripts/contracts/reply-key-links.mjs           verify
//   node scripts/contracts/reply-key-links.mjs --write   refresh after a change on both sides
//   … --write --removed=key,key                          these moved or were dropped on purpose, after reading each one
//
// A refresh refuses to forget a key that one side still names and the other
// side lost from an object it otherwise kept.
import { readFileSync, writeFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { readShapes } from "./reply-key-shapes.mjs"

const root = new URL("../../", import.meta.url)
const record = new URL("contracts/reply-key-links.json", root)
// A list or a schema states the reply; a plain type or an object literal may only resemble it.
const KIND_WEIGHT = { schema: 1.2, list: 1.15, read: 1.12, type: 1.1, written: 1.05 }
const RARE = 4, DISTINCT = 12, OVERLAP = 0.75

const place = shape => shape.file + "::" + shape.owner
const group = shapes => {
  const places = new Map()
  for (const shape of shapes) {
    const own = places.get(place(shape)) ?? []
    own.push(new Set(shape.keys))
    places.set(place(shape), own)
  }
  return places
}
/** How many objects of one owner have every key, and how many lack exactly one. */
const census = (sets, keys) => {
  const missing = (sets ?? []).map(set => keys.filter(key => !set.has(key)).length)
  return { full: missing.filter(count => count === 0).length, near: missing.filter(count => count === 1).length }
}

/** The closest screen shapes for every Rust object, until its shared keys are covered. */
export function linkShapes({ rust, screen }) {
  const holders = new Map()
  screen.forEach((shape, index) => {
    for (const key of shape.keys) holders.has(key) ? holders.get(key).push(index) : holders.set(key, [index])
  })
  const weight = key => Math.log(screen.length / holders.get(key).length)
  const links = new Map(), owners = group(rust), readers = group(screen)
  for (const object of rust) {
    const shared = new Map()
    for (const key of object.keys) for (const index of holders.get(key) ?? []) {
      shared.has(index) ? shared.get(index).push(key) : shared.set(index, [key])
    }
    const candidates = []
    for (const [index, keys] of shared) {
      const shape = screen[index], ofShape = keys.length / shape.keys.length, ofObject = keys.length / object.keys.length
      const close = keys.length > 1 && Math.max(ofShape, ofObject) >= OVERLAP &&
        keys.reduce((sum, key) => sum + weight(key), 0) >= DISTINCT
      if (close || keys.some(key => key.length > 7 && holders.get(key).length <= RARE)) {
        candidates.push({ shape, keys, score: keys.length * (ofShape + ofObject) * KIND_WEIGHT[shape.kind] })
      }
    }
    candidates.sort((a, b) => b.score - a.score || (place(a.shape) < place(b.shape) ? -1 : 1))
    const covered = new Set()
    for (const { shape, keys } of candidates) {
      if (keys.every(key => covered.has(key))) continue
      for (const key of keys) covered.add(key)
      const link = { rust: place(object), screen: place(shape), keys: [...keys].sort(), ...census(owners.get(place(object)), keys), onScreen: census(readers.get(place(shape)), keys) }
      links.set(JSON.stringify(link), link)
    }
  }
  return [...links.values()].sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
}

/** Links whose keys no longer stand on one side, with the side that lost them. */
export function brokenLinks(links, shapes) {
  const rust = group(shapes.rust), screen = group(shapes.screen), broken = []
  for (const link of links) {
    const inRust = census(rust.get(link.rust), link.keys).full >= link.full
    const onScreen = census(screen.get(link.screen), link.keys).full >= link.onScreen.full
    if (!inRust || !onScreen) broken.push({ ...link, lost: inRust ? "screen" : onScreen ? "rust" : "both" })
  }
  return broken
}

/** Keys a refresh would forget although the screen still names them. */
export function forgottenKeys(before, after, shapes) {
  const screen = group(shapes.screen), kept = new Set()
  for (const link of after) for (const key of link.keys) {
    kept.add(link.screen + "|" + key)
  }
  const rust = group(shapes.rust)
  return brokenLinks(before, shapes).filter(link => link.lost !== "screen").flatMap(link => {
    // One of several equal objects lost a single key: a rename, not a removed copy.
    const renamed = link.keys.length > 1 && census(rust.get(link.rust), link.keys).near > link.near
    return link.keys
      .filter(key => screen.get(link.screen)?.some(set => set.has(key)) &&
        (!kept.has(link.screen + "|" + key) && !rust.get(link.rust)?.some(set => set.has(key)) || renamed && rust.get(link.rust).some(set =>
          !set.has(key) && link.keys.every(other => other === key || set.has(other)))))
      .map(key => ({ key, rust: link.rust, screen: link.screen }))
  })
}

/** Keys one screen object lost while the rest of it stayed and Rust still writes them. */
export function screenLosses(before, shapes) {
  const rust = group(shapes.rust), screen = group(shapes.screen)
  return before.flatMap(link => {
    const sets = screen.get(link.screen), now = census(sets, link.keys)
    if (!sets || now.full >= link.onScreen.full || now.near <= link.onScreen.near && link.keys.length > 1) return []
    return link.keys
      .filter(key => rust.get(link.rust)?.some(set => set.has(key)) &&
        sets.some(set => !set.has(key) && link.keys.every(other => other === key || set.has(other))))
      .map(key => ({ key, rust: link.rust, screen: link.screen }))
  })
}

// One line per Rust owner: [screen place, "key key …", Rust objects with all of them, Rust objects lacking one, the same two on the screen].
const print = links => {
  const owners = Map.groupBy(links, link => link.rust)
  const lines = [...owners].map(([rust, own]) => JSON.stringify(rust) + ": " + JSON.stringify(own.map(link => [link.screen, link.keys.join(" "), link.full, link.near, link.onScreen.full, link.onScreen.near])))
  return "{\n" + lines.join(",\n") + "\n}\n"
}
const parseLinks = text => Object.entries(JSON.parse(text))
  .flatMap(([rust, own]) => own.map(([screen, keys, full, near, readFull, readNear]) => ({ rust, screen, keys: keys.split(" "), full, near, onScreen: { full: readFull, near: readNear } })))

function main(argv) {
  const before = parseLinks(readFileSync(record, "utf8")), shapes = readShapes(root)
  if (argv[0] === "--write") {
    const reviewed = new Set(argv.find(flag => flag.startsWith("--removed="))?.slice(10).split(","))
    const open = ({ key }) => !reviewed.has(key)
    const after = linkShapes(shapes), forgotten = forgottenKeys(before, after, shapes).filter(open)
    for (const { key, rust, screen } of forgotten) console.error(`${screen} still names "${key}", but ${rust} no longer writes it`)
    const lost = screenLosses(before, shapes).filter(open)
    for (const { key, rust, screen } of lost) console.error(`${rust} still writes "${key}", but ${screen} no longer reads it`)
    if (forgotten.length || lost.length) return 1
    writeFileSync(record, print(after))
    console.log(JSON.stringify({ ok: true, links: after.length }))
    return 0
  }
  const broken = brokenLinks(before, shapes)
  for (const link of broken) console.error(`${link.rust} and ${link.screen} no longer share: ${link.keys.join(", ")} (lost in ${link.lost})`)
  console.log(JSON.stringify({ ok: !broken.length, check: "reply-key-links", links: before.length, broken: broken.length }))
  return broken.length ? 1 : 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2))
