# Contributing to Codevalanche

Thank you for helping. Bug reports, fixes, translations and documentation are
all welcome.

## Before you start

- For anything bigger than a small fix, open an issue first and describe what
  you want to change, so we can agree on the approach before you write code.
- Security problems go to [SECURITY.md](SECURITY.md), never to public issues.
- By contributing you agree that your contribution is licensed under the
  Apache License 2.0, like the rest of the project (no separate agreement to
  sign). Add a `Signed-off-by:` line to each commit (`git commit -s`) to
  certify the [Developer Certificate of Origin](https://developercertificate.org/).

## Setup

Node.js 24.24.0 (see `.node-version`), npm 11.21, Rust stable. Then:

```
npm ci
npm run dev
```

## Translations

No build is needed for a text-only change.

- Every text lives in [`lib/localization/texts/`](lib/localization/texts/), one
  folder per language: `ko/studio.json` holds the Korean of `en/studio.json`,
  `de/settings.json` the German of `en/settings.json`. English is the source.
- Change only the text on the right-hand side. Keep the keys, and anything in
  braces such as `{count}`, as they are. Words to keep consistent are in the
  language's `glossary.md`.
- Then run `node scripts/texts/texts.mjs build` and
  `node scripts/texts/texts.mjs check`. The first updates the files other parts
  of the app read, the second tells you in one second what is missing or
  broken. The same command alone lists what else it can do: change one text,
  see how far each language is, start a new language.
- A new language needs no code: `node scripts/texts/texts.mjs add-language pl`
  creates its folder, and it appears in the app once it is complete.
- [docs/LANGUAGES.md](docs/LANGUAGES.md) shows how far each language is. Drafts are
  machine translations nobody has confirmed: reading one of them helps the most.
- Say in the pull request which language you are a native speaker of. Small
  pull requests are welcome, even a few strings.
- To avoid two people doing the same work, claim a language in the
  [translation issues](https://github.com/Radovar-com/Codevalanche/issues?q=is%3Aissue+is%3Aopen+label%3Atranslation).
  A language the app does not have yet starts there too.

## Rules for a pull request

1. **Every change comes with a test** that covers the new behavior, and you
   ran it. Run the tests affected by your change with
   `npm run verifica:schimbarea` (add `--lista` to see what it selects).
2. **Keep the app faithful.** Codevalanche shows what Claude Code, Codex and
   the other tools do. It must not rewrite, block or fake their output.
3. **No hard-coded text.** Every user-visible string goes through
   localization (`lib/localization/texts/`). Add it with
   `node scripts/texts/texts.mjs set`; if you cannot translate, English is enough, say so in
   the PR and we will fill in the rest.
4. **Use the UI library.** New interface uses `components/ui`. If a piece is
   missing, add it to the library first.
5. **Never lose user data.** Migrations keep old on-disk formats readable and
   never sign users out.
6. **No new network connections** without saying so in the PR; they must be
   added to [PRIVACY.md](PRIVACY.md).
7. Keep pull requests small and focused, one topic each.

## Review

A maintainer reviews every pull request from people who are not committers
before it is merged. CI must be green.
