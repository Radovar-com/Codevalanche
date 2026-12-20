import { readFile } from "node:fs/promises"
import ts from "typescript"

/** Load browser-safe redaction and failure display dependencies into a closed fixture registry. */
export async function buildCodevalancheSecretShapeBrowserModules(): Promise<Record<string, string>> {
  const shapeSource = new URL("../../lib/codevalanche/redaction/secretShapes.ts", import.meta.url)
  const failureDisplay = new URL("../../lib/core/codevalancheFailureDisplay.ts", import.meta.url)
  const shapeData = new URL("../../contracts/redaction/shapes.json", import.meta.url)
  const [source, data, display] = await Promise.all([readFile(shapeSource, "utf8"), readFile(shapeData, "utf8"), readFile(failureDisplay, "utf8")])
  return {
    "../codevalanche/redaction/secretShapes.ts": ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText,
    "../core/codevalancheFailureDisplay.ts": ts.transpileModule(display, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText,
    "../../../contracts/redaction/shapes.json": `module.exports = ${data};`,
  }
}
