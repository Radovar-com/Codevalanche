import '../_helpers/codevalancheTestSandboxIsolate.mts';
import { registerRepositoryImportResolution } from '../_helpers/sessionTestHelpers.mts';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
const repo = process.cwd();
registerRepositoryImportResolution();
const require = createRequire(path.join(repo, 'package.json')), ts = require('typescript');
const React = require('react'), { renderToStaticMarkup } = require('react-dom/server');
const relative = 'app/studio/_components/containers/useStudioComposerController.ts';
const originalPath = path.join(repo, relative);
const source = fs.readFileSync(originalPath, 'utf8');
const ast = ts.createSourceFile('controller.ts', source, ts.ScriptTarget.Latest, true);
const modules = { react: React };
for (const node of ast.statements) {
    if (!ts.isImportDeclaration(node) || node.importClause?.isTypeOnly)
        continue;
    const specifier = node.moduleSpecifier.text;
    if (specifier === 'react')
        continue;
    if (specifier.includes('CodevalancheStudioModelPicker')) {
        const policy = await import(pathToFileURL(path.join(repo, 'app/studio/_components/codevalancheChatModelPolicy.ts')).href);
        modules[specifier] = { ...policy, getChatModelShortLabel: x => x, getChatModelTriggerShortLabel: x => x };
        continue;
    }
    let resolved = specifier.startsWith('@/') ? path.join(repo, specifier.slice(2)) : path.resolve(path.dirname(originalPath), specifier);
    if (!/\.tsx?$/.test(resolved))
        resolved += '.ts';
    modules[specifier] = await import(pathToFileURL(resolved).href);
}
const mod = { exports: {} };
new Function('require', 'module', 'exports', ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText)(s => { if (!(s in modules))
    throw Error(s); return modules[s]; }, mod, mod.exports);
async function captureFromRenderedController(permission, skillSelection = null, references = [], readNativePermissionForSubmit = undefined, observe = undefined) {
    let controller, captured;
    const modelChoice = { driverId: 'codex', connectionId: 'account-a', modelId: 'gpt-5.6', harnessId: 'codex', harnessConnectionId: 'account-a' };
    const model = { id: 'codex:gpt-5.6', label: 'Synthetic', modelChoice };
    const input = { nativePermission: permission, queueAuthority: { enqueue: async (draft) => { captured = draft; return true; }, captureExpectation: () => null }, chat: { agentPrompt: 'capture actual caller', selectedChatModelId: model.id, chatModelOptions: [model], chatModelsStatus: 'live', composerReferences: references, skillSelection, pendingChatAttachments: [], attachmentBatchId: 'batch', pendingPrompt: null, isRunningAgent: true, queuedPrompts: [] }, dispatch() { }, conversationId: 'default', selectedWorkspaceId: 'workspace', selectedChatModel: model, selectedChatModelReasoning: 'medium', selectedChatModelIntelligence: 'medium', setSelectedChatModelReasoning() { }, readQueuedPrompts: () => [], replaceQueuedPrompts: () => {}, chatInputRef: { current: null }, patchActiveComposerDraft() { }, getActiveComposerDraftWorkspaceRevision: () => 'revision-a', getLatestObservedWorkspaceRevision: () => 'revision-a', applyQueuedPromptWorkspaceRevision() { }, recordChatModelNotice() { }, setStudioFeedbackToast() { }, setError() { } };
    input.readNativePermissionForSubmit = readNativePermissionForSubmit;
    function Probe() { controller = mod.exports.useStudioComposerController(input); return null; }
    renderToStaticMarkup(React.createElement(Probe));
    await controller.handleQueueAgentPrompt(null, undefined, undefined, observe);
    return captured;
}
test('actual React-rendered composer caller captures the exact profile/account/version', async () => { const permission = { contractId: 'codex', value: 'workspace', native: { permissions: 'workspace' } }; const draft = await captureFromRenderedController(permission); assert.equal(draft.queuePayloadVersion, 2); assert.deepEqual(draft.nativePermission, permission); assert.equal(draft.modelChoice.connectionId, 'account-a'); permission.native.permissions = 'mutated-after-submit'; assert.equal(draft.nativePermission.native.permissions, 'workspace'); });
test('actual composer captures explicit null without inventing a mode', async () => { const draft = await captureFromRenderedController(null); assert.equal(draft.queuePayloadVersion, 2); assert.equal(Object.hasOwn(draft, 'nativePermission'), true); assert.equal(draft.nativePermission, null); });

test('retained actual controller reads the synchronous latest permission, while replay keeps its original payload', async () => {
  const ask={contractId:'codex',value:':workspace',native:{permissions:':workspace'}};
  const full={contractId:'codex',value:':danger-full-access',native:{permissions:':danger-full-access'}};
  const draft=await captureFromRenderedController(ask,null,[],()=>full);
  assert.deepEqual(draft.nativePermission,full);
  const replay=await captureFromRenderedController(full,null,[],()=>ask,{reuseDraft:draft});
  assert.equal(replay,draft,'a retry keeps exact accepted draft identity');
  assert.deepEqual(replay.nativePermission,full);
  const handedOver=await captureFromRenderedController(ask,null,[],()=>ask,{nativePermission:full});
  assert.deepEqual(handedOver.nativePermission,full,'a serialized handover uses the captured send, not the later picker');
});

test('actual queue composer captures references without retired product skill metadata', async () => { const selection={providerId:'codex',harnessId:'codex',skillIds:['a','b'],skillSources:[{id:'a',sourceId:'a'.repeat(64)}],workspaceId:'workspace',conversationId:'default',modelId:'codex:gpt-5.6'};const draft=await captureFromRenderedController(null,selection,['file://src/a.ts']);assert.deepEqual(draft.references,['file://src/a.ts']);assert.equal(Object.hasOwn(draft,"skills"),false);assert.equal((await captureFromRenderedController(null,{...selection,conversationId:'other'})).skills,undefined);});
