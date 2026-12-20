import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

// Only changes in this parser (or the compiler) invalidate every stored record.
export const syntaxVersion = ts.version + ':' + createHash('sha256').update(readFileSync(new URL(import.meta.url))).digest('hex')
export const COD = /\.(?:[cm]?[jt]sx?)$/u
export const TEST = /(?:^|\/)(?:tests|teste|__tests__|scripts|tools)\/.*\.test\.[cm]?[jt]sx?$/u
export const GENERATED = /(?:^|\/)generated\/(?:.*\/)?(?:[\w.-]+\.)?manifest\.json$/u

export function contract(text) {
  const data = JSON.parse(text)
  const inputs = [
    data.source, data.profile, data.generator?.script ?? data.generator,
    data.owner?.exporter, ...Object.keys(data.sources ?? {}),
    ...Array.isArray(data.constants) ? data.constants.map(c => c.owner) : [],
  ].filter(item => typeof item === 'string')
  return { inputs, crate: data.owner?.crate, artifacts: Object.keys(data.artifacts ?? {}) }
}

/** Importuri la rulare și URL-uri locale de date, din sintaxă, fără comentarii și tipuri. */
export function cereri(text, cale = 'cod.tsx', { modulesOnly = false } = {}) {
  return referinte(text, cale, false, modulesOnly).importuri
}

export function referinte(text, cale, cautaMentiuni, modulesOnly = false) {
  if (!cautaMentiuni && !/\b(?:import|export|require|URL)\b/u.test(text)) return { importuri: [], mentiuni: [] }
  const gasite = new Set()
  const mentiuni = new Set()
  const sursa = ts.createSourceFile(cale, text, { languageVersion: ts.ScriptTarget.Latest, jsDocParsingMode: ts.JSDocParsingMode.ParseNone })
  const isTest = TEST.test(cale)
  const sabloane = []
  const scan = cautaMentiuni && /\b(?:readdir(?:Sync)?|opendir(?:Sync)?|glob(?:Sync)?|(?:source|tracked|list|collect|find|scan|walk)Files|walk(?:Dir|Tree)?|filesIn)\s*\(|['"]ls-files['"]/iu.test(text)
  const roots = scan ? new Set() : null
  const parts = scan ? new WeakSet() : null
  let dinamic = false
  const valori = new Map()
  function valoare(node) {
    if (!node) return
    if (ts.isStringLiteralLike(node)) return node.text
    if (ts.isIdentifier(node)) return valori.get(node.text)
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const a = valoare(node.left), b = valoare(node.right)
      if (a !== undefined && b !== undefined && a.length + b.length < 2048) return a + b
    }
  }
  if (cautaMentiuni) {
    for (const header of text.slice(0,1000).matchAll(/^\s*(?:\/\/|\/\*|\*)\s*@?generated\b([^\n]*)/gimu)) {
      for (const ref of header[1].matchAll(/\b(?:by|from)\s+[\x60'"]?(?:node )?([\w./-]+\.(?:[cm]?[jt]sx?|json|rs|ya?ml|toml))\b/giu)) {
        const name = ref[1]
        if (!name.startsWith('.')) mentiuni.add('@/' + name)
        mentiuni.add(name.startsWith('.') ? name : './' + name)
      }
    }
  }
  const adauga = node => {
    const spec = valoare(node)
    if (spec !== undefined) {
      gasite.add(spec)
      // Constant folding adds witnesses, but does not prove binding identity.
      if (!ts.isStringLiteralLike(node)) dinamic = true
    } else if (node && ts.isTemplateExpression(node)
      && /^(?:\.{1,2}|@)\/(?:[\w.-]+\/)*$/u.test(node.head.text)
      && /^\.[cm]?[jt]sx?$/u.test(node.templateSpans.at(-1).literal.text)) {
      sabloane.push([node.head.text, node.templateSpans.at(-1).literal.text])
    } else dinamic = true
  }
  const numaiTipuri = clause => clause && (ts.isNamedImports(clause) || ts.isNamedExports(clause))
    && clause.elements.length > 0 && clause.elements.every(x => x.isTypeOnly)
  function retineSegmente(apel) {
    const expresie = apel.expression
    if (!ts.isPropertyAccessExpression(expresie)
      || !['join', 'resolve'].includes(expresie.name.text)
      || !/^(?:path|nodePath)(?:\.(?:win32|posix))?$/u.test(expresie.expression.getText(sursa))) return
    const segmente = []
    for (let i = apel.arguments.length - 1; i >= 0 && ts.isStringLiteralLike(apel.arguments[i]); i--) {
      segmente.unshift(apel.arguments[i].text)
    }
    // A literal suffix of join/resolve is a single path. Treating each ".."
    // as a separate scan root makes repository-relative tools scan scripts/.
    if (scan && segmente.length > 1) {
      for (const arg of apel.arguments.slice(-segmente.length)) parts.add(arg)
      roots.add(segmente.join('/'))
    }
    const baza = apel.arguments[0]
    if (segmente.length && apel.arguments.length - segmente.length === 1 && ts.isIdentifier(baza)
      && /^(?:repo|repoRoot|repositoryRoot)$/u.test(baza.text)) {
      mentiuni.add('@/' + segmente.join('/'))
    } else if (segmente.length > 1) mentiuni.add(segmente.join('/'))
  }
  function viziteaza(node) {
    if (scan && ts.isBinaryExpression(node)
      && (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken
        || node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
      for (const arg of [node.left, node.right]) {
        if (ts.isStringLiteralLike(arg) && (arg.text === '.' || arg.text === '..')) parts.add(arg)
      }
    }
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause
      if (!clause?.isTypeOnly && (clause?.name || !numaiTipuri(clause?.namedBindings))) adauga(node.moduleSpecifier)
      return
    }
    if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && !node.isTypeOnly && !numaiTipuri(node.exportClause)) adauga(node.moduleSpecifier)
      return
    }
    if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) adauga(node.moduleReference.expression)
      return
    }
    if (ts.isTypeNode(node)) return
    if (cautaMentiuni && ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const v = valoare(node.initializer)
      if (v !== undefined) {
        valori.set(node.name.text, v)
        if (v.includes('/')) { mentiuni.add(v); roots?.add(v) }
      }
    }
    if (cautaMentiuni && ts.isStringLiteralLike(node) && node.text.length < 1024
      && (/[\\/]/u.test(node.text) || (scan && /^[\w.*-]+$/u.test(node.text)) || (isTest && node.text.length >= 8))) {
      mentiuni.add(node.text)
      if (scan && !parts.has(node)) roots.add(node.text)
    }
    if (ts.isCallExpression(node)) {
      if (cautaMentiuni) retineSegmente(node)
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || ts.isIdentifier(node.expression) && node.expression.text === 'require'
        || ts.isPropertyAccessExpression(node.expression) && ['resolve','require'].includes(node.expression.name.text)
          && (modulesOnly ? ['module.require'] : ['require.resolve', 'module.require', 'import.meta.resolve']).includes(node.expression.getText(sursa))) adauga(node.arguments[0])
    } else if (!modulesOnly && ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'URL') {
      const context = node.arguments?.[1]
      if (context && ts.isPropertyAccessExpression(context) && context.name.text === 'url'
        && ts.isMetaProperty(context.expression) && context.expression.keywordToken === ts.SyntaxKind.ImportKeyword) {
        adauga(node.arguments[0])
      }
    }
    ts.forEachChild(node, viziteaza)
  }
  viziteaza(sursa)
  return { importuri: [...gasite], mentiuni: [...mentiuni], dinamic, sabloane, roots: roots ? [...roots] : undefined }
}
