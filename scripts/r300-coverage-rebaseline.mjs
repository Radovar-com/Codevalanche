#!/usr/bin/env node
// R300 coverage rebaseline: every product TS/JS module, classified TWICE.
//
// Pass 1 (coarse, by directory) answers "what could conceivably be in scope".
// Pass 2 (by signal, per top-level declaration) answers "what is actually
// mechanism". The two answers differ by more than a factor of three, and the
// programme was previously reading the first one as if it were the second.
//
// WHY TWO PASSES
//
// The original tool classified by directory and filename alone. `lib/codevalanche/
// workspace/` is one directory, so its 410 files were one verdict: convert.
// That directory holds `workspaceAtomicWrite.ts` (rename + fsync + retry, pure
// mechanism) next to `workspaceSpecGlossary.ts` (banking-vocabulary rules that
// happen to persist to disk, almost pure product policy). One verdict for both
// is not a plan, it is an aggregate. Whole-directory matching is why pass 1
// reports a quarter of a million lines, and that number was being read as a
// conversion target when it is a REVIEW CEILING: the volume someone would have
// to look at, not the volume anyone would rewrite.
//
// So pass 1 keeps its name and loses its authority. Class A is now labelled
// exactly what it is -- a gross review ceiling -- and the actionable figure is
// derived in pass 2.
//
// WHY MIXED FILES ARE THE POINT
//
// A file is not a unit of responsibility. `workspaceSpecGlossary.ts` is maybe a
// fifth mechanism (read, parse, atomic write) and four fifths policy (what a
// term is, which severity it carries). Classified whole it is either swallowed
// by A -- inflating the ceiling with vocabulary tables -- or excluded by C --
// hiding real filesystem code behind a product-policy label. Neither is
// recoverable later, because both destroy the internal split.
//
// Pass 2 therefore scores each TOP-LEVEL DECLARATION separately and reports a
// mechanism SHARE per file, so a mixed file lands in class M carrying an
// estimate of the mechanism lines inside it. A vertical can then be scoped from
// the mechanism lines actually present rather than from directory membership.
//
// WHAT COUNTS AS MECHANISM (the mandate's own words, turned into signals)
//
//   Rust        = stable mechanism: filesystem, traversal, read/decode/hash/
//                 cache, search/index, diff/patch, workspace mutation, atomic
//                 write/journal/recovery, durable state/queue/event, process/
//                 runtime/sandbox/containment/update mechanism, stable
//                 enforcement.
//   TypeScript  = UI/browser, provider SDK semantics, prompt/model/product
//                 policy, and very thin composition roots.
//
// "The TypeScript incumbent is currently better" is NOT an exclusion. It is a
// statement about an implementation, and the mandate is explicit that a weak
// first Rust attempt does not settle the boundary.
//
// RE-DERIVABILITY
//
// Every rule is in this file and every input comes off disk. There are no
// per-file opinions and no hand-maintained list of blessed modules: the crate
// inventory is read from the Rust workspace's Cargo.toml files, and the record
// of verticals already AUDITED AND CUT is read by running the replacement
// ledger, not by restating its conclusions here. If the ledger cannot be run
// the tool says so loudly and marks the affected figure unverified rather than
// quietly recommending work that was already decided against.
//
// Usage:
//   node scripts/r300-coverage-rebaseline.mjs           # summary tables
//   node scripts/r300-coverage-rebaseline.mjs --files   # every file, one row
//   node scripts/r300-coverage-rebaseline.mjs --json    # machine record

import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"

const REBASELINE_VERSION = "2.0.0"

// ---------------------------------------------------------------------------
// Pass 1: the coarse rules. Unchanged in substance -- they are the ceiling.
// ---------------------------------------------------------------------------

/**
 * Ordered rules. The FIRST match wins, so the specific sits above the general.
 *
 * `test` receives a repository-relative path with forward slashes.
 */
const RULES = [
  // ---- C: hard exclusions -------------------------------------------------
  { class: "C", reason: "React/browser UI", test: (p) => /^(?:app|components)\/.*\.tsx$/u.test(p) },
  { class: "C", reason: "React/browser UI", test: (p) => /^components\//u.test(p) },
  { class: "C", reason: "browser-side hooks and stores", test: (p) => /^lib\/ui\//u.test(p) },
  { class: "C", reason: "branding and copy", test: (p) => /^lib\/branding\//u.test(p) },
  {
    class: "C",
    reason: "provider SDK semantics",
    test: (p) => /^lib\/ai\/providers\//u.test(p) || /Provider\.ts$/u.test(p),
  },
  {
    class: "C",
    reason: "prompt / model / pricing policy, changes with the market",
    test: (p) => /(?:prompt|Prompt|pricing|Pricing|catalog|Catalog|modelRegistry)/u.test(p)
      && /^lib\/(?:ai|codevalanche\/prompts)\//u.test(p),
  },

  // ---- B: retained thin adapters -----------------------------------------
  {
    class: "B",
    reason: "Next route composition root",
    test: (p) => /^app\/api\/.*\/route\.ts$/u.test(p),
  },
  {
    class: "B",
    reason: "Electron main/preload composition",
    test: (p) => /^desktop\/electron\//u.test(p),
  },

  {
    class: "C",
    reason: "Studio UI components",
    test: (p) => /^app\/(?:studio|_components)\//u.test(p),
  },
  {
    class: "C",
    reason: "product / business policy that changes with the product",
    test: (p) => /^lib\/codevalanche\/(?:templates|missions|intake|entitlements|prelaunch)\//u.test(p),
  },

  // ---- A: gross review ceiling -------------------------------------------
  {
    class: "A",
    reason: "filesystem, traversal, read/decode/hash",
    test: (p) => /(?:Inventory|Traversal|FileTree|ContainedFs|contained-fs|AtomicWrite|Journal)/u.test(p),
  },
  {
    class: "A",
    reason: "search / index / cache / parser",
    test: (p) => /(?:Search|Index|index\/|Cache|Parser|Symbols|Grep)/u.test(p),
  },
  {
    class: "A",
    reason: "diff / patch / text mechanism",
    test: (p) => /(?:Patch|Diff|patchEngine|textKernel)/u.test(p),
  },
  {
    class: "A",
    reason: "workspace mutation and recovery",
    test: (p) => /(?:Mutation|Snapshot|Recovery|Restore|Checkpoint|Transaction)/u.test(p),
  },
  {
    class: "A",
    reason: "durable state / queue / event / ledger",
    test: (p) => /(?:Durable|Queue|EventLog|Ledger|Retention|Lease)/u.test(p),
  },
  {
    class: "A",
    reason: "process / runtime / sandbox / update mechanism",
    test: (p) => /(?:Sandbox|Supervisor|Pty|Runtime|Update|Installer|Packaging|Engine)/u.test(p),
  },
  {
    class: "A",
    reason: "path / policy enforcement",
    test: (p) => /(?:PathPolicy|Policy|Authorization|Containment|Admission|Guard)/u.test(p),
  },
  {
    class: "A",
    reason: "workspace mechanism (the rest of lib/codevalanche/workspace)",
    test: (p) => /^lib\/codevalanche\/workspace\//u.test(p),
  },
  {
    class: "A",
    reason: "agent run mechanism: leases, transport, durability plumbing",
    test: (p) => /^lib\/(?:agent|codevalanche\/(?:run-os|transport|orchestration))\//u.test(p),
  },
  {
    class: "A",
    reason: "desktop host mechanism",
    test: (p) => /^lib\/desktop\//u.test(p),
  },
  {
    class: "A",
    reason: "observability and security mechanism",
    test: (p) => /^lib\/(?:observability|security)\//u.test(p),
  },

  // ---- B: what is left in lib/codevalanche is mostly session/identity seams ----
  {
    class: "B",
    reason: "session, identity and accounts seams around external auth",
    test: (p) => /^lib\/codevalanche\/(?:session|identity|accounts|authorization)\//u.test(p),
  },
  {
    class: "C",
    reason: "AI orchestration policy and provider glue",
    test: (p) => /^lib\/(?:ai|ai-usage)\//u.test(p),
  },
]

/** Anything unmatched: named so it cannot hide as a rounding error. */
const UNCLASSIFIED = { class: "U", reason: "unclassified — needs a rule or a judgement" }

// ---------------------------------------------------------------------------
// Pass 2: the signal lexicons.
// ---------------------------------------------------------------------------

/**
 * Import specifiers. An import is the strongest single signal a file emits,
 * because it is a compile-checked statement about what the file actually
 * touches -- unlike a name, which is aspirational.
 *
 * Weights are relative evidence, not percentages. `node:fs` outranks
 * `node:path` because half the product joins paths and almost none of it opens
 * file descriptors.
 *
 * `electron` is deliberately in NEITHER list: main-process Electron is host
 * mechanism and renderer-process Electron is UI, so the specifier alone
 * discriminates nothing and would only add noise.
 */
const MECHANISM_MODULES = [
  [/^node:fs(?:\/promises)?$/u, 6],
  [/^node:(?:child_process|worker_threads|cluster)$/u, 6],
  [/^node:crypto$/u, 5],
  [/^node:(?:net|tls|dgram|dns|http2)$/u, 4],
  [/^node:(?:stream|zlib|readline|v8|perf_hooks|inspector)$/u, 4],
  [/^node:(?:path|os|buffer)$/u, 3],
  // Pre-`node:` bare specifiers still exist in the older desktop code.
  [/^(?:fs|child_process|crypto|net|tls|zlib|stream)$/u, 5],
  [/^(?:path|os)$/u, 3],
  [/^(?:node-pty|chokidar|better-sqlite3|tar|yauzl|unzipper|adm-zip|extract-zip|7zip-bin)$/u, 5],
  [/^(?:fast-glob|glob|minimatch|ignore|graceful-fs|fs-extra|proper-lockfile|lru-cache|write-file-atomic)$/u, 4],
]

const POLICY_MODULES = [
  [/^react(?:-dom)?(?:\/|$)/u, 6],
  [/^react-[a-z0-9-]+/u, 5],
  [/^next(?:\/|$)/u, 4],
  [/^@radix-ui\//u, 5],
  [/^(?:lucide-react|framer-motion|motion|cmdk|sonner|recharts|vaul|embla-carousel)/u, 5],
  [/^(?:clsx|tailwind-merge|tailwindcss|class-variance-authority)/u, 4],
  [/^(?:zustand|swr|jotai|@tanstack\/)/u, 4],
  [/^(?:@monaco-editor|monaco-editor|@codemirror|codemirror|@xterm|xterm)/u, 3],
  // Provider SDKs: the semantics of somebody else's wire format, by definition
  // not a stable mechanism this programme can own.
  [/^@anthropic-ai\//u, 6],
  [/^(?:openai|groq-sdk|cohere-ai|replicate|ollama|@mistralai\/|@google\/gen|@google-cloud\/|@aws-sdk\/|@openrouter\/|@azure\/openai)/u, 6],
  [/^(?:ai$|@ai-sdk\/|@modelcontextprotocol\/)/u, 5],
]

/**
 * Call-shape signals, matched against declaration text. These are the least
 * ambiguous evidence available short of type resolution: `fs.rename(` is not a
 * word that happens to mean something else somewhere.
 */
const MECHANISM_CALLS = [
  [/\b(?:readFile|writeFile|appendFile|readdir|mkdir|mkdtemp|rmdir|unlink|rename|copyFile|lstat|realpath|opendir|readlink|symlink|truncate|utimes|chmod)(?:Sync)?\s*\(/gu, 3],
  [/\b(?:createReadStream|createWriteStream|createHash|createHmac|createCipheriv|createDecipheriv|randomBytes|randomUUID|timingSafeEqual|pbkdf2|scrypt)\s*\(/gu, 3],
  [/\b(?:spawn|spawnSync|execFile|execFileSync|execSync|fork)\s*\(/gu, 3],
  [/\bpath\.(?:join|resolve|relative|dirname|basename|extname|normalize|isAbsolute|parse|sep)\b/gu, 2],
  [/\bfs(?:p|Promises)?\.\w+\s*\(/gu, 3],
  [/\bBuffer\.(?:from|alloc|allocUnsafe|concat|byteLength|compare)\b/gu, 2],
  [/\bprocess\.(?:pid|platform|argv|execPath|cwd|kill|arch|hrtime|resourceUsage)\b/gu, 2],
]

const POLICY_CALLS = [
  [/\buse(?:State|Effect|Memo|Callback|Ref|Context|Reducer|Router|Transition|LayoutEffect|Id|SyncExternalStore)\s*\(/gu, 4],
  [/\b(?:className|onClick|onChange|onSubmit|onKeyDown|onBlur|onFocus|dangerouslySetInnerHTML)\b/gu, 3],
  [/\b(?:document|window|navigator|localStorage|sessionStorage|HTMLElement|addEventListener|getElementById|querySelector)\b/gu, 2],
  [/\bReact\.\w+/gu, 3],
  [/\b(?:messages|chat\.completions|completions|responses)\.create\s*\(/gu, 4],
  [/\b(?:max_tokens|maxTokens|top_p|topP|stop_sequences|stopSequences|systemPrompt|system_prompt|temperature)\b/gu, 3],
]

/**
 * Noun vocabularies, matched on camelCase-split WORDS rather than substrings.
 *
 * Word matching is the whole reason this pass beats the directory pass:
 * substring `Index` fires on `zIndex` and on every `indexOf`, while the split
 * word `index` in `workspaceIndexShard` is real. Words that are frequent in
 * BOTH halves of the product -- file, read, write, data, value, result, config,
 * error, id, name, type -- are deliberately absent from both lists. A term
 * earns a place here only if seeing it makes one side materially more likely.
 */
const MECHANISM_WORDS = new Map(Object.entries({
  // filesystem / traversal
  fsync: 4, atomic: 4, dirent: 4, inode: 4, realpath: 4, symlink: 3, hardlink: 3,
  traversal: 4, traverse: 3, walker: 3, descriptor: 3, tmpdir: 3, mkdtemp: 4,
  lockfile: 4, unlink: 3, readdir: 3, dirname: 2, basename: 2, statvfs: 4,
  // read / decode / hash / cache
  checksum: 4, sha256: 4, sha1: 3, sha512: 4, digest: 3, hmac: 3, crc: 3,
  decode: 2, encode: 2, deserialize: 2, serialize: 2, utf8: 3, codepoint: 3,
  chunk: 2, chunked: 3, byte: 2, bytes: 2, offset: 2, lru: 4, evict: 4,
  eviction: 4, ttl: 3, memoize: 3, invalidation: 2, bom: 3, crlf: 3,
  // search / index
  grep: 4, ripgrep: 4, trie: 4, posting: 3, tokenizer: 2, shard: 3, inverted: 3,
  glob: 3, minimatch: 4, needle: 3, haystack: 3,
  // diff / patch
  hunk: 4, unidiff: 4, patchset: 4, preimage: 4, postimage: 4, fuzz: 3,
  rebase: 3, conflict: 2, anchor: 2,
  // workspace mutation / atomic write / journal / recovery
  journal: 4, journaled: 4, wal: 4, torn: 4, durable: 4, durability: 4,
  checkpoint: 4, snapshot: 3, rollback: 4, replay: 3, recovery: 3, quiesce: 4,
  fence: 3, idempotent: 3, mutation: 2, transaction: 3, undo: 2, redo: 2,
  // durable state / queue / event
  ledger: 3, retention: 3, lease: 3, heartbeat: 3, watermark: 4, cursor: 2,
  enqueue: 4, dequeue: 4, backpressure: 4, sequence: 2, monotonic: 4,
  // process / runtime / sandbox / containment / update
  pty: 4, subprocess: 4, supervisor: 4, sandbox: 4, sandboxed: 4, jail: 4,
  chroot: 4, quarantine: 4, containment: 4, contained: 3, sigterm: 4,
  sigkill: 4, exitcode: 3, stdout: 3, stderr: 3, stdin: 3, backoff: 3,
  respawn: 4, daemon: 3, handshake: 3, staging: 2, installer: 3, msix: 3,
  nsis: 4, codesign: 4, notarize: 4,
  // stable enforcement
  allowlist: 4, denylist: 4, canonicalize: 4, canonical: 2, escape: 2,
  sanitize: 2, admission: 3, traversalattack: 4, symlinked: 3, chmod: 3,
}))

const POLICY_WORDS = new Map(Object.entries({
  // UI / browser
  jsx: 4, tsx: 4, aria: 4, tailwind: 4, viewport: 3, hover: 3, focusring: 4,
  modal: 3, dialog: 3, drawer: 3, toast: 3, sidebar: 3, avatar: 3, badge: 2,
  breadcrumb: 4, carousel: 4, accordion: 4, skeleton: 3, spinner: 3,
  tooltip: 3, placeholder: 2, banner: 3, palette: 2, theme: 2, dark: 2,
  scroll: 2, keyboard: 2, shortcut: 2, clipboard: 2, animation: 3, motion: 2,
  // provider SDK / model semantics
  anthropic: 4, openai: 4, gemini: 4, claude: 4, sonnet: 4, opus: 4, haiku: 4,
  gpt: 4, grok: 4, llama: 3, qwen: 3, mistral: 4, moonshot: 4, deepseek: 4,
  completion: 3, embedding: 3, assistant: 2, persona: 4, tokenizerprompt: 4,
  temperature: 3, provider: 2, sdk: 2, byok: 4, streamtext: 4,
  // product / market policy
  prompt: 3, onboarding: 4, entitlement: 4, entitlements: 4, pricing: 4,
  upsell: 4, marketing: 4, headline: 3, tagline: 4, copywriting: 4,
  glossary: 4, confluence: 4, wiki: 3, mermaid: 3, storyboard: 4,
  mission: 2, template: 2, catalog: 2, plan: 2, quota: 2, billing: 3,
  subscription: 3, trial: 3, tier: 2, branding: 4, locale: 2, i18n: 4,
}))

/**
 * Proof that a file runs in a browser.
 *
 * This is the one signal that overrides the noun vocabulary, and it earned that
 * status empirically. `AgentChatContainer.tsx` says `snapshot` 110 times,
 * `recovery` 48, `hunk` 31, `sha256` 13 -- and performs none of them. It is a
 * chat surface that RENDERS agent mechanism, and on nouns alone it scored 0.50
 * and became the largest "mixed" file in the product, 2955 phantom mechanism
 * lines at the top of the list the next vertical is supposed to be chosen from.
 *
 * A browser module cannot open a file descriptor, fork a process or fsync a
 * directory. Its mechanism vocabulary is therefore SUBJECT MATTER, not
 * behaviour, and the mandate puts UI/browser on the TypeScript side outright.
 */
const BROWSER_MARKERS = [
  /^["']use client["']/mu,
  /\bfrom\s*["']react(?:-dom)?(?:\/[^"']*)?["']/u,
  /\bfrom\s*["']next\/(?:navigation|router|link|image|head|dynamic)["']/u,
  /\bfrom\s*["']@radix-ui\//u,
  /\b(?:document|window|localStorage|sessionStorage|navigator)\.\w/u,
]

/**
 * Mechanism nouns keep a fifth of their weight in browser modules rather than
 * none. A hard zero would erase the estimate for a pure algorithm module that
 * merely imports a React type, and the estimate is the thing worth auditing.
 */
const BROWSER_NOUN_DISCOUNT = 0.2

/** Weight of the browser proof itself, as policy evidence. */
const BROWSER_PRIOR = 8

/** Anything without a `[package]` name is a virtual workspace manifest. */
const CARGO_PACKAGE_NAME = /^\s*name\s*=\s*"([^"]+)"/mu

/** Crates that exist only to grade other crates; they own no product domain. */
const HARNESS_CRATES = new Set(["fake-engine", "argv-echo", "harness-probe", "codevalanche-hardware-probe"])

/**
 * Responsibility domains. Each maps a Rust crate-name shape to the file-level
 * shape of the TypeScript that would be its incumbent.
 *
 * Both sides are patterns, not path lists, so adding a crate or a file changes
 * the answer without editing this table. A domain with a crate on disk is
 * COVERED: work there is retirement, not conversion. A domain whose crate the
 * ledger records as CUT is DECIDED: the TypeScript is the answer. Everything
 * else is OPEN, and open is the only state that belongs in "convert next".
 */
const DOMAINS = [
  {
    id: "fs-containment",
    crate: /contained-fs|workspace-kernel/u,
    file: /contained-?fs|containment|pathpolicy|rootidentity|escape|jail/iu,
    words: ["containment", "contained", "canonicalize", "realpath", "jail", "chroot"],
  },
  {
    id: "traversal-index",
    crate: /index-core/u,
    file: /inventory|traversal|filetree|walk|codesearch|symbols?|grep|index/iu,
    words: ["traversal", "traverse", "walker", "grep", "trie", "shard", "posting"],
  },
  {
    id: "text-diff",
    crate: /text-core/u,
    file: /patch|diff|searchreplace|textkernel|hunk/iu,
    words: ["hunk", "unidiff", "patchset", "preimage", "postimage"],
  },
  {
    id: "durable-write",
    crate: /fs-journal/u,
    file: /atomicwrite|journal|filetransaction|torn|fsync|checkpoint/iu,
    // checkpoint/snapshot/undo belong here on the ledger's own account: the
    // fs-journal vertical names operations/history.ts and operations/undo.ts
    // among its incumbents, so a checkpoint bundler is not an unowned domain.
    words: ["journal", "journaled", "wal", "torn", "fsync", "atomic", "checkpoint", "rollback", "undo"],
  },
  {
    id: "durable-state",
    crate: /durable-core/u,
    file: /durable|eventlog|ledger|retention|lease|queue|cursor/iu,
    words: ["durable", "ledger", "retention", "lease", "enqueue", "dequeue", "watermark"],
  },
  {
    id: "process-runtime",
    crate: /pty-host|process-supervisor|sandbox-orchestrator|engine-host|engine-control|pty-protocol/u,
    file: /pty|supervisor|sandbox|processtree|spawn|enginehost|runtime|warmpool/iu,
    // restart/prewarm name supervision behaviour, which is what the supervisor
    // crate owns. A file called `...WarmPoolLifecycle` never says "supervisor"
    // and would otherwise read as an unowned domain.
    words: ["pty", "subprocess", "supervisor", "sandbox", "sigterm", "sigkill", "respawn", "restart", "restarts", "prewarm"],
  },
  {
    id: "download-verify",
    crate: /downloader|sha256|artifact-store|updater-verification|download-protocol/u,
    file: /download|sha256|artifact|installer|updateverif|signature/iu,
    words: ["checksum", "sha256", "digest", "installer", "codesign", "notarize"],
  },
  {
    id: "hardware-admission",
    crate: /hardware-(?:contract|host)/u,
    file: /hardware|gpu|vram|admission/iu,
    words: ["admission"],
  },
  {
    id: "host-protocol",
    crate: /native-protocol|native-host|host-api|automation-delivery|llama-argv/u,
    file: /nativeprotocol|nativehost|hostapi|argv|automationdelivery/iu,
    words: ["handshake"],
  },

  // Domains below have no crate on disk because their crate was BUILT, AUDITED
  // AND CUT. They exist here for exactly that reason. Without them the cut
  // crates match nothing, every cut domain reads as untouched, and the headline
  // recommendation regresses: on the first run of this pass the single largest
  // "convert next" file was `codevalancheSterileGit.ts` -- 1383 mechanism lines of a
  // vertical the programme had already decided against. A planning number that
  // proposes redoing rejected work is worse than no number.
  {
    id: "git",
    crate: /git-core/u,
    file: /(?:^|\/)git\/|gitstatus|gitprovider|gitruntime/iu,
    // `git` as a split WORD, not a substring: it catches `workspaceGit.ts` and
    // `codevalancheSterileGit.ts` without firing on `digital` or `legitimate`.
    words: ["git", "rebase"],
  },
  {
    id: "mcp-transport",
    // The separator is optional AND may be a path separator: the ledger's own
    // cut note points at `app/api/.../agent/mcp/tool/route.ts`, which a
    // hyphen-or-nothing pattern misses.
    crate: /mcp-transport/u,
    file: /mcp[-_/]?(?:server|client|transport|bridge|tool)|jsonrpc|(?:^|\/)transport\//iu,
    words: [],
  },
  {
    id: "update-install",
    crate: /update-core/u,
    file: /update(?:download|install|channel|feed|staging|check)|stagedinstall|autoupdat/iu,
    words: ["msix", "nsis", "staging"],
  },
  {
    id: "net-http",
    crate: /net-core/u,
    file: /httpclient|outboundhttp|(?:^|[a-z])proxy|websocket|fetchclient/iu,
    words: [],
  },
  {
    id: "config-store",
    crate: /config-core/u,
    file: /desktopsettings|settingsstore|config(?:store|file|document)|automationstore/iu,
    words: [],
  },
]

// Evidence bands. A file is not a coin toss: below LOW the mechanism present is
// incidental plumbing inside a policy file, above HIGH the policy present is
// incidental labelling inside a mechanism file, and the wide band between them
// is exactly the population this tool exists to stop rounding off.
const HIGH_SHARE = 0.65
const LOW_SHARE = 0.35

// ---------------------------------------------------------------------------
// Reading and counting.
// ---------------------------------------------------------------------------

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 })
}

function tracked() {
  return git("ls-files", "--", "*.ts", "*.tsx", "*.mts", "*.js", "*.mjs", "*.cjs")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((entry) => entry.replace(/\\/gu, "/"))
}

/** Product source only: no tests, no campaigns, no scripts, no build output. */
function isProduct(path) {
  if (/^(?:tests|campaigns|scripts|docs)\//u.test(path)) return false
  if (/\.(?:test|spec)\.[cm]?tsx?$/u.test(path)) return false
  if (/^\.next\//u.test(path) || /\/node_modules\//u.test(path)) return false
  if (/^desktop\/native\//u.test(path)) return false
  return true
}

/**
 * Splits a file into countable lines.
 *
 * The blank/comment rule is byte-for-byte the census rule, including its one
 * quirk -- a line holding a complete `/* ... *\/` counts as code -- because the
 * totals here are compared against the census and a "better" rule would make
 * them silently incomparable. Signal text has inline block comments stripped so
 * that prose about mechanism cannot be mistaken for mechanism, but the LINE is
 * still counted, so counts and signals cannot drift apart.
 *
 * Returns `{ raw, code }` where `code[i]` is signal text or null when line `i`
 * is blank or comment-only.
 */
function readCountableLines(path) {
  let text
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return null
  }
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  const raw = text.split(/\r?\n/)
  const code = new Array(raw.length).fill(null)
  let inBlock = false
  for (let i = 0; i < raw.length; i += 1) {
    let line = raw[i].trim()
    if (inBlock) {
      const end = line.indexOf("*/")
      if (end === -1) continue
      line = line.slice(end + 2).trim()
      inBlock = false
      if (line === "") continue
    }
    const start = line.indexOf("/*")
    if (start !== -1 && line.indexOf("*/", start) === -1) {
      inBlock = true
      line = line.slice(0, start).trim()
      if (line === "") continue
    }
    if (line === "" || line.startsWith("//")) continue
    code[i] = line.replace(/\/\*[\s\S]*?\*\//gu, " ").replace(/\/\/.*$/u, " ")
  }
  return { raw, code }
}

// ---------------------------------------------------------------------------
// Segmentation into top-level declarations.
// ---------------------------------------------------------------------------

const DECL_START = /^(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\b|class\b|const\b|let\b|var\b|interface\b|type\b|enum\b|namespace\b|module\b)/u
const EXPORT_FORM = /^export\s*(?:\{|\*|default\b)/u

/**
 * Cuts a file at column-0 declaration starts.
 *
 * WHY NOT BRACE DEPTH: a depth counter has to know which braces are inside
 * strings, template literals and regex literals. This repository is full of
 * regex literals containing braces, so a naive counter desynchronises and then
 * every later boundary is wrong -- a silent, file-wide failure. Column-0
 * keyword matching cannot desynchronise: its worst case is one extra or one
 * missing cut, which perturbs a share slightly and never corrupts the file.
 * The codebase is uniformly formatted, so top-level declarations do start at
 * column 0.
 *
 * The one systematic false positive is a multi-line template literal holding
 * code-shaped text (prompt and codegen files), so backtick parity suppresses
 * boundaries while inside one.
 */
function segment(lines) {
  const segments = []
  let current = { start: 0, lineIndices: [] }
  let inTemplate = false
  for (let i = 0; i < lines.raw.length; i += 1) {
    const signal = lines.code[i]
    if (signal === null) continue
    const atColumnZero = /^\S/u.test(lines.raw[i])
    if (!inTemplate && atColumnZero && (DECL_START.test(signal) || EXPORT_FORM.test(signal))) {
      if (current.lineIndices.length > 0) segments.push(current)
      current = { start: i, lineIndices: [] }
    }
    current.lineIndices.push(i)
    const backticks = (signal.match(/(?<!\\)`/gu) || []).length
    if (backticks % 2 === 1) inTemplate = !inTemplate
  }
  if (current.lineIndices.length > 0) segments.push(current)
  return segments
}

// ---------------------------------------------------------------------------
// Scoring.
// ---------------------------------------------------------------------------

/** camelCase / PascalCase / snake_case / kebab-case -> lowercase words. */
function splitWords(identifier) {
  return identifier
    .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/gu, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(Boolean)
}

/**
 * A single word repeated forty times is one fact, not forty. Capping the
 * per-term contribution is what keeps a loop over `chunk` from outvoting an
 * entire policy file.
 */
const TERM_CAP = 3

function scoreWords(text, out, mechScale = 1) {
  const counts = new Map()
  for (const identifier of text.match(/[A-Za-z_$][A-Za-z0-9_$]*/gu) || []) {
    for (const word of splitWords(identifier)) {
      counts.set(word, (counts.get(word) ?? 0) + 1)
    }
  }
  for (const [word, count] of counts) {
    const capped = Math.min(count, TERM_CAP)
    const mech = MECHANISM_WORDS.get(word)
    if (mech !== undefined) out.mech += mech * capped * mechScale
    const policy = POLICY_WORDS.get(word)
    if (policy !== undefined) out.policy += policy * capped
  }
  return counts
}

function scoreCalls(text, out) {
  for (const [pattern, weight] of MECHANISM_CALLS) {
    const hits = text.match(pattern)
    if (hits) out.mech += weight * Math.min(hits.length, TERM_CAP)
  }
  for (const [pattern, weight] of POLICY_CALLS) {
    const hits = text.match(pattern)
    if (hits) out.policy += weight * Math.min(hits.length, TERM_CAP)
  }
}

const SPECIFIER = /(?:\bfrom\s*|\brequire\s*\(\s*|\bimport\s*\(\s*|^\s*import\s+)["']([^"']+)["']/gmu

function importSignals(text) {
  const out = { mech: 0, policy: 0, specifiers: [] }
  for (const match of text.matchAll(SPECIFIER)) {
    const specifier = match[1]
    out.specifiers.push(specifier)
    for (const [pattern, weight] of MECHANISM_MODULES) {
      if (pattern.test(specifier)) { out.mech += weight; break }
    }
    for (const [pattern, weight] of POLICY_MODULES) {
      if (pattern.test(specifier)) { out.policy += weight; break }
    }
  }
  return out
}

const EXPORTED_NAME = /^export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function|class|const|let|var|interface|type|enum)\s+([A-Za-z_$][\w$]*)/u

function exportedNames(lines) {
  const names = []
  for (let i = 0; i < lines.raw.length; i += 1) {
    const signal = lines.code[i]
    if (signal === null || !/^\S/u.test(lines.raw[i])) continue
    const match = EXPORTED_NAME.exec(signal)
    if (match) names.push(match[1])
  }
  return names
}

/**
 * Per-file analysis.
 *
 * The file-level evidence (imports, exported symbol names, path words) is a
 * PRIOR, spread across declarations in proportion to their size rather than
 * added to each one. That is what makes the two scales compose: in a 40-line
 * helper the imports rightly decide the answer, and in a 900-line module the
 * declarations outvote them, which is the only way a mixed file can ever report
 * a share that differs from its import list.
 */
function analyse(path, lines) {
  const fileText = lines.code.filter((entry) => entry !== null).join("\n")
  const codeLineCount = lines.code.reduce((sum, entry) => sum + (entry === null ? 0 : 1), 0)

  const browser = path.endsWith(".tsx") || BROWSER_MARKERS.some((marker) => marker.test(fileText))
  const nounScale = browser ? BROWSER_NOUN_DISCOUNT : 1

  const prior = { mech: 0, policy: 0 }
  const imports = importSignals(fileText)
  prior.mech += imports.mech
  prior.policy += imports.policy
  if (browser) prior.policy += BROWSER_PRIOR

  const names = exportedNames(lines)
  const nameText = names.join(" ")
  const nameScore = { mech: 0, policy: 0 }
  scoreWords(nameText, nameScore, nounScale)
  // Names are an intention, imports are a fact; halve the weight accordingly.
  prior.mech += nameScore.mech / 2
  prior.policy += nameScore.policy / 2

  const pathScore = { mech: 0, policy: 0 }
  scoreWords(path.replace(/\.[cm]?[jt]sx?$/u, ""), pathScore, nounScale)
  prior.mech += pathScore.mech
  prior.policy += pathScore.policy

  const segments = []
  for (const seg of segment(lines)) {
    const text = seg.lineIndices.map((i) => lines.code[i]).join("\n")
    const score = { mech: 0, policy: 0 }
    scoreWords(text, score, nounScale)
    // Call shapes keep full weight even in the browser: a Node API call in a
    // module that also imports React is a real seam, and one worth seeing.
    scoreCalls(text, score)
    segments.push({ lines: seg.lineIndices.length, startLine: seg.start + 1, ...score })
  }

  const priorTotal = prior.mech + prior.policy
  let mechanismLines = 0
  let evidence = priorTotal
  for (const seg of segments) {
    const weight = codeLineCount > 0 ? seg.lines / codeLineCount : 0
    const mech = seg.mech + prior.mech * weight
    const policy = seg.policy + prior.policy * weight
    evidence += seg.mech + seg.policy
    const total = mech + policy
    seg.share = total > 0 ? mech / total : null
    if (seg.share !== null) mechanismLines += seg.lines * seg.share
  }

  return {
    path,
    codeLines: codeLineCount,
    mechanismLines: Math.round(mechanismLines),
    mechanismShare: codeLineCount > 0 ? mechanismLines / codeLineCount : 0,
    // Zero evidence is not "zero mechanism". It is a file this tool has no
    // position on, and it is reported as such instead of being scored 0 and
    // quietly filed under TypeScript.
    noSignal: evidence === 0,
    browser,
    segments: segments.length,
    imports: imports.specifiers,
    exports: names,
    priorMech: Number(prior.mech.toFixed(1)),
    priorPolicy: Number(prior.policy.toFixed(1)),
  }
}

// ---------------------------------------------------------------------------
// Crate inventory and domain coverage.
// ---------------------------------------------------------------------------

function crateInventory() {
  const manifests = git("ls-files", "--", "desktop/native/rust/**/Cargo.toml", "desktop/native/rust/Cargo.toml")
    .split(/\r?\n/)
    .filter(Boolean)
  const crates = []
  for (const manifest of manifests) {
    let text
    try {
      text = readFileSync(manifest, "utf8")
    } catch {
      continue
    }
    const packageSection = text.split(/^\s*\[/mu).find((chunk) => chunk.startsWith("package]"))
    if (!packageSection) continue
    const match = CARGO_PACKAGE_NAME.exec(packageSection)
    if (!match) continue
    if (HARNESS_CRATES.has(match[1])) continue
    crates.push(match[1])
  }
  return [...new Set(crates)].sort()
}

/**
 * Crates the replacement ledger records as CUT after audit.
 *
 * Read by RUNNING the ledger rather than by restating its verdicts, so a cut
 * recorded there cannot go stale here. A cut crate is absent from disk, so
 * without this its domain would look untouched and "convert next" would
 * cheerfully propose redoing work that was already decided against.
 */
function cutCrates() {
  const ledger = fileURLToPath(new URL("./r300-replacement-ledger.mjs", import.meta.url))
  let raw
  try {
    raw = execFileSync(process.execPath, [ledger, "--json"], {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      // Capture the child's stderr instead of inheriting it: a raw Node stack
      // trace ahead of our own banner reads like this tool crashed, when in
      // fact it is still producing a usable (if unverified) answer.
      stdio: ["ignore", "pipe", "pipe"],
    })
  } catch (error) {
    const stderr = (error?.stderr ?? "").toString().trim().split(/\r?\n/)
    // Node prints its loader banner before the actual error, so the first line
    // is almost never the informative one.
    const detail = stderr.find((line) => /(?:Error|error):/u.test(line)) ?? stderr[0] ?? error?.message
    throw new Error(`could not run the replacement ledger: ${detail}`)
  }
  const record = JSON.parse(raw)
  if (!Array.isArray(record.verticals)) throw new Error("ledger JSON has no verticals array")
  return record.verticals.filter((row) => row.state === "cut").map((row) => row.crate)
}

function domainStatus(crates, cut) {
  const status = new Map()
  for (const domain of DOMAINS) {
    const live = crates.filter((name) => domain.crate.test(name))
    const decided = cut === null ? [] : cut.filter((name) => domain.crate.test(name))
    status.set(domain.id, {
      id: domain.id,
      crates: live,
      cut: decided,
      state: live.length > 0 ? "covered" : decided.length > 0 ? "decided-cut" : "open",
    })
  }
  return status
}

/**
 * The domains a file speaks to.
 *
 * The path regex is matched against the PATH ALONE. An earlier version also ran
 * it over the exported-symbol list, and one export named `...Diff...` was
 * enough to hand a whole module to the text-diff crate; domain assignment then
 * silently decided coverage, and coverage decides the headline. Names still
 * count, but only through the explicit `words` list, where each term was chosen
 * for that domain.
 */
function domainsOf(file) {
  const squashed = file.path.replace(/[^A-Za-z0-9/]/gu, "")
  const pathWords = new Set(splitWords(file.path))
  const allWords = new Set(splitWords(`${file.path} ${file.exports.join(" ")}`))
  const hits = []
  for (const domain of DOMAINS) {
    // A domain word in the PATH names the file's subject. The same word in ONE
    // exported symbol does not: `codevalancheAgentRunOwner.ts` exports a single
    // git-flavoured name and was thereby handed to the CUT git vertical, which
    // is how 848 mechanism lines got marked "already decided". Two independent
    // words, or one in the path, is the bar.
    const strongWord = domain.words.some((word) => pathWords.has(word))
      || domain.words.filter((word) => allWords.has(word)).length >= 2
    if (domain.file.test(file.path) || domain.file.test(squashed) || strongWord) {
      hits.push(domain.id)
    }
  }
  return hits
}

// ---------------------------------------------------------------------------
// Main.
// ---------------------------------------------------------------------------

function classify(path) {
  for (const rule of RULES) {
    if (rule.test(path)) return rule
  }
  return UNCLASSIFIED
}

function pct(value, total) {
  return `${((value / Math.max(1, total)) * 100).toFixed(1)}%`
}

function main() {
  const startedAt = Date.now()
  const paths = tracked().filter(isProduct)
  const crates = crateInventory()

  let cut = null
  let cutError = null
  try {
    cut = cutCrates()
  } catch (error) {
    cutError = error instanceof Error ? error.message : String(error)
  }
  const domains = domainStatus(crates, cut)

  const files = []
  const buckets = new Map()
  let total = 0

  for (const path of paths) {
    const lines = readCountableLines(path)
    if (!lines) continue
    const rule = classify(path)
    const analysis = analyse(path, lines)
    total += analysis.codeLines

    const key = `${rule.class}|${rule.reason}`
    const bucket = buckets.get(key)
      ?? { class: rule.class, reason: rule.reason, files: 0, lines: 0, mechanismLines: 0 }
    bucket.files += 1
    bucket.lines += analysis.codeLines
    bucket.mechanismLines += analysis.mechanismLines
    buckets.set(key, bucket)

    const hits = domainsOf(analysis)
    const states = hits.map((id) => domains.get(id).state)
    const coverage = analysis.noSignal
      ? "no-signal"
      : states.includes("covered")
        ? "covered"
        : states.includes("decided-cut")
          ? "decided-cut"
          : "open"

    const responsibility = analysis.noSignal
      ? "N"
      : analysis.mechanismShare >= HIGH_SHARE
        ? "R"
        : analysis.mechanismShare >= LOW_SHARE
          ? "M"
          : "T"

    files.push({
      ...analysis,
      coarse: rule.class,
      coarseReason: rule.reason,
      responsibility,
      domains: hits,
      coverage,
      // The ledger tells us whether a cut has been recorded; without it the
      // open/decided split is a guess and must not be presented as a figure.
      coverageVerified: cut !== null,
    })
  }

  const byCoarse = new Map()
  for (const file of files) {
    const entry = byCoarse.get(file.coarse) ?? { files: 0, lines: 0, mechanismLines: 0 }
    entry.files += 1
    entry.lines += file.codeLines
    entry.mechanismLines += file.mechanismLines
    byCoarse.set(file.coarse, entry)
  }

  const byResponsibility = new Map()
  for (const file of files) {
    const entry = byResponsibility.get(file.responsibility) ?? { files: 0, lines: 0, mechanismLines: 0 }
    entry.files += 1
    entry.lines += file.codeLines
    entry.mechanismLines += file.mechanismLines
    byResponsibility.set(file.responsibility, entry)
  }

  const inA = files.filter((file) => file.coarse === "A")
  const highInA = inA.filter((file) => file.responsibility === "R")
  const convertNext = highInA.filter((file) => file.coverage === "open")
  const alreadyOwned = highInA.filter((file) => file.coverage === "covered")
  const decidedCut = highInA.filter((file) => file.coverage === "decided-cut")

  const mixed = files.filter((file) => file.responsibility === "M")
  const mixedOutsideA = mixed.filter((file) => file.coarse !== "A")

  const sum = (rows, key) => rows.reduce((acc, row) => acc + row[key], 0)

  const record = {
    rebaselineVersion: REBASELINE_VERSION,
    head: git("rev-parse", "--short", "HEAD").trim(),
    thresholds: { highShare: HIGH_SHARE, lowShare: LOW_SHARE, termCap: TERM_CAP },
    totals: { files: files.length, lines: total },
    grossReviewCeiling: {
      files: byCoarse.get("A")?.files ?? 0,
      lines: byCoarse.get("A")?.lines ?? 0,
      note: "gross review ceiling — the volume to LOOK AT, not a conversion target",
    },
    convertNext: {
      files: convertNext.length,
      lines: sum(convertNext, "codeLines"),
      mechanismLines: sum(convertNext, "mechanismLines"),
      verifiedAgainstCutVerticals: cut !== null,
    },
    alreadyOwnedByCrate: { files: alreadyOwned.length, mechanismLines: sum(alreadyOwned, "mechanismLines") },
    decidedCut: { files: decidedCut.length, mechanismLines: sum(decidedCut, "mechanismLines") },
    byCoarseClass: Object.fromEntries(byCoarse),
    byResponsibility: Object.fromEntries(byResponsibility),
    domains: [...domains.values()],
    crates,
    cutCrates: cut,
    cutLedgerError: cutError,
    buckets: [...buckets.values()].sort((left, right) => right.lines - left.lines),
    largestMixedByMechanismLines: [...mixed]
      .sort((left, right) => right.mechanismLines - left.mechanismLines)
      .slice(0, 40)
      .map((file) => ({
        path: file.path,
        codeLines: file.codeLines,
        mechanismLines: file.mechanismLines,
        mechanismShare: Number(file.mechanismShare.toFixed(3)),
        coarse: file.coarse,
        domains: file.domains,
        coverage: file.coverage,
      })),
    files: files.map((file) => ({
      path: file.path,
      coarse: file.coarse,
      responsibility: file.responsibility,
      codeLines: file.codeLines,
      mechanismLines: file.mechanismLines,
      mechanismShare: Number(file.mechanismShare.toFixed(3)),
      segments: file.segments,
      domains: file.domains,
      coverage: file.coverage,
      noSignal: file.noSignal,
    })),
    elapsedMs: 0,
  }
  record.elapsedMs = Date.now() - startedAt

  if (process.argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`)
    return
  }

  const out = (text) => process.stdout.write(text)

  out(`R300 coverage rebaseline v${REBASELINE_VERSION} @ ${record.head}\n\n`)

  if (cutError) {
    out("!! COULD NOT READ CUT VERTICALS FROM scripts/r300-replacement-ledger.mjs\n")
    out(`!!   ${cutError}\n`)
    out("!! 'convert next' below is UNVERIFIED: it may propose a vertical that was\n")
    out("!! already built, audited and cut. Fix the ledger before planning from it.\n\n")
  }

  out("PASS 1 — coarse, by directory. This is a CEILING, not a plan.\n")
  out(`${"class".padEnd(30)}${"files".padStart(7)}${"lines".padStart(10)}${"share".padStart(8)}${"mech est".padStart(10)}\n`)
  out(`${"-".repeat(65)}\n`)
  const coarseLabel = {
    A: "A gross review ceiling",
    B: "B retained adapter",
    C: "C hard exclusion",
    U: "UNCLASSIFIED",
  }
  for (const key of ["A", "B", "C", "U"]) {
    const entry = byCoarse.get(key)
    if (!entry) continue
    out(
      `${coarseLabel[key].padEnd(30)}${String(entry.files).padStart(7)}${String(entry.lines).padStart(10)}`
      + `${pct(entry.lines, total).padStart(8)}${String(entry.mechanismLines).padStart(10)}\n`,
    )
  }
  out(`${"-".repeat(65)}\n`)
  out(`${"TOTAL".padEnd(30)}${String(files.length).padStart(7)}${String(total).padStart(10)}\n\n`)

  out(
    `Class A is a GROSS REVIEW CEILING, not a conversion target: ${byCoarse.get("A")?.lines ?? 0}\n`
    + "lines are in it almost entirely because whole directories matched a rule.\n"
    + "Nobody should plan against this number.\n\n",
  )

  out("PASS 2 — by responsibility, scored per top-level declaration.\n")
  out(`${"class".padEnd(30)}${"files".padStart(7)}${"lines".padStart(10)}${"mech est".padStart(10)}${"mech %".padStart(9)}\n`)
  out(`${"-".repeat(66)}\n`)
  const respLabel = {
    R: `R mechanism (>=${HIGH_SHARE})`,
    M: `M mixed (${LOW_SHARE}-${HIGH_SHARE})`,
    T: `T typescript (<${LOW_SHARE})`,
    N: "N no signal",
  }
  for (const key of ["R", "M", "T", "N"]) {
    const entry = byResponsibility.get(key)
    if (!entry) continue
    out(
      `${respLabel[key].padEnd(30)}${String(entry.files).padStart(7)}${String(entry.lines).padStart(10)}`
      + `${String(entry.mechanismLines).padStart(10)}${pct(entry.mechanismLines, entry.lines).padStart(9)}\n`,
    )
  }
  out(`${"-".repeat(66)}\n\n`)

  out("FUNNEL — from the ceiling to something worth planning against.\n")
  out(`${" ".repeat(34)}${"files".padStart(6)}${"lines".padStart(9)}${"mech est".padStart(10)}   why it shrinks\n`)
  const funnel = [
    ["A gross review ceiling", inA, "whole directories matched"],
    ["  high mechanism share (>=" + HIGH_SHARE + ")", highInA, "the rest is policy wearing a directory name"],
    ["  minus domains a crate owns", alreadyOwned, "a Rust owner exists — retire, do not convert"],
    ["  minus domains cut after audit", decidedCut, "built, audited, rejected — TypeScript is the answer"],
  ]
  for (const [label, rows, note] of funnel) {
    out(
      `${label.padEnd(34)}${String(rows.length).padStart(6)}${String(sum(rows, "codeLines")).padStart(9)}`
      + `${String(sum(rows, "mechanismLines")).padStart(10)}   ${note}\n`,
    )
  }
  out(`${"-".repeat(112)}\n`)
  out(
    `${"CONVERT NEXT".padEnd(34)}${String(convertNext.length).padStart(6)}`
    + `${String(sum(convertNext, "codeLines")).padStart(9)}${String(sum(convertNext, "mechanismLines")).padStart(10)}`
    + `   plan against the mech column${cut === null ? "  [UNVERIFIED]" : ""}\n`,
  )
  out(
    "\nCONVERT NEXT is the only figure here that is a target: high mechanism share,\n"
    + "in the coarse A set, in a domain with no Rust crate on disk and no recorded cut.\n"
    + `It is ${pct(sum(convertNext, "mechanismLines"), byCoarse.get("A")?.lines ?? 1)} of the gross review ceiling.\n\n`,
  )

  // A single point estimate invites being quoted as if it were measured. Both
  // knobs behind it are judgement calls, so both are shown moving.
  out("  sensitivity — convert next at a stricter mechanism bar:\n")
  for (const bar of [HIGH_SHARE, 0.7, 0.8, 0.9]) {
    const rows = inA.filter((file) => !file.noSignal && file.mechanismShare >= bar && file.coverage === "open")
    out(
      `    share >= ${bar.toFixed(2)}  ${String(rows.length).padStart(4)} files  `
      + `${String(sum(rows, "codeLines")).padStart(6)} lines  ${String(sum(rows, "mechanismLines")).padStart(6)} mech\n`,
    )
  }
  out(
    "  The coverage subtraction is the other soft edge: it is domain-level, and the\n"
    + "  `domains` column on every row below shows the basis, so it can be argued with.\n\n",
  )

  const adapters = byCoarse.get("B")
  if (adapters) {
    out(
      `B calls itself a THIN adapter. It is ${adapters.lines} lines with an estimated\n`
      + `${adapters.mechanismLines} of mechanism inside (${pct(adapters.mechanismLines, adapters.lines)}). "Thin" is a claim, and this is the check.\n\n`,
    )
  }

  out(`LARGEST MIXED FILES (class M) by ABSOLUTE mechanism lines — the next vertical is in here:\n`)
  out(`${"mech".padStart(6)}${"lines".padStart(7)}${"share".padStart(7)}  ${"cov".padEnd(12)}${"domains".padEnd(22)}path\n`)
  out(`${"-".repeat(110)}\n`)
  for (const file of record.largestMixedByMechanismLines.slice(0, 25)) {
    out(
      `${String(file.mechanismLines).padStart(6)}${String(file.codeLines).padStart(7)}`
      + `${file.mechanismShare.toFixed(2).padStart(7)}  ${file.coverage.padEnd(12)}`
      + `${(file.domains.join(",") || "-").slice(0, 21).padEnd(22)}${file.path}\n`,
    )
  }
  out(
    `\n${mixed.length} mixed files hold ${sum(mixed, "mechanismLines")} estimated mechanism lines inside `
    + `${sum(mixed, "codeLines")} total lines.\n`
    + `${mixedOutsideA.length} of them (${sum(mixedOutsideA, "mechanismLines")} mechanism lines) sit OUTSIDE class A, `
    + "so the\ncoarse pass would have excluded them entirely.\n\n",
  )

  out("LARGEST CONVERT-NEXT FILES:\n")
  const convertTop = [...convertNext].sort((l, r) => r.mechanismLines - l.mechanismLines).slice(0, 15)
  if (convertTop.length === 0) out("  (none)\n")
  for (const file of convertTop) {
    out(
      `${String(file.mechanismLines).padStart(6)}${String(file.codeLines).padStart(7)}`
      + `${file.mechanismShare.toFixed(2).padStart(7)}  ${(file.domains.join(",") || "-").slice(0, 21).padEnd(22)}${file.path}\n`,
    )
  }

  out("\nDOMAIN COVERAGE (crates read off disk, cuts read from the replacement ledger):\n")
  for (const domain of domains.values()) {
    const detail = domain.state === "covered"
      ? domain.crates.join(", ")
      : domain.state === "decided-cut"
        ? `cut: ${domain.cut.join(", ")}`
        : "no crate, no recorded cut"
    out(`  ${domain.id.padEnd(20)}${domain.state.padEnd(14)}${detail}\n`)
  }

  const noSignal = byResponsibility.get("N")
  if (noSignal) {
    out(
      `\n${noSignal.files} files (${noSignal.lines} lines) emitted NO signal at all: no telling import,\n`
      + "no telling exported name, no telling call. They are not 'zero mechanism' —\n"
      + "they are files this tool has no position on, exactly like UNCLASSIFIED above.\n",
    )
  }
  out(`\nComputed in ${record.elapsedMs}ms over ${files.length} files. Run with --files for every row, --json for the record.\n`)

  if (process.argv.includes("--files")) {
    out("\nPER-FILE (sorted by mechanism lines):\n")
    out(`${"coarse".padEnd(7)}${"resp".padEnd(6)}${"mech".padStart(6)}${"lines".padStart(7)}${"share".padStart(7)}  ${"coverage".padEnd(12)}path\n`)
    for (const file of [...files].sort((l, r) => r.mechanismLines - l.mechanismLines)) {
      out(
        `${file.coarse.padEnd(7)}${file.responsibility.padEnd(6)}${String(file.mechanismLines).padStart(6)}`
        + `${String(file.codeLines).padStart(7)}${file.mechanismShare.toFixed(2).padStart(7)}  `
        + `${file.coverage.padEnd(12)}${file.path}\n`,
      )
    }
  }
}

main()
