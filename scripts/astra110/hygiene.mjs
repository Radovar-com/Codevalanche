/** Inventory and advisory ratchet; this does not reject product code or prescribe error semantics. */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const BASELINE_PATH = 'scripts/astra110/legacy-baseline.json';
const CEILING_SHA256 = '5eebe0d8f45dfe0b8c236b6b1bfc39e8e6a0ca31780a2c3391f4837bc6af485f';
const ROOTS = ['app', 'components', 'lib', 'hooks', 'desktop', 'cloudflare', 'public', 'src', 'data', 'infra'];
const ROOT_FILES = [];
const BUILTIN_ERRORS = new Set(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError']);
const hash = value => createHash('sha256').update(value).digest('hex');
const compact = value => value.replace(/\s+/gu, ' ').trim();

function excludedReason(path) {
  if (/(?:^|\/)(?:tests?|__tests__|fixtures?|__fixtures__|testdata|examples|benches|fuzz|fake-engine|harness-probe|argv-echo)(?:\/|$)/u.test(path)
    || /(?:[._-](?:test|tests|spec|probe)|^probe|^crash_probe)\.[^.]+$/u.test(path.split('/').at(-1))) return 'test, fixture, example or qualification probe';
  if (/\.d\.[cm]?ts$/u.test(path)) return 'type declaration';
  if (path.endsWith('/build.rs')) return 'Cargo build protocol, outside runtime';
  return null;
}

function location(file, source, start) {
  const before = source.slice(0, start);
  const line = (before.match(/\n/gu)?.length ?? 0) + 1;
  return { file, line, column: start - before.lastIndexOf('\n') };
}

function catchReason(body) {
  const comments = body.match(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu) ?? [];
  return comments.map(comment => comment.replace(/^\/\*|\*\/$|^\/\//gu, '').trim())
    .filter(comment => comment && !/^(?:TODO|FIXME)\b/iu.test(comment)
      && !/^(?:ignore[ds]?|noop|no-op|silent|empty|best[ -]effort|ok|intentional)[\s.!:-]*$/iu.test(comment)).join(' ');
}

function propertyName(expression) {
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) return expression.argumentExpression.text;
  return null;
}

function scanTypeScript(file, source, result, classes) {
  if (!/\b(?:class|throw|catch|console)\b/u.test(source)) return;
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const add = (kind, node, details = {}, start = node.getStart(ast)) => result.entries.push({ kind, ...location(file, source, start), source: compact(node.getText(ast)), ...details });
  const emptyCatch = (node, block, start = node.getStart(ast)) => {
    if (block.statements.length !== 0) return;
    const reason = catchReason(block.getText(ast));
    if (reason) result.documentedCatches.push({ ...location(file, source, start), reason });
    else add('empty-catch', node, { actionable: true }, start);
  };
  const visit = node => {
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const superclass = node.heritageClauses?.find(clause => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression.getText(ast);
      if (superclass) classes.push({ name: node.name?.text ?? '(anonymous)', superclass, node, ast, file, source });
    }
    if (ts.isThrowStatement(node) && node.expression && (ts.isNewExpression(node.expression) || ts.isCallExpression(node.expression))) {
      const name = node.expression.expression.getText(ast);
      const messageNode = node.expression.arguments?.[0];
      const message = messageNode && (ts.isStringLiteralLike(messageNode) ? messageNode.text : null);
      add(BUILTIN_ERRORS.has(name) ? 'throw-error' : 'throw-custom-error', node, { constructor: name, message: message ?? null, actionable: name === 'Error' });
    }
    if (ts.isCatchClause(node)) emptyCatch(node, node.block);
    if (ts.isCallExpression(node)) {
      const name = propertyName(node.expression);
      if (name === 'log' && /^(?:(?:globalThis|window)\.)?console$/u.test(node.expression.expression?.getText(ast) ?? '')) add('console-log', node, { actionable: true });
      if (name === 'catch') {
        const callback = node.arguments[0];
        if (callback && (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) && ts.isBlock(callback.body)) emptyCatch(node, callback.body, (node.expression.name ?? node.expression.argumentExpression ?? node).getStart(ast));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(ast);
}

// Preserve offsets while removing nested comments, ordinary/raw strings and character literals.
function rustCode(source) {
  const chars = source.split('');
  const blank = (start, end) => { for (let at = start; at < end; at += 1) if (chars[at] !== '\n') chars[at] = ' '; };
  let at = 0;
  while (at < source.length) {
    const start = at;
    if (source.startsWith('//', at)) { at = source.indexOf('\n', at); if (at < 0) at = source.length; }
    else if (source.startsWith('/*', at)) {
      let depth = 1; at += 2;
      while (at < source.length && depth) {
        if (source.startsWith('/*', at)) { depth += 1; at += 2; }
        else if (source.startsWith('*/', at)) { depth -= 1; at += 2; }
        else at += 1;
      }
    } else {
      const raw = source.slice(at, at + 40).match(/^(?:br|r)(#*)"/u);
      if (raw) { const end = source.indexOf(`"${raw[1]}`, at + raw[0].length); at = end < 0 ? source.length : end + raw[1].length + 1; }
      else if (source[at] === '"') {
        at += 1;
        while (at < source.length) {
          if (source[at] === '\\') at += 2;
          else if (source[at++] === '"') break;
        }
      } else if (source[at] === "'" && /^'(?:[^'\\\n]|\\(?:.|u\{[\da-fA-F]+\}))'/u.test(source.slice(at, at + 20))) {
        at += source.slice(at, at + 20).match(/^'(?:[^'\\\n]|\\(?:.|u\{[\da-fA-F]+\}))'/u)[0].length;
      } else { at += 1; continue; }
    }
    blank(start, at);
  }
  let code = chars.join('');
  const testAttributes = /#\[\s*(?:cfg\s*\(\s*test\s*\)|(?:\w+::)?test(?:\([^\]]*\))?)\s*\]/gu;
  for (const match of code.matchAll(testAttributes)) {
    let cursor = match.index + match[0].length;
    while (cursor < code.length && code[cursor] !== '{' && code[cursor] !== ';') cursor += 1;
    if (code[cursor] === '{') {
      let depth = 1; cursor += 1;
      while (cursor < code.length && depth) {
        if (code[cursor] === '{') depth += 1;
        if (code[cursor] === '}') depth -= 1;
        cursor += 1;
      }
    } else cursor += 1;
    blank(match.index, cursor);
  }
  code = chars.join('');
  return code;
}

function protocolReason(file, text) {
  if (!text.startsWith('println!')) return null;
  const structured = /^println!\s*\(\s*"\{\}"\s*,\s*(?:json!|serde_json::to_string(?:_pretty)?\(|[\w.]+\.to_json\()/u.test(text);
  if (structured && /\/(?:codevalanche-account-credential-authority|codevalanche-safe-reset|codevalanche-engine-control|codevalanche-engine-host|codevalanche-llama-argv)\/src\/main\.rs$/u.test(file)) return 'reviewed structured stdout response/readiness frame consumed by the host caller';
  if (file.endsWith('/codevalanche-cli-update/src/main.rs') && text === 'println!("{serialized}")') return 'serialized SuccessResponse/ErrorResponse consumed by the CLI update caller';
  if (file.endsWith('/codevalanche-engine-host/src/main.rs') && ['println!("{startup_line}")', 'println!("{document}")'].includes(text)) return 'engine readiness or dry-run document consumed by the host caller';
  if (file.endsWith('/codevalanche-llama-argv/src/main.rs') && /^println!\s*\(\s*"\{\}"\s*,\s*(?:describe_dialect\(|Value::Array\()/u.test(text)) return 'CLI dialect description or argv array consumed by the launch contract';
  return null;
}

function scanRust(file, source, result) {
  if (!/\b(?:e?println)\s*!/u.test(source)) return;
  const code = rustCode(source);
  for (const match of code.matchAll(/\b(e?println)\s*!\s*([({[])/gu)) {
    let end = match.index + match[0].length;
    const closing = { '(': ')', '{': '}', '[': ']' }[match[2]];
    let depth = 1;
    while (end < code.length && depth) {
      if (code[end] === match[2]) depth += 1;
      if (code[end] === closing) depth -= 1;
      end += 1;
    }
    const text = compact(source.slice(match.index, end));
    const entry = { kind: `rust-${match[1]}`, ...location(file, source, match.index), source: text, actionable: true };
    const reason = protocolReason(file, text);
    if (reason) result.protocolExclusions.push({ ...entry, reason });
    else result.entries.push(entry);
  }
}

export function scanSources(files) {
  const result = { entries: [], documentedCatches: [], protocolExclusions: [], excludedFiles: [], duplicateCandidates: [] };
  const classes = [];
  for (const { path, source } of files) {
    const reason = excludedReason(path);
    if (reason) { result.excludedFiles.push({ file: path, reason }); continue; }
    if (path.endsWith('.rs')) scanRust(path, source, result);
    else scanTypeScript(path, source, result, classes);
  }
  const errorNames = new Set(BUILTIN_ERRORS);
  let changed = true;
  while (changed) {
    changed = false;
    for (const item of classes) if ((errorNames.has(item.superclass) || /(?:^|\.)\w*Error$/u.test(item.superclass)) && !errorNames.has(item.name)) { errorNames.add(item.name); changed = true; }
  }
  for (const item of classes) if (errorNames.has(item.superclass) || /(?:^|\.)\w*Error$/u.test(item.superclass)) {
    result.entries.push({ kind: 'error-class', ...location(item.file, item.source, item.node.getStart(item.ast)), name: item.name, superclass: item.superclass, source: compact(item.node.getText(item.ast)), actionable: false });
  }
  result.entries.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column || a.kind.localeCompare(b.kind));
  const seen = new Map();
  const messages = new Map();
  for (const entry of result.entries) {
    const key = `${entry.kind}:${entry.file}:${hash(entry.source).slice(0, 20)}`;
    const index = (seen.get(key) ?? 0) + 1;
    seen.set(key, index);
    entry.id = `${key}:${index}`;
    if (entry.kind === 'throw-error' && entry.message) {
      const group = messages.get(entry.message) ?? [];
      group.push({ file: entry.file, line: entry.line, constructor: entry.constructor });
      messages.set(entry.message, group);
    }
  }
  for (const [message, locations] of messages) if (locations.length > 1) result.duplicateCandidates.push({ status: 'BĂNUIALĂ', category: 'literal-error-message', basis: 'same literal error message; equal wording does not prove equal semantics', message, locations });
  const shapes = new Map();
  for (const item of classes) {
    if (!errorNames.has(item.superclass) && !/(?:^|\.)\w*Error$/u.test(item.superclass)) continue;
    const shape = `${item.superclass}:${item.node.members.map(member => compact(member.getText(item.ast)).replaceAll(item.name, '<ErrorClass>')).join(' ')}`;
    const locations = shapes.get(shape) ?? [];
    locations.push({ ...location(item.file, item.source, item.node.getStart(item.ast)), name: item.name });
    shapes.set(shape, locations);
  }
  for (const [shape, locations] of shapes) if (locations.length > 1) result.duplicateCandidates.push({ status: 'BĂNUIALĂ', category: 'error-class-shape', basis: 'same superclass and members after replacing the class name; runtime semantics and consumers require review', shape, locations });
  return result;
}

export function evaluateHygiene(entries, baseline = { ids: [] }, { ceilingIds = [], previousIds } = {}) {
  const ceiling = new Set(ceilingIds);
  const previous = previousIds && new Set(previousIds);
  const allowed = new Set();
  const warnings = [];
  for (const id of baseline.ids ?? []) {
    if (!ceiling.has(id) || (previous && !previous.has(id))) warnings.push({ kind: 'baseline-expansion', id });
    else allowed.add(id);
  }
  for (const entry of entries) if (entry.actionable && !allowed.has(entry.id)) warnings.push({ ...entry, kind: 'new-occurrence', occurrenceKind: entry.kind });
  return warnings;
}

function productFiles(root) {
  const files = [];
  const walk = path => {
    if (!existsSync(join(root, path))) return;
    for (const entry of readdirSync(join(root, path), { withFileTypes: true })) {
      const child = `${path}/${entry.name}`;
      if (entry.isDirectory()) { if (!['node_modules', 'target', '.next', '.git', 'dist', 'build'].includes(entry.name)) walk(child); }
      else if (entry.isFile() && /\.(?:[cm]?[jt]sx?|rs)$/u.test(entry.name)) files.push(child);
    }
  };
  for (const path of ROOTS) walk(path);
  for (const path of ROOT_FILES) if (existsSync(join(root, path))) files.push(path);
  return files.sort();
}

export function scanRepository(root) {
  const paths = productFiles(root);
  const result = scanSources(paths.map(path => ({ path, source: readFileSync(join(root, path), 'utf8') })));
  return { schemaVersion: 1, scope: { roots: ROOTS, rootFiles: ROOT_FILES, filesExamined: paths.length, method: 'TypeScript syntax tree; Rust lexical scan excluding strings/comments and cfg(test) or test items', limitations: ['This is an exhaustive inventory of the listed syntax in the declared source scope, not proof of defects or semantic equivalence.', 'Computed aliases, generated code, macro expansion and runtime behavior are not resolved.', 'An explanatory comment is evidence of an intended reason, not proof that the reason remains valid.'] }, counts: Object.fromEntries([...new Set(result.entries.map(x => x.kind))].sort().map(kind => [kind, result.entries.filter(x => x.kind === kind).length])), ...result };
}

function previousBaseline(root) {
  // Intersect every baseline version in the reachable history, so committing a restoration cannot reset the ratchet.
  const refs = ['HEAD', 'origin/main'].filter(ref => spawnSync('git', ['rev-parse', '--verify', ref], { cwd: root, stdio: 'ignore' }).status === 0);
  if (refs.length === 0) return undefined;
  const log = spawnSync('git', ['log', '--full-history', '--format=%H', ...refs, '--', BASELINE_PATH], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (log.status !== 0) throw new Error('istoricul baseline-ului nu poate fi citit');
  const commits = [...new Set(log.stdout.trim().split(/\s+/u).filter(Boolean))];
  let allowed;
  for (const commit of commits) {
    const git = spawnSync('git', ['show', `${commit}:${BASELINE_PATH}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    // A deletion after introduction removes every exemption; an older untouched commit is not in this path history.
    const ids = new Set(git.status === 0 ? JSON.parse(git.stdout).ids : []);
    allowed = allowed ? new Set([...allowed].filter(id => ids.has(id))) : ids;
  }
  return allowed && [...allowed];
}

function warningText(warning) {
  if (warning.kind === 'baseline-expansion') return `ASTRA-110 avertisment: excepția ${warning.id} extinde baseline-ul, elimin-o și repară apariția folosind mecanismul existent.`;
  if (warning.kind === 'checker-error') return `ASTRA-110 avertisment: verificarea nu s-a putut executa (${warning.message}), verifică dependențele și baseline-ul apoi rulează din nou.`;
  const where = `${warning.file}:${warning.line}`;
  if (warning.occurrenceKind === 'empty-catch') return `ASTRA-110 avertisment ${where}: catch-ul gol ascunde o eroare, trateaz-o prin mecanismul existent ori explică motivul ignorării în acel catch.`;
  if (warning.occurrenceKind === 'throw-error') return `ASTRA-110 avertisment ${where}: eroarea generică nouă poate pierde codul și contextul, verifică și reutilizează contractul de eroare existent când semantica o permite.`;
  return `ASTRA-110 avertisment ${where}: ieșirea directă nouă ${warning.occurrenceKind} ocolește jurnalul existent, folosește jurnalul ori documentează consumatorul dacă este protocol.`;
}

function main() {
  const args = process.argv.slice(2);
  const rootIndex = args.indexOf('--root');
  const root = resolve(rootIndex >= 0 ? args[rootIndex + 1] : join(HERE, '../..'));
  const inventory = scanRepository(root);
  if (args.includes('--inventory')) { process.stdout.write(`${JSON.stringify(inventory, null, 2)}\n`); return; }
  const baselineFile = join(root, BASELINE_PATH);
  const baseline = existsSync(baselineFile) ? JSON.parse(readFileSync(baselineFile, 'utf8')) : { ids: [] };
  const ceilingFile = join(HERE, 'legacy-ceiling.json');
  let ceilingIds = [];
  if (existsSync(ceilingFile)) {
    const bytes = readFileSync(ceilingFile, 'utf8');
    if (hash(bytes) !== CEILING_SHA256) throw new Error('plafonul legacy nu corespunde amprentei sigilate');
    ceilingIds = JSON.parse(bytes).ids;
  }
  const warnings = evaluateHygiene(inventory.entries, baseline, { ceilingIds, previousIds: previousBaseline(root) });
  for (const warning of warnings) process.stdout.write(`${warningText(warning)}\n`);
  process.stdout.write(`ASTRA-110: ${warnings.length} avertismente, ${inventory.entries.length} apariții inventariate; verificarea este informativă.\n`);
}

export function runHygiene() {
  try { main(); } catch (error) { process.stdout.write(`${warningText({ kind: 'checker-error', message: error instanceof Error ? error.message : String(error) })}\n`); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) runHygiene();
