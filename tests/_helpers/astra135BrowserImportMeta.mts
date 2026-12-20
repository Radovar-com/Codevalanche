import ts from 'typescript'

/** These factories execute in the fixture's script document rather than as
 * separately hosted ESM files. Keep URL metadata valid in that browser realm. */
export const browserImportMetaTransformer: ts.TransformerFactory<ts.SourceFile> = context => source => {
  const factory = context.factory
  const name = factory.createUniqueName('__componentImportMeta')
  let used = false
  const visit: ts.Visitor = node => {
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      used = true
      return name
    }
    return ts.visitEachChild(node, visit, context)
  }
  const visited = ts.visitNode(source, visit) as ts.SourceFile
  if (!used) return source
  const document = factory.createPropertyAccessExpression(factory.createIdentifier('globalThis'), 'document')
  const currentScript = factory.createPropertyAccessChain(document, factory.createToken(ts.SyntaxKind.QuestionDotToken), 'currentScript')
  const scriptUrl = factory.createPropertyAccessChain(currentScript, factory.createToken(ts.SyntaxKind.QuestionDotToken), 'src')
  const baseUrl = factory.createPropertyAccessChain(document, factory.createToken(ts.SyntaxKind.QuestionDotToken), 'baseURI')
  const url = factory.createBinaryExpression(scriptUrl, factory.createToken(ts.SyntaxKind.BarBarToken), baseUrl)
  const declaration = factory.createVariableStatement(undefined, factory.createVariableDeclarationList([
    factory.createVariableDeclaration(name, undefined, undefined, factory.createObjectLiteralExpression([
      factory.createPropertyAssignment('url', url),
    ])),
  ], ts.NodeFlags.Const))
  let directives = 0
  for (const statement of visited.statements) {
    if (!ts.isExpressionStatement(statement) || !ts.isStringLiteral(statement.expression)) break
    directives++
  }
  return factory.updateSourceFile(visited, [
    ...visited.statements.slice(0, directives), declaration, ...visited.statements.slice(directives),
  ])
}
