import fs from "node:fs"
import vm from "node:vm"
import { stripTypeScriptTypes } from "node:module"
import { providerTokenPatterns, secretShapeSource } from "../../lib/codevalanche/redaction/secretShapes.ts"
const source = fs.readFileSync(new URL("../../lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts", import.meta.url), "utf8")
const context = vm.createContext({ secretShapeSource })
const code = stripTypeScriptTypes(source, { mode: "strip" }).replace(/^import \{ secretShapeSource \} from "[^"]+"$/mu, "").replace(/\bexport /g, "")
vm.runInContext(code, context)
const rules = vm.runInContext(`({ rewrite: REWRITE_RULES.map(rule => ({kind:rule.kind,source:rule.pattern.source,flags:rule.pattern.flags,multiline:!!rule.multiline})), audit: AUDIT_RULES.map(rule => ({kind:rule.kind,source:rule.pattern.source,flags:rule.pattern.flags,multiline:!!rule.multiline})), placeholder:PLACEHOLDER_PATTERN.source, counterfeit:COUNTERFEIT_CANDIDATE.source, valid:VALID_PLACEHOLDER_EXACT.source, sensitive:SENSITIVE_KEY_PATTERN.source, content:USER_CONTENT_KEY_PATTERN.source })`,context)
rules.paths = vm.runInContext(`(()=>{const collected=[];const original=String.prototype.replace;String.prototype.replace=function(pattern,replacement){collected.push({source:pattern.source,flags:pattern.flags,replacement});return ""};try{normalizeCodevalancheDiagnosticPaths("");return collected}finally{String.prototype.replace=original}})()`,context)
const argument = process.argv[2]
const check = argument === "--check"
const defaultTarget = new URL("../../desktop/native/rust/codevalanche-native-host/src/desktop_diagnostic_redaction_rules.json", import.meta.url)
const outputs = [[check ? defaultTarget : argument ?? defaultTarget, JSON.stringify(rules, null, 2) + "\n"]]

function rustTable(name, entries) {
  const bodies = new Map([
    ["word", "Word"],
    ["wordDash", "WordDash"],
    ["alnumDash", "AlnumDash"],
    ["alnum", "Alnum"],
    ["upperDigit", "UpperDigit"],
  ])
  const rows = entries.map(({ name, prefix, body, min, max }) => {
    if (!/^[A-Za-z0-9._-]+$/u.test(name) || !/^[A-Za-z0-9._-]+$/u.test(prefix) || !bodies.has(body)
        || !Number.isSafeInteger(min) || min < 1 || (max != null && (!Number.isSafeInteger(max) || max < min))) {
      throw new Error(`Invalid native redaction shape: ${name}`)
    }
    const limit = max == null ? "None" : `Some(${max})`
    return `    shape(${JSON.stringify(name)}, ${JSON.stringify(prefix)}, Body::${bodies.get(body)}, ${min}, ${limit}),`
  })
  return [`pub const ${name}: &[TokenShape] = &[`, ...rows, "];"].join("\n")
}

function rustPatternList(name, patterns) {
  return [
    `pub const ${name}: &[&str] = &[`,
    ...patterns.map((pattern) => `    ${JSON.stringify(pattern)},`),
    "];",
  ].join("\n")
}

function rustDesktopLog({ shapes, desktopLog }) {
  const prefixes = new Map(shapes.map(({ name, prefix }) => [name, prefix]))
  const seen = new Set()
  const checkedPrefix = (shape) => {
    const prefix = prefixes.get(shape)
    if (!prefix || !/^[A-Za-z0-9_-]+$/u.test(prefix) || seen.has(prefix)) {
      throw new Error(`Invalid or repeated desktop log shape: ${shape}`)
    }
    seen.add(prefix)
    return prefix
  }
  const validMin = (min) => Number.isSafeInteger(min) && min > 0
  const fixed = desktopLog.fixed.map(({ shape, min }) => {
    if (!validMin(min)) throw new Error(`Invalid desktop log minimum: ${shape}`)
    return `    (b${JSON.stringify(checkedPrefix(shape))}, ${min}),`
  })
  const slack = desktopLog.slack.shapes.map((shape) => checkedPrefix(shape).match(/^([a-z]{3})([a-z])(-)$/u))
  const [, stem, , separator] = slack[0] ?? []
  if (!stem || !validMin(desktopLog.slack.min)
      || slack.some((match) => !match || match[1] !== stem || match[3] !== separator)) {
    throw new Error("Desktop log Slack shapes must share a stem and separator")
  }
  const kinds = slack.map((match) => match[2]).join("")
  return [
    "/// Desktop log provider prefixes in scan order, with their log-specific minima.",
    "pub const DESKTOP_LOG_PREFIXES: &[(&[u8], usize)] = &[",
    ...fixed,
    "];",
    "/// Desktop log Slack group: stem, variant bytes, separator, and minimum body.",
    "pub const DESKTOP_LOG_SLACK: (&[u8; 3], &[u8], u8, usize) =",
    `    (b"${stem}", b"${kinds}", b'${separator}', ${desktopLog.slack.min});`,
  ].join("\n")
}

if (!argument || check) {
  const catalog = JSON.parse(fs.readFileSync(new URL("../../contracts/redaction/shapes.json", import.meta.url), "utf8"))
  const native = catalog.shapes.filter((shape) => shape.native)
    .map((shape) => shape.native === true ? shape : { ...shape, ...shape.native })
  // The live terminal masks every native shape, with its own bounds where it names them.
  const bounds = new Map(catalog.terminal.bounds.map(({ shape, ...own }) => [shape, own]))
  const terminal = catalog.shapes
    .filter((shape) => shape.native || bounds.has(shape.name))
    .map((shape) => ({ ...(native.find(({ name }) => name === shape.name) ?? shape), ...bounds.get(shape.name) }))
  if ([...bounds.keys()].some((name) => !terminal.some((shape) => shape.name === name))) throw new Error("Unknown terminal redaction shape")
  const stream = catalog.shapes.filter((shape) => shape.stream)
    .map(({ name, prefix, stream }) => ({ name, prefix, ...stream }))
    .sort((a, b) => a.prefix.length - b.prefix.length)
  // The reader commits as soon as it sees a complete prefix.
  const prefixes = [...new Set([...stream, ...native].map((shape) => shape.prefix))]
  if (prefixes.some((prefix) => prefixes.some((other) => other !== prefix && other.startsWith(prefix)))) {
    throw new Error("Overlapping native stream redaction prefixes")
  }
  // Browser visits each rule in order. Preview compiles one alternation.
  // Every pattern keeps the ASCII word boundary of the TypeScript rules: Rust
  // reads a bare \b as Unicode and leaves a key after a letter such as "是".
  const workspace = providerTokenPatterns("workspace").map(({ source }) => source.slice("\\b".length))
  const preview = `(?-u:\\b)(?:${workspace.join("|")})`
  const agent = [...providerTokenPatterns("owner"), ...providerTokenPatterns("agentProvider")]
  const ownerPrefixLengths = catalog.textMaskPolicies.owner.rules.map(({ shape }) =>
    catalog.shapes.find(({ name }) => name === shape).prefix.length)
  const nativeTarget = new URL("../../desktop/native/rust/codevalanche-redaction/src/shapes_generated.rs", import.meta.url)
  outputs.push([nativeTarget, [
    "// Generated by scripts/astra130/generate-diagnostic-rules.mjs from shapes.json.",
    "",
    "/// Ordinary native masking and token checks.",
    rustTable("SHAPES", native),
    "",
    "/// What the live terminal masks: the same shapes, with the terminal's own bounds.",
    rustTable("TERMINAL_SHAPES", terminal),
    "",
    "/// Historical stream thresholds, applied before ordinary shapes.",
    rustTable("STREAM_OVERRIDES", stream),
    "",
    "/// Browser vendor rules in historical replacement order.",
    rustPatternList("BROWSER_VENDOR_PATTERNS", workspace.map((rule) => `(?-u:\\b)${rule}`)),
    "",
    "/// Workspace preview vendor rules in one leftmost-first scan.",
    `pub const PREVIEW_VENDOR_PATTERN: &str = ${JSON.stringify(preview)};`,
    "",
    "/// Agent vendor rules, starting with the owner rules.",
    rustPatternList("AGENT_VENDOR_PATTERNS", agent.map(({ source }) => source.replace(/^\\b/u, "(?-u:\\b)"))),
    `pub const AGENT_OWNER_VENDOR_PREFIX_LENGTHS: &[usize] = &[${ownerPrefixLengths.join(", ")}];`,
    "",
    rustDesktopLog(catalog),
    "",
  ].join("\n")])
}

for (const [target, expected] of outputs) {
  if (check) {
    if (fs.readFileSync(target, "utf8") !== expected) {
      throw new Error(`Generated redaction rules are stale for ${target.pathname}; run node scripts/astra130/generate-diagnostic-rules.mjs.`)
    }
  } else {
    fs.writeFileSync(target, expected)
  }
}
