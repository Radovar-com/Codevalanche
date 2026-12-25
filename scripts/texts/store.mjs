// The texts on disk. Every other file here works through this one.
import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"

// Another copy of the repository: `texts.mjs --root <folder> <command>`.
const at = process.argv[1]?.endsWith("texts.mjs") ? process.argv.indexOf("--root") : -1
export const ROOT = path.resolve(at < 0 ? path.join(import.meta.dirname, "../..") : process.argv[at + 1])
const TEXTS = path.join(ROOT, "lib/localization/texts")
const LANGUAGES = path.join(TEXTS, "languages.json")
const SOURCE = path.join(TEXTS, "source-hashes.json")
export const AREAS = ["app", "settings", "studio", "projects", "desktop"]
export const SOURCE_TAG = "en"

const PROJECTS = /^studio\.(coordinator|mission|missions|project|projects|projectSettings|projectCommands|hub|boards|recipes|automation|automations|team)\b/

/** Which file a text lives in. Decided by its key alone, so nobody has to choose. */
export function areaOf(key) {
  if (key.startsWith("desktop.")) return "desktop"
  if (key.startsWith("settings.")) return "settings"
  if (PROJECTS.test(key)) return "projects"
  return key.startsWith("studio.") ? "studio" : "app"
}

export const readJson = (file, missing) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"))
  } catch (error) {
    if (error.code === "ENOENT" && missing !== undefined) return missing
    throw new Error(`${path.relative(ROOT, file)}: ${error.message}`)
  }
}

/** Writes only what changed, so a run without changes leaves no trace. */
export function writeText(file, text) {
  if (fs.existsSync(file) && fs.readFileSync(file, "utf8").replaceAll("\r\n", "\n") === text) return false
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return true
}

export const writeJson = (file, value) => writeText(file, `${JSON.stringify(value, null, 2)}\n`)

export const readCatalog = () => readJson(LANGUAGES)
export const writeCatalog = (catalog) => writeJson(LANGUAGES, {
  ...catalog,
  languages: [...catalog.languages].sort((left, right) => (left.tag < right.tag ? -1 : 1)),
})
export const readNotes = () => readJson(path.join(TEXTS, "notes.json"), {})
export const writeNotes = (notes) => writeJson(path.join(TEXTS, "notes.json"), notes)

export const languageFolder = (tag) => path.join(TEXTS, tag)

/** All the texts of one language, by key. */
export function readTexts(tag) {
  const all = {}
  for (const area of AREAS) Object.assign(all, readJson(path.join(TEXTS, tag, `${area}.json`), {}))
  return all
}

/** Written in the order of the English files: a diff then shows only what changed. */
export function writeTexts(tag, texts, order = Object.keys(texts)) {
  const areas = Object.fromEntries(AREAS.map((area) => [area, {}]))
  for (const key of order) if (texts[key] !== undefined) areas[areaOf(key)][key] = texts[key]
  for (const area of AREAS) writeJson(path.join(TEXTS, tag, `${area}.json`), areas[area])
}

/**
 * What is not ordinary about a language: `pending` texts whose English is newer
 * than the translation, and `native` texts written by a person who speaks it.
 * The file exists only while there is something to say.
 */
export function readState(tag) {
  const state = readJson(path.join(TEXTS, tag, "state.json"), {})
  return { pending: state.pending ?? {}, native: state.native ?? {} }
}

export function writeState(tag, { pending, native }) {
  const file = path.join(TEXTS, tag, "state.json")
  const sorted = (value) => Object.fromEntries(Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1)))
  const state = {
    ...(Object.keys(pending).length ? { pending: sorted(pending) } : {}),
    ...(Object.keys(native).length ? { native: sorted(native) } : {}),
  }
  if (Object.keys(state).length) writeJson(file, state)
  else if (fs.existsSync(file)) fs.rmSync(file)
}

export const readGlossary = (tag) => {
  const file = path.join(TEXTS, tag, "glossary.md")
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
}

/** The English each translation was made from. A hand edit of English shows up as a difference here. */
export const hashOf = (text) => createHash("sha256").update(JSON.stringify(text)).digest("hex").slice(0, 8)
export const readSource = () => readJson(SOURCE, {})
export const writeSource = (texts) => writeJson(SOURCE, Object.fromEntries(Object.entries(texts).map(([key, text]) => [key, hashOf(text)])))
