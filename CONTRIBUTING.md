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

- The text is in [`lib/localization/bundles/`](lib/localization/bundles/), one
  file per language and area. English is the source: `koStudio.ts` holds the
  Korean text of `enStudio.ts`, `deSettings.ts` the German text of
  `enSettings.ts`.
- Change only the text on the right-hand side. Keep the keys, and anything in
  braces such as `{count}`, as they are.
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
   localization (`lib/localization/bundles/`), in all 18 languages. If you
   cannot translate, add English and say so in the PR; we will fill in the rest.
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
