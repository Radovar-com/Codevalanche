# Codevalanche Super Regression

**One command. One report. Run it before every release.**

```bash
npm run superreg
```

That is the whole thing. It takes a few minutes, prints **GO** or **NO-GO**, and
writes a report you can open in a browser.

---

## What you see

At the end of the run:

```
================================================================
GO — 0 new failure(s), 385 known-red, 4 vacuous

  caveat: 4 file(s) exited 0 without asserting anything
  caveat: 385 known-red file(s) carried by the baseline

report: scratchpad/super-regression/super-regression.md
        scratchpad/super-regression/super-regression.json
        scratchpad/super-regression/super-regression.html
```

Open `scratchpad/super-regression/super-regression.html` in a browser. It is a
single self-contained file — no internet needed, safe to email or attach to a
ticket.

**GO** means: nothing broke that was not already broken.
**NO-GO** means: something broke. The report names it.

---

## What to do when it says NO-GO

Do not read the whole report. Read the **First defect** section at the top. It
tells you three things:

- **File** — which file
- **Assertion** — which check failed, in words
- **Why it counts** — usually "this is not in the baseline, so it appeared
  since the baseline was cut"

That is the thing to fix, or the thing to hand to whoever owns it. You do not
need to understand the other 1115 files.

If the run cannot even start, it exits with code 2 and prints one line saying
what it could not do. That is a broken environment, not a broken product.

---

## The words in the report

| Word | Means |
|---|---|
| **pass** | Ran, and everything passed. |
| **fail** | Ran, and something failed. |
| **skipped-unavailable** | Could not run — no phone or provider. **Never counted as a pass.** |
| **not-requested** | You did not ask for this level in this mode. |
| **vacuous** | Exited successfully **having checked nothing** — e.g. a Windows-only file on a Mac. Counted separately, because "no answer" is not "good answer". |
| **known-red** | Was already failing when the baseline was cut. Reported every run so it cannot be forgotten, but does not block. |

---

## Ways to run it

| Command | What it does | Costs money? |
|---|---|---|
| `npm run superreg` | Unit, contract and regression tests. No models. | No |
| `npm run superreg:live` | The above, browser checks, and a few real Claude and Codex calls. | **Yes, a little** |
| `npm run superreg:mobile` | Phone/desktop checks. Says so honestly when no device is connected. | No |

---

## The levels

Every test in the repository belongs to exactly one level. A level answers
*"what does this test need in order to tell the truth?"* — not *"what does it
cover"*.

- **fast** — pure logic. No build, no network, no device.
- **contract** — do two surfaces still agree with each other.
- **regression** — the release gate. Provably includes all of *fast* and
  *contract* plus every security-critical test. The run computes this; it is
  not a promise in a comment.
- **playwright** — browser E2E against the development server.
- **live-provider** — spends real model budget. Only ever when you ask.
- **mobile** — needs a phone or simulator.

---

## Why you can trust the number

Three things are enforced by the code, not by discipline:

1. **No test can hide.** Every test file must be classified by a rule in
   `manifest/classification.rules.json`. A file matching no rule does not get a
   default — the run **refuses to start**. This is what stopped 504 test files
   from silently never running.

2. **Nothing green is invented.** A level that could not run says
   `skipped-unavailable`. There is no flag that turns a missing device into a
   pass.

3. **Nothing is estimated.** In the parity tables, `N/A` means the tool did not
   report that number. Codex reports no cost and no API time, so those are
   `N/A` — never a guess derived from something else.

4. **GO needs positive evidence, not just an absence of bad news.** A requested
   level that did not actually pass blocks the run. An independent review found
   shipped paths that printed GO having executed nothing at all, including a
   mistyped `--level` and `superreg:mobile` with no simulator. Both now say
   NO-GO.

5. **Classification is not execution.** 1087 files are wired and **29 are not**:
   the pre-existing Playwright specs, which nothing in this system runs. They
   are marked `quarantined`, excluded from "rescued from dark", and printed as a
   caveat on every run — rather than counted as coverage nobody has.

---

## Files

| Path | What it is |
|---|---|
| `scripts/super-regression/run.mjs` | The one command. |
| `scripts/super-regression/lib/` | Manifest, census adapter, executor, report. |
| `tests/super-regression/parity/` | Claude and Codex measurement lanes. |
| `manifest/classification.rules.json` | Which level each test belongs to, and why. |
| `manifest/baseline.known-red.json` | What was already failing. Regenerate deliberately. |
| `scratchpad/super-regression/` | Generated. Not committed. |

---

## Known defects this system reports (and does not paper over)

**FINDING-001 — the repository's own dark-test ratchet cannot run.**
`scripts/r300-gate-census.mjs:941` writes ~100 KB of JSON to stdout and then
calls `process.exit()` at `:1082`. On a pipe that write is asynchronous, so the
process dies mid-write and the reader receives exactly 65536 bytes of
valid-looking, truncated JSON. `scripts/r300-dark-baseline.mjs` reads it over a
pipe, so `JSON.parse` throws, so `tests/codevalanche-dark-test-ratchet.test.mts`
fails — which means **the guard against new dark tests has been unable to run**.
That is very likely how the dark set was able to grow unnoticed.

This system reads the census through a file instead, so it is unaffected. It
deliberately does **not** patch the product script: a fix there belongs in its
own commit with its own review, and until then the report should keep saying
this out loud.

**FINDING-002 — `npm test` is red at the canonical commit.** Real failures, not
environment noise. Example: `tests/ai-provider-model-descriptors.test.mts`
imports `CODEVALANCHE_CHAT_MODEL_BOOTSTRAP_FALLBACK` from
`app/studio/_components/codevalancheStudioModelPickerCatalog.ts`, and that export
does not exist.

**FINDING-005 — `tests/shared/codevalanche-workspace-ledger.test.mts` is flaky between two
different failures.** On one run it times out; on the next it fails an assertion
named *"bounded JSON ledger paths stay in internal metadata and reject
traversal"*. Both outcomes are pre-existing at the canonical commit — this branch
does not touch product source. It matters more than an ordinary flake because
the assertion is about **path traversal**: a security property that is currently
sometimes checked and sometimes not. It is the reason a clean run of this suite
reports NO-GO today, and that NO-GO is correct.

**FINDING-004 — nothing catches fail-open on the companion bridge.** The red/green
drill turns the bridge's model-choice validation from fail-closed to fail-open
(`desktop/bridge/policy.mjs`: `{ok:false,"model_choice_invalid"}` becomes
`{ok:true}`) and **no test notices** — not `companion-run-start`, not
`bridge.test.mjs`, not `mobile-bridge-runtime`, not `mobile-tunnel-host`. That is
a coverage gap on a network-reachable authorization surface. Reproduce with
`node scripts/super-regression/drill.mjs --only=approval`.

**FINDING-003 — results depend on build order.** Some tests need a Rust binary
that a *different* test happens to build. `tests/updates/codevalanche-desktop-update-download.test.mts`
scores 2/14 on a cold tree and 14/14 after a sibling has run, with no code
change. Any file like this needs its own build preflight; until then, a number
from a warm tree is not the same number as a number from a cold one.
