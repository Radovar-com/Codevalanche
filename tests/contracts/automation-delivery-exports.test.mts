import assert from "node:assert/strict"
import test from "node:test"
import { fileURLToPath } from "node:url"
import ts from "typescript"

test("the public desktop policies resolve to the original delivery declarations", () => {
  const desktop = fileURLToPath(new URL("../../lib/desktop/codevalancheDesktopAutomationTypes.ts", import.meta.url))
  const delivery = fileURLToPath(new URL("../../lib/generated/contracts/automation-delivery/types.ts", import.meta.url))
  const program = ts.createProgram([desktop, delivery], {
    module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
    noEmit: true, allowImportingTsExtensions: true, types: [],
  })
  const checker = program.getTypeChecker()
  function owner(file: string, name: string) {
    const source = program.getSourceFile(file)
    assert.ok(source, file)
    const moduleSymbol = checker.getSymbolAtLocation(source)
    assert.ok(moduleSymbol, file)
    const exported = checker.getExportsOfModule(moduleSymbol).find(entry => entry.name === name)
    assert.ok(exported, name)
    return exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported
  }

  assert.ok(owner(desktop, "CodevalancheDesktopAutomationMisfirePolicy") === owner(delivery, "MisfirePolicyV1"))
  assert.ok(owner(desktop, "CodevalancheDesktopAutomationRetryStrategy") === owner(delivery, "RetryStrategyV1"))
})
