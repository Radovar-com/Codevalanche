import ts from 'typescript'

type ModuleRequest = Readonly<{ specifier: string; start: number; end: number }>
const cache = new Map<string, readonly ModuleRequest[]>()

export function requiresCommonJsTranspile(file: string, source: string): boolean {
  return /\.(?:tsx?|mts|cts|mjs)$/u.test(file)
    || ts.isExternalModule(ts.createSourceFile(file, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS))
}

/** Only the factory's free require is a dependency. Locally bound functions,
 * methods, comments and strings must retain their own meaning. */
export function commonJsModuleRequests(source: string): readonly ModuleRequest[] {
  const cached = cache.get(source)
  if (cached) return cached
  const fileName = 'component-bundle.js'
  const options: ts.CompilerOptions = { allowJs: true, noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.ESNext }
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ESNext, true, ts.ScriptKind.JS)
  const host = ts.createCompilerHost(options)
  host.getSourceFile = name => name.endsWith(fileName) ? file : undefined
  host.fileExists = name => name.endsWith(fileName)
  host.readFile = name => name.endsWith(fileName) ? source : undefined
  const checker = ts.createProgram([fileName], options, host).getTypeChecker()
  const requests: ModuleRequest[] = []
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require'
      && !checker.getSymbolAtLocation(node.expression)?.declarations?.length) {
      const argument = node.arguments[0]
      if (argument && ts.isStringLiteralLike(argument)) requests.push({ specifier: argument.text, start: argument.getStart(file), end: argument.getEnd() })
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  if (cache.size >= 512) cache.delete(cache.keys().next().value!)
  cache.set(source, requests)
  return requests
}

export function rewriteCommonJsModuleRequests(source: string, resolve: (specifier: string) => string): string {
  let result = source
  for (const request of [...commonJsModuleRequests(source)].reverse()) {
    result = result.slice(0, request.start) + JSON.stringify(resolve(request.specifier)) + result.slice(request.end)
  }
  return result
}
