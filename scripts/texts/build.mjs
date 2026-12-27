// Everything that other parts of the app need in their own shape is written
// from the texts. Nothing generated here is edited by hand.
import path from "node:path"
import { grid } from "./grid.mjs"
import { ROOT, SOURCE_TAG, readCatalog, readTexts, writeJson, writeText } from "./store.mjs"

const LOADED_AREAS = ["app", "settings", "studio", "projects"]
const WORKTREE = ["waitingBuild", "waitedTooLong", "commandNotStarted", "setupFailed", "setupInterrupted",
  "startedWithoutSetup", "submodulesMissing", "lfsPointers", "littleSpace", "copyFailed"]
const NOTIFICATIONS = ["approval", "question", "finished", "failure"]
// The system dialogs say what the Studio says for the same thing.
const DIALOG = {
  chooseFolder: "studio.onboarding.project.chooseFolder",
  addFolder: "studio.core.addFolder",
  addFiles: "studio.core.addPhotosFiles",
  supportedFiles: "studio.core.dialogSupportedFiles",
  allFiles: "studio.core.dialogAllFiles",
}
const BANNER = "// Written by `node scripts/texts/texts.mjs build` from lib/localization/texts/languages.json.\n"

export function build() {
  const written = []
  const save = (file, value) => {
    const target = path.join(ROOT, file)
    if (typeof value === "string" ? writeText(target, value) : writeJson(target, value)) written.push(file)
  }
  const { scripts, languages } = readCatalog()
  // A draft language exists only for the people translating it.
  const shipped = languages.filter((language) => !language.draft)
  const english = readTexts(SOURCE_TAG)
  save("docs/LANGUAGES.md", grid(languages, english))
  const byTag = new Map(shipped.map(({ tag }) => [tag, readTexts(tag)]))
  // A text not translated yet reads in English everywhere, native windows included.
  const text = (tag, key) => byTag.get(tag)[key] ?? english[key]
  const section = (tag, prefix) => Object.fromEntries(Object.keys(english)
    .filter((key) => key.startsWith(prefix))
    .map((key) => [key.slice(prefix.length), text(tag, key)]))
  const perLanguage = (read) => Object.fromEntries(shipped.map(({ tag }) => [tag, read(tag)]))

  const definitions = Object.fromEntries(shipped.map((language) => [language.tag, {
    tag: language.tag,
    englishName: language.englishName,
    endonym: language.endonym,
    direction: language.direction,
    script: language.script,
    formattingLocale: language.formattingLocale,
    match: language.match ?? [language.tag],
  }]))
  const used = [...new Set(shipped.map(({ script }) => script))].sort()
  save("lib/localization/generated/languages.ts", `${BANNER}
export const GENERATED_LANGUAGE_TAGS = ${JSON.stringify(shipped.map(({ tag }) => tag), null, 2)} as const

export const GENERATED_LANGUAGES = ${JSON.stringify(definitions, null, 2)} as const

export const GENERATED_FONT_STACKS = ${JSON.stringify(Object.fromEntries(used.map((script) => [script, scripts[script]])), null, 2)} as const
`)
  save("lib/localization/generated/loaders.ts", `${BANNER}
// One download per language, fetched when somebody picks it. English is built in.
export const GENERATED_LANGUAGE_LOADERS = {
${shipped.filter(({ tag }) => tag !== SOURCE_TAG).map(({ tag }) => `  ${JSON.stringify(tag)}: () => Promise.all([
${LOADED_AREAS.map((area) => `    import("../texts/${tag}/${area}.json", { with: { type: "json" } }),`).join("\n")}
  ]).then((parts) => parts.map((part) => part.default)),`).join("\n")}
}
`)
  save("web-remote/texts.generated.json", perLanguage((tag) => Object.fromEntries(Object.keys(english)
    .filter((key) => key.startsWith("webRemote."))
    .map((key) => [key, text(tag, key)]))))
  save("lib/localization/codevalancheStudioMessageContractCopy.json", perLanguage((tag) => text(tag, "desktop.contract.incompatible")))
  save("lib/desktop/codevalancheDesktopDialogCopy.json", perLanguage((tag) => Object.fromEntries(
    Object.entries(DIALOG).map(([name, key]) => [name, text(tag, key)]))))
  save("lib/desktop/terminal/messages.json", perLanguage((tag) => section(tag, "desktop.terminal.")))
  save("lib/desktop/codevalancheDesktopNotificationCopy.json", perLanguage((tag) => Object.fromEntries(NOTIFICATIONS
    .map((event) => [event, {
      title: text(tag, `studio.phoneNotification.${event}.title`),
      body: text(tag, `studio.phoneNotification.${event}.body`),
    }]))))
  save("desktop/src-tauri/src/native_composition/missions_worktree_messages.json",
    perLanguage((tag) => WORKTREE.map((name) => text(tag, `desktop.worktree.${name}`))))
  // English first: it is the one the shell falls back to. The marks that
  // isolate Latin names are escaped, because rustc refuses them raw.
  const literal = (value) => JSON.stringify(value).replace(/[\u202a-\u202e\u2066-\u2069]/gu,
    (mark) => `\\u{${mark.codePointAt(0).toString(16)}}`)
  const words = (tag, type, prefix) => `${type} {\n${Object.entries(section(tag, prefix))
    .map(([name, value]) => `            ${name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`)}: ${literal(value)},`).join("\n")}\n        }`
  save("lib/localization/generated/native_words.rs", `// Written by texts.mjs build from texts/<language>/desktop.json.
&[
${[...shipped].sort((a, b) => (b.tag === SOURCE_TAG) - (a.tag === SOURCE_TAG)).map(({ tag, direction, match }) => `    Entry {
        tag: ${literal(tag)},
        answers_to: &[${(match ?? [tag]).map((prefix) => literal(prefix.toLowerCase())).join(", ")}],
        html: ${literal(`<html lang="${tag}"${direction === "rtl" ? ' dir="rtl"' : ""}>`)},
        stopped: ${words(tag, "StoppedWords", "desktop.stopped.")},
        fatal: ${words(tag, "FatalWords", "desktop.fatal.")},
        tray: ${words(tag, "TrayWords", "desktop.tray.")},
    },`).join("\n")}
]
`)
  const rust = (tags) => `// Written by texts.mjs build from texts/languages.json.\n&[${tags.map((tag) => JSON.stringify(tag)).join(", ")}]\n`
  const tags = shipped.map(({ tag }) => tag)
  save("lib/localization/generated/ui_locales.rs", rust(tags))
  save("lib/localization/generated/ui_locale_choices.rs", rust(["system", ...tags]))
  return written
}
