import assert from "node:assert/strict"
import fs from "node:fs/promises"
import path from "node:path"
import ts from "typescript"

/** Keep the catalog's retirement predicate real in isolated picker UI mounts. */
export async function compileCodevalancheModelPickerRetirementPort(): Promise<string> {
  const file = path.join(process.cwd(), "app/studio/_components/codevalancheStudioModelPickerCatalog.ts")
  const source = ts.createSourceFile(file, await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true)
  const statements = source.statements.filter(statement =>
    ts.isVariableStatement(statement)
      ? statement.declarationList.declarations.some(declaration => declaration.name.getText(source) === "RETIRED_PICKER_MODELS")
      : ts.isFunctionDeclaration(statement) && statement.name?.text === "isCodevalancheStudioRetiredPickerModel",
  )
  assert.equal(statements.length, 2, "the isolated port must compile the production set and predicate")
  return ts.transpileModule(statements.map(statement => statement.getText(source)).join("\n"), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
}

/**
 * Connections added a configured-connection mode to the picker (`onSelectRunModelChoice` +
 * `configuredConnectionInventory`). The picker filters EVERY catalog row through the pure
 * `isAgentChatConfiguredPickerBinding`, so that predicate compiles from production here. The row
 * listing and the native-default options belong to the Connections mode, which these isolated
 * mounts never enable: they answer "no rows" for an absent inventory and fail loudly otherwise.
 */
export async function codevalancheModelPickerConnectionsPortModules(): Promise<Record<string, string>> {
  const file = path.join(process.cwd(), "app/studio/_components/containers/agentChatNativeDefaultSelection.ts")
  const source = ts.createSourceFile(file, await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true)
  const predicate = source.statements.filter(statement =>
    ts.isFunctionDeclaration(statement) && statement.name?.text === "isAgentChatConfiguredPickerBinding")
  assert.equal(predicate.length, 1, "the isolated port must compile the production binding predicate")
  const compiled = ts.transpileModule(predicate[0]!.getText(source), {
    fileName: file,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const unmounted = `(name) => { throw new Error("isolated picker mount: Connections mode (" + name + ") is not exercised here") }`
  return {
    "./containers/agentChatNativeDefaultSelection.ts": `${compiled}
      const unmounted = ${unmounted};
      exports.listAgentChatConfiguredPickerRows = (inventory) => inventory?.entries?.length ? unmounted("listAgentChatConfiguredPickerRows") : [];
      exports.matchesAgentChatConfiguredPickerChoice = () => unmounted("matchesAgentChatConfiguredPickerChoice");
    `,
    // Outside a coordinator the picker reads no coordinator surface.
    "./codevalancheStudioCoordinatorContext.tsx": "exports.useCodevalancheStudioCoordinator = () => null;",
    "./CodevalancheStudioNativeDefaultModelOptions.tsx": `
      exports.CodevalancheStudioNativeDefaultModelOptions = () => (${unmounted})("CodevalancheStudioNativeDefaultModelOptions");
    `,
  }
}
