#!/usr/bin/env node
// The one door to every text of the interface, in every language.
// `node scripts/texts/texts.mjs` alone prints what it can do.
import fs from "node:fs"
import path from "node:path"
import { build } from "./build.mjs"
import { placeholdersOf, pluralCategoriesOf, problemsOf } from "./rules.mjs"
import {
  ROOT, SOURCE_TAG, areaOf, hashOf, languageFolder, readCatalog, readGlossary, readJson, readNotes, readSource,
  readState, readTexts, writeCatalog, writeNotes, writeSource, writeState, writeTexts,
} from "./store.mjs"
import { translateWithClaude } from "./translate.mjs"

const HELP = `Texts of the interface: lib/localization/texts/<language>/*.json

  set <key> "English"              add or change a text; every language is told
  fix <language> <key> "text"      correct one translation  [--native <who>]
  remove <key> [<key>...]          remove a text from every language
  rename <key> <new key>           keep the translations, change the key
  note <key> "hint" [--max <n>]    a hint for translators, a character limit

  status                           what each language still owes
  translate [<language>...]        translate what is owed, with the Claude app on this computer
  todo <language> [--file <f>]     the same work as a file, for anyone else
  apply <language> <file>          take that file back

  add-language <tag>               a new language, as a draft  [--name "..."] [--script <s>] [--match a,b]
  ship <language>                  a finished draft joins the language list
  credit <language> <who> <key>... texts a speaker wrote; machines never touch them (* at the end matches)

  sync                             notice English changed by hand
  build                            write the generated files again
  check                            what the tests ask: complete, correct, built

A plural text is JSON: '{"one":"{count} file","other":"{count} files"}'`

class UserError extends Error {}
const fail = (message) => { throw new UserError(message) }

const catalog = readCatalog()
const languageOf = (tag) => catalog.languages.find((language) => language.tag === tag)
  ?? fail(`unknown language: ${tag}. Known: ${catalog.languages.map((language) => language.tag).join(" ")}`)
const others = () => catalog.languages.filter(({ tag }) => tag !== SOURCE_TAG)
const parseText = (value) => {
  if (!value?.trim()) fail("the text is empty")
  if (!value.trim().startsWith("{\"")) return value
  try { return JSON.parse(value) } catch { return fail("a plural text must be valid JSON") }
}
const limits = (tag, key, notes) => ({
  formattingLocale: languageOf(tag).formattingLocale,
  maxChars: key.startsWith("language.name.") ? 40 : notes[key]?.maxChars,
})

/** Puts a new English text next to its family instead of at the end of the file. */
function insert(texts, key, text) {
  if (key in texts) return { ...texts, [key]: text }
  const family = key.slice(0, key.lastIndexOf(".") + 1)
  const keys = Object.keys(texts)
  const after = keys.findLastIndex((candidate) => candidate.startsWith(family) && areaOf(candidate) === areaOf(key))
  const entries = Object.entries(texts)
  entries.splice(after < 0 ? entries.length : after + 1, 0, [key, text])
  return Object.fromEntries(entries)
}

/** Records English edits, wherever they were made, against every language. */
function sync() {
  const english = readTexts(SOURCE_TAG)
  const source = readSource()
  const changed = Object.keys(english).filter((key) => source[key] !== undefined && source[key] !== hashOf(english[key]))
  const gone = Object.keys(source).filter((key) => !(key in english))
  const added = Object.keys(english).filter((key) => source[key] === undefined)
  for (const { tag } of others()) {
    const texts = readTexts(tag)
    const state = readState(tag)
    for (const key of changed) if (key in texts) state.pending[key] = "English changed"
    for (const key of gone) { delete state.pending[key]; delete state.native[key]; delete texts[key] }
    writeTexts(tag, texts, Object.keys(english))
    writeState(tag, state)
  }
  if (changed.length + gone.length + added.length) writeSource(english)
  return { changed, gone, added }
}

/** Texts a language owes: never translated, or translated from an older English. */
function owed(tag, english = readTexts(SOURCE_TAG)) {
  const texts = readTexts(tag)
  const { pending } = readState(tag)
  return Object.keys(english).filter((key) => texts[key] === undefined || key in pending)
}

function apply(tag, answers, { native } = {}) {
  const english = readTexts(SOURCE_TAG)
  const notes = readNotes()
  const texts = readTexts(tag)
  const state = readState(tag)
  const refused = []
  let accepted = 0
  for (const [key, answer] of Object.entries(answers)) {
    // One spelling of an accented letter, so that searching a text finds it.
    const text = JSON.parse(JSON.stringify(answer).normalize("NFC"))
    if (!(key in english)) { refused.push([key, "no such text"]); continue }
    if (!native && state.native[key]) { refused.push([key, `written by ${state.native[key]}, ask them`]); continue }
    const problems = problemsOf(english[key], text, limits(tag, key, notes))
    if (problems.length) { refused.push([key, problems.join("; ")]); continue }
    texts[key] = text
    delete state.pending[key]
    if (native) state.native[key] = native
    accepted += 1
  }
  writeTexts(tag, texts, Object.keys(english))
  writeState(tag, state)
  return { accepted, refused }
}

const report = ({ accepted, refused }, tag) => {
  console.log(`${tag}: ${accepted} saved${refused.length ? `, ${refused.length} refused` : ""}`)
  for (const [key, why] of refused) console.log(`  ${key}: ${why}`)
}

function work(tag) {
  const english = readTexts(SOURCE_TAG)
  const notes = readNotes()
  const texts = readTexts(tag)
  const { native } = readState(tag)
  const language = languageOf(tag)
  return {
    language: { tag, englishName: language.englishName, endonym: language.endonym, plurals: pluralCategoriesOf(language.formattingLocale) },
    glossary: readGlossary(tag),
    texts: owed(tag, english).filter((key) => !native[key]).map((key) => ({
      key,
      english: english[key],
      ...(texts[key] !== undefined ? { current: texts[key] } : {}),
      ...(notes[key]?.note ? { note: notes[key].note } : {}),
      ...(notes[key]?.maxChars ? { maxChars: notes[key].maxChars } : {}),
      ...(placeholdersOf(english[key]).length ? { placeholders: placeholdersOf(english[key]) } : {}),
    })),
  }
}

function check() {
  const problems = []
  const english = readTexts(SOURCE_TAG)
  const notes = readNotes()
  const source = readSource()
  const drifted = Object.keys(english).filter((key) => source[key] !== hashOf(english[key]))
  if (drifted.length || Object.keys(source).length !== Object.keys(english).length) {
    problems.push(`English changed by hand (${drifted.slice(0, 5).join(", ") || "a text was removed"}): run \`node scripts/texts/texts.mjs sync\``)
  }
  for (const key of Object.keys(notes)) if (!(key in english)) problems.push(`notes.json: ${key} is not a text`)
  for (const { tag, script, draft, direction } of catalog.languages) {
    if (!catalog.scripts[script]) problems.push(`${tag}: no font list for the script "${script}"`)
    if (!["ltr", "rtl"].includes(direction)) problems.push(`${tag}: direction must be ltr or rtl`)
    const texts = readTexts(tag)
    const { pending, native } = readState(tag)
    for (const key of Object.keys(texts)) if (!(key in english)) problems.push(`${tag} ${key}: not a text any more`)
    if (!draft) for (const key of Object.keys(pending)) problems.push(`${tag} ${key}: ${native[key] ? `written by ${native[key]}, ` : ""}waits for a translation of the new English`)
    for (const key of Object.keys(english)) {
      // A draft may be unfinished, but what it already says must be right.
      if (draft && (texts[key] === undefined || key in pending)) continue
      for (const problem of problemsOf(english[key], texts[key], limits(tag, key, notes))) problems.push(`${tag} ${key}: ${problem}`)
    }
  }
  return problems
}

/** What the platform's own language data says about a tag, so nobody has to look it up. */
function describe(tag) {
  let locale
  try { locale = new Intl.Locale(tag) } catch { return fail(`${tag} is not a language tag`) }
  if (locale.toString() !== tag) fail(`write the tag as ${locale.toString()}`)
  if (!Intl.PluralRules.supportedLocalesOf(tag).length) fail(`${tag}: this Node has no language data for it`)
  const full = locale.maximize()
  const name = (inside) => new Intl.DisplayNames([inside], { type: "language", languageDisplay: "standard" }).of(tag)
  const own = name(tag)
  return {
    englishName: name("en"),
    // Georgian has capitals nobody starts a word with.
    endonym: full.script === "Geor" ? own : own.charAt(0).toLocaleUpperCase(tag) + own.slice(1),
    direction: locale.getTextInfo().direction,
    script: catalog.isoScripts[full.script] ?? null,
    isoScript: full.script,
  }
}

const args = process.argv.slice(2)
const option = (name) => {
  const at = args.indexOf(`--${name}`)
  return at < 0 ? undefined : args.splice(at, 2)[1]
}
const options = Object.fromEntries(["native", "file", "name", "script", "match", "max", "model", "root"].map((name) => [name, option(name)]))
const [command, ...rest] = args

const commands = {
  set() {
    const [key, value] = rest
    if (!/^[a-zA-Z][\w-]*(\.[\w-]+)+$/.test(key ?? "")) fail("a key looks like studio.chat.send")
    sync()
    writeTexts(SOURCE_TAG, insert(readTexts(SOURCE_TAG), key, parseText(value)))
    sync()
    console.log(`${key} saved. ${others().filter(({ draft }) => !draft).length} languages owe it: node scripts/texts/texts.mjs translate`)
  },
  fix() {
    const [tag, key, value] = rest
    if (tag === SOURCE_TAG) fail("English is changed with `set`")
    languageOf(tag)
    report(apply(tag, { [key]: parseText(value) }, { native: options.native }), tag)
  },
  remove() {
    const english = readTexts(SOURCE_TAG)
    const notes = readNotes()
    for (const key of rest) {
      if (!(key in english)) fail(`no such text: ${key}`)
      delete english[key]
      delete notes[key]
    }
    writeTexts(SOURCE_TAG, english)
    writeNotes(notes)
    sync()
    console.log(`${rest.length} removed from every language`)
  },
  rename() {
    const [from, to] = rest
    // Before the new hashes are written: another English text changed by hand is owed again, not forgotten.
    sync()
    const english = readTexts(SOURCE_TAG)
    if (!(from in english)) fail(`no such text: ${from}`)
    if (to in english) fail(`${to} already exists`)
    const moved = insert(english, to, english[from])
    delete moved[from]
    writeTexts(SOURCE_TAG, moved)
    for (const { tag } of others()) {
      const texts = readTexts(tag)
      const state = readState(tag)
      for (const record of [texts, state.pending, state.native]) {
        if (from in record) { record[to] = record[from]; delete record[from] }
      }
      writeTexts(tag, texts, Object.keys(moved))
      writeState(tag, state)
    }
    const notes = readNotes()
    if (notes[from]) { notes[to] = notes[from]; delete notes[from]; writeNotes(notes) }
    writeSource(moved)
    console.log(`${from} is now ${to}; the code still has to use the new key`)
  },
  note() {
    const [key, hint] = rest
    if (!(key in readTexts(SOURCE_TAG))) fail(`no such text: ${key}`)
    const notes = readNotes()
    notes[key] = { ...notes[key], ...(hint ? { note: hint } : {}), ...(options.max ? { maxChars: Number(options.max) } : {}) }
    writeNotes(notes)
  },
  status() {
    const english = readTexts(SOURCE_TAG)
    const total = Object.keys(english).length
    console.log(`${total} texts, ${catalog.languages.length} languages`)
    for (const { tag, endonym, draft } of others()) {
      const missing = owed(tag, english).length
      const { native } = readState(tag)
      const speakers = Object.keys(native).length
      console.log(`${tag.padEnd(8)} ${missing ? `${missing} to translate (${Math.floor((100 * (total - missing)) / total)}% done)` : "complete"}${speakers ? `, ${speakers} by speakers` : ""}${draft ? ", draft" : ""}  ${endonym}`)
    }
  },
  async translate() {
    sync()
    const tags = rest.length ? rest : others().map(({ tag }) => tag)
    tags.forEach(languageOf)
    const failed = await translateWithClaude(tags, work, (tag, answers) => {
      const result = apply(tag, answers)
      report(result, tag)
      return result
    }, options)
    build()
    if (failed.length) fail(`not finished: ${failed.join(" ")}. Run the same command again to continue.`)
  },
  todo() {
    const [tag] = rest
    languageOf(tag)
    sync()
    const file = path.resolve(options.file ?? `${tag}.todo.json`)
    const job = work(tag)
    fs.writeFileSync(file, `${JSON.stringify(job, null, 2)}\n`)
    console.log(`${job.texts.length} texts in ${file}\nAnswer with {"<key>": "<translation>"}, then: node scripts/texts/texts.mjs apply ${tag} <file>`)
  },
  apply() {
    const [tag, file] = rest
    languageOf(tag)
    const result = apply(tag, readJson(path.resolve(file)), { native: options.native })
    report(result, tag)
    build()
    if (result.refused.length) process.exitCode = 1
  },
  "add-language"() {
    const [tag] = rest
    if (catalog.languages.some((language) => language.tag === tag)) fail(`${tag} is already here`)
    const known = describe(tag ?? "")
    const script = options.script ?? known.script
    if (!catalog.scripts[script]) fail(`no font list for the script ${known.isoScript}: add it to "scripts" and "isoScripts" in lib/localization/texts/languages.json`)
    const match = options.match?.split(",").map((prefix) => prefix.trim()).filter(Boolean)
    catalog.languages.push({
      tag,
      englishName: known.englishName,
      endonym: options.name ?? known.endonym,
      direction: known.direction,
      script,
      formattingLocale: tag,
      ...(match?.length ? { match } : {}),
      draft: true,
    })
    writeCatalog(catalog)
    writeTexts(tag, {})
    console.log(`${tag}: ${options.name ?? known.endonym} (${known.englishName}), ${known.direction}, ${script}, plurals ${pluralCategoriesOf(tag).join("/")}
Folder: ${path.relative(ROOT, languageFolder(tag))}
Next: node scripts/texts/texts.mjs translate ${tag} && node scripts/texts/texts.mjs ship ${tag}`)
  },
  ship() {
    const [tag] = rest
    const language = languageOf(tag)
    const missing = owed(tag)
    if (missing.length) fail(`${tag} still owes ${missing.length} texts`)
    delete language.draft
    writeCatalog(catalog)
    build()
    console.log(`${language.endonym} is in the language list`)
  },
  credit() {
    const [tag, who, ...patterns] = rest
    languageOf(tag)
    if (!who || !patterns.length) fail("credit <language> <who> <key>...")
    const texts = readTexts(tag)
    const state = readState(tag)
    const keys = Object.keys(texts).filter((key) => patterns.some((pattern) => (pattern.endsWith("*") ? key.startsWith(pattern.slice(0, -1)) : key === pattern)))
    if (!keys.length) fail("no text matches")
    for (const key of keys) state.native[key] = who
    writeState(tag, state)
    console.log(`${tag}: ${keys.length} texts by ${who}`)
  },
  sync() {
    const { changed, gone, added } = sync()
    console.log(`English: ${added.length} new, ${changed.length} changed, ${gone.length} removed`)
  },
  build() {},
  check() {
    const problems = check()
    const stale = build()
    for (const file of stale) problems.push(`${file} was out of date; it is written again, commit it`)
    if (!problems.length) {
      const shipped = catalog.languages.filter(({ draft }) => !draft).length
      console.log(`${shipped} languages, ${Object.keys(readTexts(SOURCE_TAG)).length} texts, 0 problems`)
      return
    }
    for (const problem of problems.slice(0, 200)) console.log(problem)
    fail(`${problems.length} problems`)
  },
}

try {
  if (!commands[command]) {
    console.log(HELP)
    if (command && command !== "help") process.exitCode = 1
  } else {
    await commands[command]()
    if (["set", "fix", "remove", "rename", "sync", "build"].includes(command)) {
      for (const file of build()) console.log(`written ${file}`)
    }
  }
} catch (error) {
  if (!(error instanceof UserError)) throw error
  console.error(error.message)
  process.exitCode = 1
}
