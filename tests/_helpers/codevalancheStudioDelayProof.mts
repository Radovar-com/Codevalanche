import { readFileSync, existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import ts from "typescript"

export type DelayReader = (file: string) => string

/**
 * One timer analysis is synchronous, so the file system cannot change underneath it. While it runs, the
 * repository's own default lookups (does this module path exist? what does this file say?) are answered once
 * per path instead of once per call site: the scan of the Studio sources asked the same few hundred paths
 * hundreds of thousands of times. Outside an analysis nothing is shared, an injected reader is never wrapped,
 * and a read that fails is not remembered.
 */
type DelayAnalysisScope = { readonly resolved: Map<string, string | null>; readonly texts: Map<string, string> }
let delayAnalysisScope: DelayAnalysisScope | null = null
export function withDelayAnalysisScope<T>(work: () => T): T {
  if (delayAnalysisScope) return work()
  delayAnalysisScope = { resolved: new Map(), texts: new Map() }
  try {
    return work()
  } finally {
    delayAnalysisScope = null
  }
}
export const readDelaySource: DelayReader = file => {
  const scope = delayAnalysisScope
  const known = scope?.texts.get(file)
  if (known !== undefined) return known
  const text = readFileSync(file, "utf8")
  scope?.texts.set(file, text)
  return text
}
const readSource: DelayReader = readDelaySource
const parsedSources = new Map<string, { text: string; tree: ts.SourceFile }>()
function sourceTree(file: string, reader: DelayReader): ts.SourceFile {
  const text = reader(file)
  const cached = parsedSources.get(file)
  if (cached?.text === text) return cached.tree
  const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
  if (parsedSources.size >= 2048) parsedSources.delete(parsedSources.keys().next().value!)
  parsedSources.set(file, { text, tree })
  return tree
}
const unwrap = (node: ts.Node): ts.Node => {
  while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node) || ts.isSatisfiesExpression(node)) node = node.expression
  return node
}
const propertyName = (node: ts.Node | undefined): string | null => node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : null

const isFileSync = (file: string) => existsSync(file) && statSync(file).isFile()

export function resolveDelayModule(owner: string, specifier: string): string | null {
  const initial = specifier.startsWith("@/") ? path.resolve(process.cwd(), specifier.slice(2))
    : specifier.startsWith(".") ? path.resolve(path.dirname(owner), specifier) : null
  if (!initial) return null
  const scope = delayAnalysisScope
  if (scope?.resolved.has(initial)) return scope.resolved.get(initial) ?? null
  let resolved: string | null = null
  // A folder import (`@/lib/codevalanche/server/http`) resolves to its index
  // file, as the bundler does; reading the folder itself threw EISDIR.
  for (const suffix of ["", ".ts", ".tsx", ".cjs", ".js", ".mts", "/index.ts", "/index.tsx", "/index.js"]) if (isFileSync(initial + suffix)) { resolved = initial + suffix; break }
  scope?.resolved.set(initial, resolved)
  return resolved
}

function localDeclaration(node: ts.Identifier): ts.Node | null {
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (ts.isFunctionLike(scope)) {
      const parameter = scope.parameters.find(p => ts.isIdentifier(p.name) && p.name.text === node.text)
      if (parameter) return parameter
    }
    if (ts.isBlock(scope) || ts.isSourceFile(scope)) {
      for (const statement of scope.statements) {
        if (ts.isVariableStatement(statement)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.name.text === node.text) return declaration
        if (ts.isImportDeclaration(statement) && statement.importClause) {
          const bindings = statement.importClause.namedBindings
          if (bindings && ts.isNamedImports(bindings)) for (const element of bindings.elements) if (element.name.text === node.text) return element
          if (bindings && ts.isNamespaceImport(bindings) && bindings.name.text === node.text) return bindings
        }
      }
    }
  }
  return null
}

export function importedDelayTarget(identifier: ts.Identifier, reader: DelayReader = readSource): { file: string; name: string; source: ts.SourceFile } | null {
  const declaration = localDeclaration(identifier)
  if (!declaration || !ts.isImportSpecifier(declaration)) return null
  const imported = declaration.parent.parent.parent
  if (!ts.isImportDeclaration(imported) || !ts.isStringLiteral(imported.moduleSpecifier)) return null
  const file = resolveDelayModule(identifier.getSourceFile().fileName, imported.moduleSpecifier.text)
  if (!file) return null
  return { file, name: (declaration.propertyName ?? declaration.name).text, source: sourceTree(file, reader) }
}

export function pureDelayValues(expression: ts.Node, reader: DelayReader = readSource, seen = new Set<string>(), depth = 0): number[] | null {
  const node = unwrap(expression)
  if (depth > 16) return null
  const evaluate = (child: ts.Node): number[] | null => pureDelayValues(child, reader, seen, depth + 1)
  const valid = (values: number[]) => values.every(Number.isFinite) ? values : null
  if (ts.isNumericLiteral(node)) return valid([Number(node.text.replaceAll("_", ""))])
  if (ts.isPrefixUnaryExpression(node)) {
    const values = evaluate(node.operand)
    if (!values || ![ts.SyntaxKind.MinusToken, ts.SyntaxKind.PlusToken].includes(node.operator)) return null
    return valid(values.map(n => node.operator === ts.SyntaxKind.MinusToken ? -n : n))
  }
  if (ts.isIdentifier(node)) {
    const identity = `${node.getSourceFile().fileName}:${node.text}:${node.pos}`
    if (seen.has(identity)) return null
    const next = new Set(seen).add(identity)
    const declaration = localDeclaration(node)
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const)) return pureDelayValues(declaration.initializer, reader, next, depth + 1)
    const imported = importedDelayTarget(node, reader)
    return imported ? exportedDelayValues(imported.file, imported.name, reader, next, depth + 1) : null
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const declaration = localDeclaration(node.expression)
    if (declaration && ts.isNamespaceImport(declaration)) {
      const imported = declaration.parent.parent
      if (ts.isImportDeclaration(imported) && ts.isStringLiteral(imported.moduleSpecifier)) {
        const file = resolveDelayModule(node.getSourceFile().fileName, imported.moduleSpecifier.text)
        return file ? exportedDelayValues(file, node.name.text, reader, seen, depth + 1) : null
      }
    }
  }
  if (ts.isConditionalExpression(node)) {
    const left = evaluate(node.whenTrue), right = evaluate(node.whenFalse)
    return left && right ? valid([...left, ...right]) : null
  }
  if (ts.isBinaryExpression(node)) {
    const left = evaluate(node.left), right = evaluate(node.right)
    if (!left || !right) return null
    const kind = node.operatorToken.kind
    if (kind === ts.SyntaxKind.QuestionQuestionToken || kind === ts.SyntaxKind.BarBarToken) return valid([...left, ...right])
    const operation = kind === ts.SyntaxKind.PlusToken ? (a: number,b: number)=>a+b : kind === ts.SyntaxKind.MinusToken ? (a: number,b: number)=>a-b
      : kind === ts.SyntaxKind.AsteriskToken ? (a: number,b: number)=>a*b : kind === ts.SyntaxKind.SlashToken ? (a: number,b: number)=>a/b : null
    return operation ? valid(left.flatMap(a=>right.map(b=>operation(a,b)))) : null
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === "Math" && !localDeclaration(node.expression.expression)) {
    const all = node.arguments.map(evaluate)
    if (!all.length || all.some(values=>values === null)) return null
    const values = (all as number[][]).flat()
    if (node.expression.name.text === "min") return valid([Math.min(...values)])
    if (node.expression.name.text === "max") return valid([Math.max(...values)])
    const fn = node.expression.name.text === "floor" ? Math.floor : node.expression.name.text === "ceil" ? Math.ceil : node.expression.name.text === "round" ? Math.round : null
    return fn && all.length === 1 ? valid(values.map(fn)) : null
  }
  return null
}

export function exportedDelayValues(file: string, name: string, reader: DelayReader = readSource, seen = new Set<string>(), depth = 0): number[] | null {
  const identity = `${file}#${name}`
  if (depth > 16 || seen.has(identity)) return null
  const next = new Set(seen).add(identity)
  const tree = sourceTree(file, reader)
  for (const statement of tree.statements) {
    if (ts.isVariableStatement(statement) && statement.modifiers?.some(m=>m.kind === ts.SyntaxKind.ExportKeyword)) for (const declaration of statement.declarationList.declarations) if (ts.isIdentifier(declaration.name) && declaration.name.text === name && declaration.initializer && (statement.declarationList.flags & ts.NodeFlags.Const)) return pureDelayValues(declaration.initializer, reader, next, depth + 1)
    if (ts.isExportDeclaration(statement) && statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      const element = statement.exportClause.elements.find(e=>e.name.text === name)
      if (element) {
        const exportedName = (element.propertyName ?? element.name).text
        if (statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)) {
          const target = resolveDelayModule(file, statement.moduleSpecifier.text)
          return target ? exportedDelayValues(target, exportedName, reader, next, depth + 1) : null
        }
        return pureDelayValues(element.propertyName ?? element.name, reader, next, depth + 1)
      }
    }
    if (ts.isExpressionStatement(statement) && ts.isBinaryExpression(statement.expression) && statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken && statement.expression.left.getText(tree) === "module.exports") {
      const object = unwrap(statement.expression.right)
      if (!ts.isObjectLiteralExpression(object)) return null
      const property = object.properties.find(p=>(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && propertyName(p.name) === name)
      if (!property) return null
      if (ts.isPropertyAssignment(property)) return pureDelayValues(property.initializer, reader, next, depth + 1)
      if (ts.isShorthandPropertyAssignment(property)) return pureDelayValues(property.name, reader, next, depth + 1)
    }
  }
  return null
}

const walk = (root: ts.Node, visit: (node: ts.Node) => void) => { visit(root); ts.forEachChild(root, child=>walk(child, visit)) }
const functionOwner = (node: ts.Node): ts.FunctionDeclaration | null => {
  for (let current: ts.Node | undefined = node; current; current = current.parent) if (ts.isFunctionDeclaration(current)) return current
  return null
}
const objectProperty = (object: ts.Node | undefined, name: string): ts.Expression | "missing" | null => {
  if (!object) return "missing"
  object = unwrap(object)
  if (!ts.isObjectLiteralExpression(object) || object.properties.some(ts.isSpreadAssignment)) return null
  const property = object.properties.find(p=>(ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && propertyName(p.name)===name)
  if (!property) return "missing"
  return ts.isPropertyAssignment(property) ? property.initializer : ts.isShorthandPropertyAssignment(property) ? property.name : null
}
const constInitializer = (node: ts.Identifier): ts.Expression | null => {
  const declaration = localDeclaration(node)
  return declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isVariableDeclarationList(declaration.parent) && (declaration.parent.flags & ts.NodeFlags.Const) ? declaration.initializer : null
}
const exportedFunction = (file: string, name: string, reader: DelayReader): ts.FunctionDeclaration | null => {
  const source = sourceTree(file, reader)
  return source.statements.find((n): n is ts.FunctionDeclaration=>ts.isFunctionDeclaration(n)&&n.name?.text===name&&!!n.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)) ?? null
}
const memberOf = (node: ts.Node, owner: string, name: string) => ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && node.expression.text===owner && node.name.text===name

/** A callback is bound only by the actual imported factory's schedule call and caller's object. */
export function clockCallbackDelay(parameter: ts.ParameterDeclaration, evaluate: (node: ts.Node)=>readonly number[] | null, reader: DelayReader = readSource): number[] | null {
  const callback = parameter.parent
  if (!ts.isArrowFunction(callback) && !ts.isFunctionExpression(callback)) return null
  if (!ts.isPropertyAssignment(callback.parent) || propertyName(callback.parent.name)!=="schedule" || !ts.isObjectLiteralExpression(callback.parent.parent)) return null
  const object = callback.parent.parent
  const call = object.parent
  if (!ts.isCallExpression(call) || call.arguments[0]!==object || !ts.isIdentifier(call.expression) || callback.parameters[1]!==parameter) return null
  const target = importedDelayTarget(call.expression,reader)
  if (!target) return null
  const factory = exportedFunction(target.file,target.name,reader)
  if (!factory?.body || factory.parameters.length!==1 || !ts.isIdentifier(factory.parameters[0]!.name)) return null
  const io = factory.parameters[0]!.name.text
  const scheduled: ts.CallExpression[]=[]
  walk(factory.body,node=>{if(ts.isCallExpression(node)&&memberOf(node.expression,io,"schedule"))scheduled.push(node)})
  if (scheduled.length!==1 || scheduled[0]!.arguments.length!==2) return null
  const delay = unwrap(scheduled[0]!.arguments[1]!)
  if (!ts.isIdentifier(delay)) return pureDelayValues(delay,reader)
  const initializer = constInitializer(delay)
  if (!initializer || !ts.isConditionalExpression(initializer) || !memberOf(initializer.whenTrue,io,"tickMs")) return null
  const terms: ts.Node[]=[]
  const flatten = (node: ts.Node) => { if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.AmpersandAmpersandToken){flatten(node.left);flatten(node.right)}else terms.push(node) }
  flatten(initializer.condition)
  const isType = (node: ts.Node) => ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.EqualsEqualsEqualsToken&&ts.isTypeOfExpression(node.left)&&memberOf(node.left.expression,io,"tickMs")&&ts.isStringLiteral(node.right)&&node.right.text==="number"
  const isFinite = (node: ts.Node) => ts.isCallExpression(node)&&ts.isPropertyAccessExpression(node.expression)&&ts.isIdentifier(node.expression.expression)&&node.expression.expression.text==="Number"&&node.expression.name.text==="isFinite"&&node.arguments.length===1&&memberOf(node.arguments[0]!,io,"tickMs")
  const positive = (node: ts.Node) => ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.GreaterThanToken&&memberOf(node.left,io,"tickMs")&&ts.isNumericLiteral(node.right)&&Number(node.right.text)===0
  if(terms.length!==3||!terms.some(isType)||!terms.some(isFinite)||!terms.some(positive))return null
  const fallback=pureDelayValues(initializer.whenFalse,reader)
  if(!fallback)return null
  const override=objectProperty(object,"tickMs")
  if(override==="missing")return fallback
  if(!override)return null
  const values=evaluate(override)
  if(!values||!values.length)return null
  return values.flatMap(value=>Number.isFinite(value)&&value>0?[value]:fallback)
}

function studioSources(): string[] {
  const found:string[]=[]
  const visit=(directory:string)=>{
    if(!existsSync(directory))return
    for(const entry of readdirSync(directory,{withFileTypes:true})){
      const file=path.join(directory,entry.name)
      if(entry.isDirectory())visit(file)
      else if(/\.(?:ts|tsx)$/u.test(entry.name))found.push(file)
    }
  }
  visit(path.join(process.cwd(),"app","studio"))
  return found
}
function referencedFunction(expression: ts.Node, reader: DelayReader, depth=0): { file:string; name:string } | null {
  expression=unwrap(expression)
  if(depth>8)return null
  if(ts.isIdentifier(expression)){
    const imported=importedDelayTarget(expression,reader)
    if(imported)return imported
    const initializer=constInitializer(expression)
    return initializer?referencedFunction(initializer,reader,depth+1):null
  }
  if(ts.isPropertyAccessExpression(expression)&&ts.isIdentifier(expression.expression)){
    const declaration=localDeclaration(expression.expression)
    if(declaration&&ts.isNamespaceImport(declaration)){
      const imported=declaration.parent.parent
      if(ts.isImportDeclaration(imported)&&ts.isStringLiteral(imported.moduleSpecifier)){
        const file=resolveDelayModule(expression.getSourceFile().fileName,imported.moduleSpecifier.text)
        if(file)return {file,name:expression.name.text}
      }
    }
  }
  return null
}

/** Derive the minimum from every live reader, never from the minimum helper's name. */
export function subscriberMinimumDelay(expression: ts.Expression, reader: DelayReader = readSource): number[] | null {
  expression=unwrap(expression) as ts.Expression
  if(!ts.isCallExpression(expression)||!ts.isIdentifier(expression.expression)||expression.arguments.length!==1)return null
  const target=importedDelayTarget(expression.expression,reader)
  if(!target)return null
  const resolver=exportedFunction(target.file,target.name,reader)
  if(!resolver?.body||resolver.parameters.length!==1||!ts.isIdentifier(resolver.parameters[0]!.name))return null
  const requested=resolver.parameters[0]!.name.text
  const statements=resolver.body.statements
  if(statements.length!==3||!ts.isVariableStatement(statements[0]!)||!ts.isIfStatement(statements[1]!)||!ts.isReturnStatement(statements[2]!))return null
  const declaration=statements[0]!.declarationList.declarations[0]
  const filter=declaration?.initializer
  if(!declaration||!ts.isIdentifier(declaration.name)||!filter||!ts.isCallExpression(filter)||!memberOf(filter.expression,requested,"filter")||filter.arguments.length!==1)return null
  const emptyBranch=statements[1]!
  if(!ts.isBinaryExpression(emptyBranch.expression)||emptyBranch.expression.operatorToken.kind!==ts.SyntaxKind.EqualsEqualsEqualsToken||!memberOf(emptyBranch.expression.left,declaration.name.text,"length")||!ts.isNumericLiteral(emptyBranch.expression.right)||Number(emptyBranch.expression.right.text)!==0||!ts.isReturnStatement(emptyBranch.thenStatement)||emptyBranch.thenStatement.expression?.kind!==ts.SyntaxKind.NullKeyword||emptyBranch.elseStatement)return null
  const predicate=filter.arguments[0]!
  if(!ts.isArrowFunction(predicate)||predicate.parameters.length!==1||!ts.isIdentifier(predicate.parameters[0]!.name)||!ts.isBinaryExpression(predicate.body)||predicate.body.operatorToken.kind!==ts.SyntaxKind.AmpersandAmpersandToken)return null
  const ms=predicate.parameters[0]!.name.text
  const finite=predicate.body.left,positive=predicate.body.right
  if(!ts.isCallExpression(finite)||finite.expression.getText(resolver.getSourceFile())!=="Number.isFinite"||finite.arguments[0]?.getText(resolver.getSourceFile())!==ms||!ts.isBinaryExpression(positive)||positive.operatorToken.kind!==ts.SyntaxKind.GreaterThanToken||positive.left.getText(resolver.getSourceFile())!==ms||!ts.isNumericLiteral(positive.right)||Number(positive.right.text)!==0)return null
  const returned=statements[2]!.expression
  if(!returned||!ts.isCallExpression(returned)||returned.expression.getText(resolver.getSourceFile())!=="Math.min"||returned.arguments.length!==1||!ts.isSpreadElement(returned.arguments[0]!)||returned.arguments[0]!.expression.getText(resolver.getSourceFile())!==declaration.name.text)return null
  const argument=expression.arguments[0]!
  if(!ts.isArrayLiteralExpression(argument)||argument.elements.length!==1||!ts.isSpreadElement(argument.elements[0]!))return null
  const values=argument.elements[0]!.expression
  if(!ts.isCallExpression(values)||!ts.isPropertyAccessExpression(values.expression)||values.expression.name.text!=="values"||!ts.isIdentifier(values.expression.expression)||values.arguments.length)return null
  const mapName=values.expression.expression.text
  const mapDeclaration=localDeclaration(values.expression.expression)
  if(!mapDeclaration||!ts.isVariableDeclaration(mapDeclaration)||!mapDeclaration.initializer||!ts.isNewExpression(mapDeclaration.initializer)||mapDeclaration.initializer.expression.getText(expression.getSourceFile())!=="Map")return null
  const source=expression.getSourceFile()
  const writers:{fn:ts.FunctionDeclaration;parameter?:number;option?:string;fallback:ts.Expression}[]=[]
  let invalid=false
  walk(source,node=>{
    if(!ts.isCallExpression(node)||!ts.isPropertyAccessExpression(node.expression)||!ts.isIdentifier(node.expression.expression)||node.expression.expression.text!==mapName||localDeclaration(node.expression.expression)!==mapDeclaration||node.expression.name.text!=="set")return
    const fn=functionOwner(node)
    if(!fn?.name||!fn.modifiers?.some(m=>m.kind===ts.SyntaxKind.ExportKeyword)||node.arguments.length!==2){invalid=true;return}
    const delay=node.arguments[1]!
    if(!ts.isIdentifier(delay)){invalid=true;return}
    const bound=localDeclaration(delay)
    if(bound&&ts.isParameter(bound)&&bound.parent===fn&&bound.initializer){writers.push({fn,parameter:fn.parameters.indexOf(bound),fallback:bound.initializer});return}
    const init=constInitializer(delay)
    if(!init||!ts.isBinaryExpression(init)||init.operatorToken.kind!==ts.SyntaxKind.QuestionQuestionToken||!ts.isPropertyAccessExpression(init.left)||!ts.isIdentifier(init.left.expression)){invalid=true;return}
    const inputExpression=init.left.expression
    const parameter=fn.parameters.findIndex(p=>ts.isIdentifier(p.name)&&p.name.text===inputExpression.getText(source))
    if(parameter<0){invalid=true;return}
    writers.push({fn,parameter,option:init.left.name.text,fallback:init.right})
  })
  if(invalid||writers.length!==2)return null
  const cadences:number[]=[]
  for(const writer of writers){
    const fallback=pureDelayValues(writer.fallback,reader)
    if(!fallback)return null
    let calls=0
    for(const file of studioSources()){
      const tree=sourceTree(file,reader)
      walk(tree,node=>{
        if(!ts.isCallExpression(node))return
        const referenced=referencedFunction(node.expression,reader)
        if(!referenced||path.resolve(referenced.file)!==path.resolve(source.fileName)||referenced.name!==writer.fn.name!.text)return
        calls++
        const arg=node.arguments[writer.parameter!]
        const value=writer.option?objectProperty(arg,writer.option):arg??"missing"
        const observed=value==="missing"?fallback:value?pureDelayValues(value,reader):null
        if(!observed||!observed.length||observed.some(n=>!Number.isFinite(n)||n<=0)){invalid=true;return}
        cadences.push(...observed)
      })
    }
    if(calls===0)return null
  }
  return invalid||cadences.length===0?null:[Math.min(...cadences)]
}

export const MISSING_OPTION = "missing-option" as const
export function callerOptionDelay(expression: ts.PropertyAccessExpression, reader: DelayReader = readSource, depth = 0): number[] | typeof MISSING_OPTION | null {
  if(depth>12)return null
  if(!ts.isIdentifier(expression.expression))return null
  const parameter=localDeclaration(expression.expression)
  if(!parameter||!ts.isParameter(parameter)||!ts.isFunctionDeclaration(parameter.parent)||!parameter.parent.name)return null
  const fn=parameter.parent
  const index=fn.parameters.indexOf(parameter)
  const source=expression.getSourceFile()
  const cadences:number[]=[]
  let missing=false,invalid=false,calls=0
  for(const file of studioSources()){
    const tree=sourceTree(file,reader)
    walk(tree,node=>{
      if(!ts.isCallExpression(node))return
      const referenced=referencedFunction(node.expression,reader)
      const sameFile=path.resolve(file)===path.resolve(source.fileName)&&ts.isIdentifier(node.expression)&&node.expression.text===fn.name!.text
      if(!sameFile&&(!referenced||path.resolve(referenced.file)!==path.resolve(source.fileName)||referenced.name!==fn.name!.text))return
      calls++
      const option=objectProperty(node.arguments[index],expression.name.text)
      if(option==="missing"){missing=true;return}
      const forwarded=option && ts.isPropertyAccessExpression(option) ? callerOptionDelay(option,reader,depth+1) : null
      if(forwarded===MISSING_OPTION){missing=true;return}
      const values=Array.isArray(forwarded)?forwarded:option?pureDelayValues(option,reader):null
      if(!values?.length){invalid=true;return}
      cadences.push(...values)
    })
  }
  // With no reachable caller there is no actual supplied override; retain the
  // explicit default for this dormant helper. Every newly added caller is read
  // above and must prove its override, including the 100ms/unknown mutations.
  if(calls===0)return MISSING_OPTION
  if(invalid)return null
  if(missing&&cadences.length)return null
  return missing?MISSING_OPTION:cadences
}

/** A numeric reset/increment counter is bounded by its observed finite exit guard. */
export function boundedCounterMinimum(identifier: ts.Identifier, reader: DelayReader = readSource): number[] | null {
  const declaration=localDeclaration(identifier)
  if(!declaration||!ts.isVariableDeclaration(declaration)||!declaration.initializer)return null
  const initial=pureDelayValues(declaration.initializer,reader)
  if(!initial?.length||initial.some(n=>n<0||!Number.isSafeInteger(n)))return null
  let body:ts.Node=declaration
  while(body.parent&&!ts.isFunctionLike(body))body=body.parent
  if(!ts.isFunctionLike(body))return null
  let guarded=false,invalid=false,writes=0
  const name=identifier.text
  walk(body,node=>{
    if(ts.isIfStatement(node)&&ts.isBinaryExpression(node.expression)&&node.expression.operatorToken.kind===ts.SyntaxKind.GreaterThanEqualsToken&&ts.isIdentifier(node.expression.left)&&node.expression.left.text===name){
      let limit:ts.Node=node.expression.right
      if(ts.isIdentifier(limit)){const init=constInitializer(limit);if(init)limit=init}
      let bounds=pureDelayValues(limit,reader)
      if(ts.isBinaryExpression(limit)&&limit.operatorToken.kind===ts.SyntaxKind.QuestionQuestionToken&&ts.isPropertyAccessExpression(limit.left)&&callerOptionDelay(limit.left,reader)===MISSING_OPTION)bounds=pureDelayValues(limit.right,reader)
      const branch=node.thenStatement
      const exits=ts.isReturnStatement(branch)||ts.isThrowStatement(branch)||(ts.isBlock(branch)&&branch.statements.some(statement=>ts.isReturnStatement(statement)||ts.isThrowStatement(statement)))
      if(exits&&bounds?.length&&bounds.every(n=>Number.isSafeInteger(n)&&n>0&&n<1_000_000))guarded=true
    }
    if(ts.isBinaryExpression(node)&&node.operatorToken.kind===ts.SyntaxKind.EqualsToken&&ts.isIdentifier(node.left)&&node.left.text===name&&localDeclaration(node.left)===declaration){
      writes++
      const valid=(value:ts.Node):boolean=>{
        if(ts.isNumericLiteral(value))return Number(value.text)>=0&&Number.isSafeInteger(Number(value.text))
        if(ts.isConditionalExpression(value))return valid(value.whenTrue)&&valid(value.whenFalse)
        return ts.isBinaryExpression(value)&&value.operatorToken.kind===ts.SyntaxKind.PlusToken&&ts.isIdentifier(value.left)&&value.left.text===name&&ts.isNumericLiteral(value.right)&&Number(value.right.text)>0&&Number.isSafeInteger(Number(value.right.text))
      }
      if(!valid(node.right))invalid=true
    }
  })
  return guarded&&writes>0&&!invalid?[Math.min(...initial,0)]:null
}
