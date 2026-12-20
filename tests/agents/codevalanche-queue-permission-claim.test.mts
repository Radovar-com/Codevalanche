import '../_helpers/codevalancheTestSandboxIsolate.mts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { claimAgentChatQueueHeadForRun as claim } from '../../app/studio/_components/containers/agentChatQueueAuthorityClient.ts';
const profile = value => ({ contractId: 'codex', value, native: { permissions: value } });
const payload = { queuePayloadVersion: 2, nativePermission: profile('workspace'), id: 'q', conversationId: 'default', body: 'original', createdAt: '2026-09-17T00:00:00.000Z', workspaceRevision: 'rev', modelId: 'codex:gpt-5.6', modelChoice: { connectionId: 'account-a', driverId: 'codex', modelId: 'gpt-5.6', harnessId: 'codex' }, reasoningEffort: 'medium', mode: 'write', attachments: [] };
async function probe({ draft = payload, owned = false, initialFailure = false, lostReply = false, mutateAfterCommit } = {}) {
    const previous = globalThis.__codevalanchePromptQueueClaimantId;
    globalThis.__codevalanchePromptQueueClaimantId = 'pqc_capture_fixture';
    let gets = 0, posts = 0;
    const row = { rowId: 'pqr_a', revision: 1, snapshotSha256: 'a'.repeat(64), actor: 'owner', createdAt: payload.createdAt, updatedAt: payload.createdAt, idempotencyKey: 'a', payload: structuredClone(payload) };
    const delivery = { state: 'claimed', claimId: 'claim', claimantId: 'pqc_capture_fixture', startedAt: null, serverRunId: null, serverRunKind: null };
    const snapshot = { workspaceId: 'workspace', conversationId: 'default', queueGeneration: 'pqg_a', sequence: 1, dispatchPaused: false, rows: owned ? [] : [row], claims: owned ? [{ ...row, delivery }] : [], migration: null, capabilities: { liveInterjection: false } };
    try {
        const result = await claim({ workspaceId: 'workspace', conversationId: 'default', draft: structuredClone(draft), applySnapshot() { }, fetchImpl: async (_url, init) => {
                if (init?.method === 'POST') {
                    posts++;
                    const body = JSON.parse(init.body);
                    snapshot.rows = [];
                    snapshot.claims = [{ ...row, delivery: { ...delivery, claimId: body.claimId, claimantId: body.claimantId } }];
                    snapshot.sequence++;
                    mutateAfterCommit?.(snapshot);
                    if (lostReply)
                        throw Error('reply_lost_after_realistic_commit');
                }
                else {
                    gets++;
                    if (initialFailure && gets === 1)
                        throw Error('initial_read_failed');
                }
                return new Response(JSON.stringify({ ok: true, snapshot }));
            } });
        return { result, gets, posts };
    }
    finally {
        if (previous === undefined)
            delete globalThis.__codevalanchePromptQueueClaimantId;
        else
            globalThis.__codevalanchePromptQueueClaimantId = previous;
    }
}
test('owned claim refuses another captured profile and another payload version', async () => { for (const change of [{ nativePermission: profile('danger-full-access') }, { queuePayloadVersion: undefined }]) {
    const p = await probe({ owned: true, draft: { ...payload, ...change } });
    assert.equal(p.result, null);
    assert.equal(p.posts, 0);
} });
test('pending head cannot be claimed under a mismatched profile', async () => { const p = await probe({ draft: { ...payload, nativePermission: profile('danger-full-access') } }); assert.equal(p.result, null); assert.equal(p.posts, 0); });
test('lost initial GET cannot borrow a later owned claim as authorization', async () => { const p = await probe({ owned: true, initialFailure: true, draft: { ...payload, nativePermission: profile('danger-full-access') } }); assert.equal(p.result, null); assert.equal(p.posts, 0); });
test('lost claim reply reattaches the exact committed request once', async () => { const p = await probe({ lostReply: true }); assert.equal(p.result?.rowId, 'pqr_a'); assert.equal(p.posts, 1); assert.equal(p.gets, 2); });
test('lost claim reply refuses changed profile even with same public owner/claim IDs', async () => { const p = await probe({ lostReply: true, mutateAfterCommit: s => { s.claims[0].payload.nativePermission = profile('danger-full-access'); } }); assert.equal(p.result, null); assert.equal(p.posts, 1); });
test('lost claim reply refuses replacement generation', async () => { const p = await probe({ lostReply: true, mutateAfterCommit: s => { s.queueGeneration = 'pqg_b'; } }); assert.equal(p.result, null); });
test('healthy owned exact claim still reattaches without another POST', async () => { const p = await probe({ owned: true }); assert.equal(p.result?.rowId, 'pqr_a'); assert.equal(p.posts, 0); });
