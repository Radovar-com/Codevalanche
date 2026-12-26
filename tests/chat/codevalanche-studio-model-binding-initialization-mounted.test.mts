import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"
import { chromium } from "@playwright/test"
import ts from "typescript"

const root = path.resolve(import.meta.dirname, "../..")
const container = [
    readFileSync(path.join(root, "app/studio/_components/containers/useAgentChatModelAccess.ts"), "utf8"),
    readFileSync(path.join(root, "app/studio/_components/containers/useAgentChatComposerQueue.ts"), "utf8"),
  ].join("\n")
const owner = readFileSync(path.join(root, "app/studio/_components/containers/agentChatModelSelectionActions.ts"), "utf8")
const containerTree = ts.createSourceFile("AgentChatContainer.tsx", container, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const ownerTree = ts.createSourceFile("agentChatModelSelectionActions.ts", owner, ts.ScriptTarget.Latest, true)

function variable(name: string, initializer: string): ts.VariableDeclaration {
  const matches: ts.VariableDeclaration[] = []
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText(containerTree).includes(name)
      && node.initializer && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(containerTree) === initializer) matches.push(node)
    ts.forEachChild(node, visit)
  }
  visit(containerTree)
  assert.equal(matches.length, 1, `one ${name} declaration`)
  return matches[0]!
}

const memoDeclaration = variable("accountAdjustedChatModelOptions", "useMemo")
assert.ok(ts.isVariableStatement(memoDeclaration.parent.parent))
const memoSource = memoDeclaration.parent.parent.getText(containerTree)
const handlerDeclaration = variable("handleSelectChatModelId", "createAgentChatModelSelectionHandlers")
const lateBinding = handlerDeclaration.name.getText(containerTree)

const helpers: ts.FunctionDeclaration[] = []
const visitHelper = (node: ts.Node): void => {
  if (ts.isFunctionDeclaration(node) && node.name?.text === "applyCodevalancheStudioModelBindingSelections") helpers.push(node)
  ts.forEachChild(node, visitHelper)
}
visitHelper(ownerTree)
assert.equal(helpers.length, 1, "binding helper exists exactly once")
const helperSource = ts.transpileModule(
  helpers[0]!.getText(ownerTree).replace(/^export\s+/u, ""),
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } },
).outputText

test("mounted model binding projection reads its helper before picker handlers initialize", async () => {
  const req = createRequire(import.meta.url)
  const modules: Record<string, string> = {}
  for (const [id, file] of Object.entries({
    react: "react.development.js",
    "react-dom": "react-dom.development.js",
    "react-dom/client": "react-dom-client.development.js",
    scheduler: "scheduler.development.js",
  })) {
    const pkg = id.startsWith("react-dom") ? "react-dom" : id
    modules[id] = readFileSync(path.join(path.dirname(req.resolve(`${pkg}/package.json`)), "cjs", file), "utf8")
  }
  modules.entry = `
    const React = require("react");
    const { createRoot } = require("react-dom/client");
    const useMemo = React.useMemo;
    const applyCodevalancheStudioModelAccountSelections = (options, accounts) =>
      options.map((option) => ({ ...option, modelChoice: { ...option.modelChoice, connectionId: accounts.codex } }));
    const applyCodevalancheStudioModelHarnessSelections = (options, harnesses) =>
      options.map((option) => ({ ...option, modelChoice: { ...option.modelChoice, harnessId: harnesses.codex } }));
    ${helperSource}
    function Probe() {
      const chat = { chatModelOptions: [{ id: "codex:test", modelChoice: { connectionId: "work", harnessId: "codex" } }] };
      const chatModelAccountSelections = { codex: "personal" };
      const [chatModelHarnessSelections] = React.useState({ codex: "claude-code" });
      // e323ce515: the memo reads the first-run binding's selections; with no
      // first-run token it returns the conversation's own maps unchanged.
      const firstRunBindingSelections = { accounts: chatModelAccountSelections, harnesses: chatModelHarnessSelections };
      ${memoSource}
      const ${lateBinding} = {};
      const choice = accountAdjustedChatModelOptions[0].modelChoice;
      return React.createElement("div", null, choice.connectionId + "/" + choice.harnessId);
    }
    createRoot(document.getElementById("root")).render(React.createElement(Probe));
  `
  const factories = Object.entries(modules)
    .map(([id, code]) => `${JSON.stringify(id)}:function(module,exports,require,process){\n${code}\n}`)
    .join(",")
  const browser = await chromium.launch()
  try {
    const page = await browser.newPage()
    const errors: string[] = []
    page.on("pageerror", (error) => errors.push(error.message))
    await page.setContent("<!doctype html><html><body><div id=root></div></body></html>")
    await page.addScriptTag({
      content: `(()=>{const factories={${factories}},cache={};function require(id){if(cache[id])return cache[id].exports;const module={exports:{}};cache[id]=module;factories[id](module,module.exports,require,{env:{NODE_ENV:'development'}});return module.exports;}require('entry')})();`,
    })
    for (let attempt = 0; attempt < 20; attempt += 1) {
      if (errors.length > 0 || await page.locator("#root").textContent() === "personal/claude-code") break
      await page.waitForTimeout(100)
    }
    assert.deepEqual(errors, [])
    assert.equal(await page.locator("#root").textContent(), "personal/claude-code")
  } finally {
    await browser.close()
  }
})
