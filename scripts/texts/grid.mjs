// The table of languages in docs/LANGUAGES.md. Counted from the texts at every build, so it cannot fall behind.
import { SOURCE_TAG, readState, readTexts } from "./store.mjs"

const count = (number) => number.toLocaleString("en-US")

function row(language, english) {
  const keys = Object.keys(english)
  const texts = readTexts(language.tag)
  const { pending, native } = readState(language.tag)
  const done = keys.filter((key) => texts[key] !== undefined && !(key in pending)).length
  const spoken = keys.filter((key) => key in native && texts[key] !== undefined).length
  // Rounded down: 100% means nothing is missing.
  const share = Math.floor((100 * done) / keys.length)
  return `| ${[
    language.englishName,
    language.endonym,
    `\`${language.tag}\``,
    `${count(done)} (${share}%)`,
    language.tag === SOURCE_TAG ? "source" : count(spoken),
    language.draft ? "Draft" : "In the app",
  ].join(" | ")} |`
}

export function grid(languages, english) {
  const drafts = languages.filter(({ draft }) => draft).length
  const inOrder = [...languages].sort((left, right) => Boolean(left.draft) - Boolean(right.draft)
    || (left.englishName < right.englishName ? -1 : 1))
  return `<!-- Written by \`node scripts/texts/texts.mjs build\`. Do not edit by hand. -->

# Languages

The interface has ${count(Object.keys(english).length)} texts. ${languages.length - drafts} languages can be picked in the app${drafts ? ` and ${drafts} are drafts` : ""}.

- **Translated**: texts that match the current English.
- **By speakers**: texts written or corrected by a person who speaks the language. All the others are machine translations that no speaker has confirmed.
- **Draft**: not in the app yet. The files are here so that people who speak the language can read and correct them.

To correct a text, see [Translations](../CONTRIBUTING.md#translations) in the contributing guide.

| Language | Own name | Tag | Translated | By speakers | Status |
| --- | --- | --- | ---: | ---: | --- |
${inOrder.map((language) => row(language, english)).join("\n")}
`
}
