import fs from "node:fs/promises"
import ts from "typescript"
import { readAgentChatSavedConversationModel } from "../../app/studio/_components/containers/agentChatSavedConversationModel.ts"
import { CodevalancheRunModelChoiceSchema } from "../../lib/codevalanche/workspace/codevalancheModelChoiceSchema.ts"

/**
 * Defect D (1.1.85.2): the draft hydration effects call the hook's model
 * provenance helpers (a filled-in model vs a chosen one). Tests that run one of
 * those effects in a hand-built scope prepend these PRODUCTION declarations,
 * sliced from the hook, and spread `draftContinuityModelProvenanceScope()` under
 * their own scope entries.
 */
const NAMES = ["isFilledInModel", "markFilledInModel", "readSavedConversationModel", "applySavedConversationModel", "applyAppModelChoice"]

export async function draftContinuityModelProvenanceSource(): Promise<string> {
  const file = new URL("../../app/studio/_components/containers/useAgentChatDraftContinuity.ts", import.meta.url)
  const tree = ts.createSourceFile("continuity.ts", await fs.readFile(file, "utf8"), ts.ScriptTarget.Latest, true)
  const parts = new Map<string, string>()
  const visit = (node: ts.Node) => {
    if (ts.isFunctionDeclaration(node) && node.name && NAMES.includes(node.name.text)) parts.set(node.name.text, node.getText(tree))
    ts.forEachChild(node, visit)
  }
  visit(tree)
  for (const name of NAMES) if (!parts.has(name)) throw new Error(`production ${name} must be mounted`)
  return ts.transpileModule(NAMES.map(name => parts.get(name)).join("\n"), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
}

export function draftContinuityModelProvenanceScope(): Record<string, unknown> {
  return {
    filledInModelRef: { current: null },
    pendingAppModelChoiceRef: { current: null },
    // The saved choice was read and there is none: the only answer that opens on the default.
    mayOpenOnDefaultModel: true,
    setSavedModelAnswer() {},
    readAgentChatSavedConversationModel,
    CodevalancheRunModelChoiceSchema,
    // Words only the session record has (point 7): these scopes hold none.
    restoreLaterSessionWords: async () => {},
    captureComposerDraftHydrationState: () => ({ isContentCurrent: () => true, isModelCurrent: () => true }),
  }
}
