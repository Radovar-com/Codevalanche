import assert from "node:assert/strict"
import { createHash, createHmac } from "node:crypto"
import test from "node:test"
import { canonicalizeCodevalancheAgentPersistedJson } from "../../lib/agent/codevalancheAgentPersistedJson.ts"
import {
  buildCodevalancheChromiumBundle,
  CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
  openCodevalancheChromiumBundle,
} from "../_helpers/codevalancheChromiumComponentBundle.mts"

const rawArtifact = JSON.stringify({
  format: "codevalanche.native_attachments.delivered.v1", count: 1, totalBytes: 10,
  files: [{ fileName: "same.png", mimeType: "image/png", sizeBytes: 10, kind: "image" }],
})
const attachment = { id: "saved-a", batchId: "batch" }
const checkpoint = {
  format: "codevalanche.attachment_manifest_checkpoint.v1", phase: "delivered",
  snapshot: { scope: { runId: "run", workspaceId: "work", conversationId: "chat", messageId: "external_run" }, attachments: [attachment] },
  deliveryEvidenceDigest: createHash("sha256").update(rawArtifact).digest("hex"),
}
const signer = { keyId: "synthetic-key", logId: "synthetic-log" }
const mac = createHmac("sha256", "p2-11-test-key")
  .update("codevalanche.server.accepted-attachment-manifest.v1\0")
  .update(canonicalizeCodevalancheAgentPersistedJson({ checkpoint, ...signer })).digest("hex")
const signed = JSON.stringify({ checkpoint, proof: { algorithm: "hmac-sha256", ...signer, mac } })
const attachmentEvent = (content: string, seq: number) => ({
  v: 1, kind: "evidence.added", runId: "run", seq, ts: "2026-11-19T00:00:00.000Z", payloadV: 1,
  payload: { kind: "artifact", capabilityId: "external_agent.run", providerId: "synthetic", toolCallId: "external_run", content },
})

test("a delivered checkpoint refreshes the same attachment card through native history", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: {
      "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB,
    },
    entry: `
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {UserMessageAttachments} from "@/app/studio/_components/CodevalancheStudioChatMessageBody";
      import * as delivery from "@/app/studio/_components/codevalancheStudioAttachmentDelivery";
      import {useCodevalancheDesktopAgentRunActions} from "@/app/studio/_components/containers/useCodevalancheDesktopAgentRunActions";

      const workspace = {id: "work", rootDir: "C:/fixture"};
      const scope = {runId: "run", workspaceId: workspace.id, conversationId: "chat"};
      const conversationKey = "work:chat";
      const attachments = ["saved-a", "saved-b"].map(id => ({
        id, batchId: "batch", fileName: "same.png", kind: "image", mimeType: "image/png", sizeBytes: 10,
      }));
      function Chat() {
        const actions = useCodevalancheDesktopAgentRunActions({
          workspace, conversationId: scope.conversationId, conversationKey, modelAuthorityIdentity: "synthetic-account",
          setError() {}, setStudioFeedbackToast() {}, getActiveConversationKey: () => conversationKey,
          dispatchChatActionForConversation() {}, getConversationChatState: () => ({}),
        });
        globalThis.receiveAttachmentEvent = event => delivery.refreshStudioAttachmentHistoryOnEvent({
          event, workspaceId: workspace.id, conversationId: scope.conversationId,
          refresh: actions.refreshDesktopAgentRunHistory,
        });
        return React.createElement(UserMessageAttachments, {
          attachments: delivery.projectStudioAttachmentDelivery(attachments, scope, actions.desktopAgentRunHistory),
        });
      }
      createRoot(document.getElementById("root")).render(React.createElement(Chat));
      globalThis.__ready = true;
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const status = page.getByTestId("studio-attachment-delivery")
  const shown = () => status.allTextContents()
  await status.first().waitFor()
  await page.evaluate(() => {
    Reflect.set(globalThis, "originalAttachmentCard", document.querySelector('[data-testid="studio-attachment-delivery"]')?.parentElement)
  })

  const receive = (content: string, seq: number) => page.evaluate(
    event => Reflect.get(globalThis, "receiveAttachmentEvent")(event),
    attachmentEvent(content, seq),
  )

  const reads: Array<{ root: string | null; checkpoint: boolean }> = []
  let publishedCheckpoint = false
  await page.route(url => url.pathname === "/api/codevalanche-desktop/agent/runs", async route => {
    const url = new URL(route.request().url())
    reads.push({ root: url.searchParams.get("workspaceRoot"), checkpoint: publishedCheckpoint })
    await route.fulfill({ json: { ok: true, runs: [{
      runId: "run", workspaceId: "work", conversationId: "chat", status: "finished",
      ...(publishedCheckpoint ? { confirmedAttachments: [attachment] } : {}),
    }] } })
  })

  await receive(rawArtifact, 7)
  assert.deepEqual(reads, [{ root: "C:/fixture", checkpoint: false }], "the raw evidence requests the existing scoped history")
  assert.deepEqual(await shown(), ["Not confirmed yet.", "Not confirmed yet."])
  const isOriginalCard = () => status.first().evaluate(node => node.parentElement === Reflect.get(globalThis, "originalAttachmentCard"))
  assert.equal(await isOriginalCard(), true)
  t.diagnostic("raw native evidence → authoritative GET without confirmation → both cards unconfirmed")

  await receive(JSON.stringify({ checkpoint }), 8)
  assert.equal(reads.length, 1, "an unsigned checkpoint does not refresh or confirm a card")
  publishedCheckpoint = true
  await receive(signed, 9)
  await page.getByText("Sent", { exact: true }).waitFor({ timeout: 3000 })
  assert.deepEqual(reads, [{ root: "C:/fixture", checkpoint: false }, { root: "C:/fixture", checkpoint: true }])
  assert.deepEqual(await shown(), ["Sent", "Not confirmed yet."])
  assert.equal(await isOriginalCard(), true)
  assert.deepEqual(errors, [])
  t.diagnostic("signed checkpoint → authoritative GET with exact attachment identity → same card confirmed, same-name peer unconfirmed")
})

test("New task's captured Send handler refreshes a checkpoint after the first empty history read", async (t) => {
  const script = await buildCodevalancheChromiumBundle({
    stubsByModule: { "lib/localization/codevalancheStudioLocalization": CODEVALANCHE_ENGLISH_STUDIO_TRANSLATOR_STUB },
    entry: `
      import React, {useRef, useState} from "react";
      import {createRoot} from "react-dom/client";
      import {UserMessageAttachments} from "@/app/studio/_components/CodevalancheStudioChatMessageBody";
      import * as delivery from "@/app/studio/_components/codevalancheStudioAttachmentDelivery";
      import {useCodevalancheDesktopAgentRunActions} from "@/app/studio/_components/containers/useCodevalancheDesktopAgentRunActions";
      import {useStudioRunAuthorityFence} from "@/app/studio/_components/containers/useStudioRunController";
      import {materializeAgentChatDraftConversationForSubmit} from "@/app/studio/_components/containers/agentChatDraftConversationMaterialization";
      import {buildStudioChatConversationKey} from "@/app/studio/_components/containers/studioConversationChatState";
      import {createAgentChatDesktopProtocolStreamPresentation} from "@/app/studio/_components/containers/agentChatRunEventHandlers";
      import {acceptCodevalancheAgentRunStepsLiveEvent} from "@/app/studio/_components/codevalancheAgentRunStepsStore";
      import {DRAFT_WORKSPACE_CONVERSATION_ID} from "@/lib/codevalanche/workspace/workspaceConversationTypes";

      const selectedWorkspace = {id: "work", rootDir: "C:/fixture"};
      const attachments = ["saved-a", "saved-b"].map(id => ({
        id, batchId: "batch", fileName: "same.png", kind: "image", mimeType: "image/png", sizeBytes: 10,
      }));
      const noOp = () => {};
      let historyRequests = 0;
      const browserFetch = globalThis.fetch.bind(globalThis);
      globalThis.fetch = (request, options) => {
        if (typeof request === "string" && request.startsWith("/api/codevalanche-desktop/agent/runs?")) historyRequests++;
        return browserFetch(request, options);
      };

      function Chat() {
        const [conversationId, open] = useState(DRAFT_WORKSPACE_CONVERSATION_ID);
        const [modelAuthorityIdentity, useAccount] = useState("synthetic-account");
        const [settingsRevision, useSettingsRevision] = useState(1);
        const modelAuthorityEpoch = modelAuthorityIdentity + ":" + settingsRevision;
        const conversationKey = buildStudioChatConversationKey(selectedWorkspace.id, conversationId);
        const activeConversationKeyRef = useRef(conversationKey);
        const boundModelAuthorityIdentityRef = useRef(modelAuthorityIdentity);
        const boundModelAuthorityEpochRef = useRef(modelAuthorityEpoch);
        activeConversationKeyRef.current = conversationKey;
        boundModelAuthorityIdentityRef.current = modelAuthorityIdentity;
        boundModelAuthorityEpochRef.current = modelAuthorityEpoch;
        const {hasCurrentModelAuthority} = useStudioRunAuthorityFence({
          workspaceId: selectedWorkspace.id, activeConversationKey: conversationKey, modelAuthorityIdentity, modelAuthorityEpoch,
          isActiveConversationChatStateCurrent: true, boundConversationKeyRef: activeConversationKeyRef,
          boundModelAuthorityIdentityRef, boundModelAuthorityEpochRef, setError: noOp,
        });
        const getConversationChatState = () => ({});
        const dispatchChatActionForConversation = noOp;
        const {refreshDesktopAgentRunHistory, desktopAgentRunHistory} = useCodevalancheDesktopAgentRunActions({
          workspace: selectedWorkspace, conversationId, conversationKey, modelAuthorityIdentity,
          setError: noOp, setStudioFeedbackToast: noOp, getActiveConversationKey: () => activeConversationKeyRef.current,
          dispatchChatActionForConversation, getConversationChatState,
        });
        const observeAttachmentHistoryEvent = delivery.useStudioAttachmentHistoryObservation({
          workspaceId: selectedWorkspace.id, conversationId, conversationKey, modelAuthorityEpoch,
          isCurrent: hasCurrentModelAuthority, refresh: refreshDesktopAgentRunHistory,
        });
        const handleStreamEvent = createAgentChatDesktopProtocolStreamPresentation({
          workspace: selectedWorkspace, harnessTelemetryByConversationRef: useRef(new Map()), observeAttachmentHistoryEvent,
          getConversationChatState, dispatchChatActionForConversation,
          setComposerSteerStatusesByConversation: noOp, acceptRunSteps: acceptCodevalancheAgentRunStepsLiveEvent,
        });
        const captured = useRef(null);
        globalThis.newTask = {
          open, useAccount, useSettingsRevision, historyRequests: () => historyRequests,
          beginSend() {
            captured.current = {event: handleStreamEvent, refresh: refreshDesktopAgentRunHistory};
            return materializeAgentChatDraftConversationForSubmit({
              draft: {id: "first-send", conversationId, modelId: "synthetic", body: "synthetic prompt", attachments, attachmentBatchId: "batch", mode: "auto"},
              workspaceId: selectedWorkspace.id, currentAttachmentBatchId: "batch", fetchImpl: fetch,
              getActiveRunContext: () => ({workspaceId: selectedWorkspace.id, conversationId, conversationKey, selectedPath: null, projectContext: null}),
              buildComposerDraftFromCurrentChat: patch => patch,
              writeStoredComposerDraftState: noOp, dispatchDraftConversationPromptCleared: noOp,
              patchActiveComposerDraft: noOp, clearDraftConversationComposerState: noOp, setError: error => { throw new Error(JSON.stringify(error)); },
            });
          },
          refreshBeforeFollow: () => captured.current.refresh(),
          event: (key, event) => captured.current.event(key, "assistant", event),
        };
        return React.createElement("section", {"data-conversation": conversationId, "data-epoch": modelAuthorityEpoch},
          conversationId !== DRAFT_WORKSPACE_CONVERSATION_ID ? React.createElement(UserMessageAttachments, {
            attachments: delivery.projectStudioAttachmentDelivery(attachments,
              {runId: "run", workspaceId: selectedWorkspace.id, conversationId}, desktopAgentRunHistory),
          }) : null);
      }
      createRoot(document.getElementById("root")).render(React.createElement(Chat));
      globalThis.__ready = true;
    `,
  })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  const readEvents: boolean[] = []
  let publishedCheckpoint = false
  await page.route(url => url.pathname === "/api/codevalanche/workspaces/work/conversations", async route => {
    assert.equal(route.request().method(), "POST")
    await route.fulfill({ json: { conversation: { id: "chat" } } })
  })
  await page.route(url => url.pathname === "/api/codevalanche-desktop/agent/runs", async route => {
    readEvents.push(publishedCheckpoint)
    await route.fulfill({ json: { ok: true, runs: [{
      runId: "run", workspaceId: "work", conversationId: "chat", status: "running",
      ...(publishedCheckpoint ? { confirmedAttachments: [attachment] } : {}),
    }] } })
  })
  const send = await page.evaluate(() => Reflect.get(globalThis, "newTask").beginSend())
  assert.equal(send.runContext.conversationKey, "work:chat")
  assert.equal(send.draft.attachments[0].id, attachment.id)
  const emit = (content: string, seq: number) => page.evaluate(
    ({ key, event }) => Reflect.get(globalThis, "newTask").event(key, event),
    { key: send.runContext.conversationKey, event: attachmentEvent(content, seq) },
  )
  await emit(rawArtifact, 7)
  assert.deepEqual(readEvents, [], "the New task surface still has no materialized transcript")
  await page.evaluate(() => Reflect.get(globalThis, "newTask").open("chat"))
  await page.locator('[data-conversation="chat"]').waitFor()

  await page.evaluate(() => Reflect.get(globalThis, "newTask").refreshBeforeFollow())
  const states = page.getByTestId("studio-attachment-delivery")
  assert.deepEqual(readEvents, [false], "the lifecycle's captured refresh reads the new route before checkpoint publication")
  assert.deepEqual(await states.allTextContents(), ["Not confirmed yet.", "Not confirmed yet."])
  const firstCard = states.first().locator("..")
  const original = await firstCard.elementHandle()
  publishedCheckpoint = true
  await emit(signed, 8)
  const startedReads = () => page.evaluate(() => Reflect.get(globalThis, "newTask").historyRequests())
  assert.equal(await startedReads(), 2, "the captured checkpoint handler requests a second authoritative read")
  await page.getByText("Sent", { exact: true }).waitFor({ timeout: 3000 })
  assert.deepEqual(readEvents, [false, true], "the checkpoint uses the current conversation in the captured handler")
  assert.equal(await firstCard.evaluate((node, saved) => node === saved, original), true)
  assert.deepEqual(await states.allTextContents(), ["Sent", "Not confirmed yet."])
  t.diagnostic("captured draft callback → materialized conversation → empty lifecycle read → checkpoint confirms the same card")

  await page.evaluate(() => Reflect.get(globalThis, "newTask").open("another-chat"))
  await page.locator('[data-conversation="another-chat"]').waitFor()
  await emit(signed, 9)
  await page.evaluate(() => {
    const fixture = Reflect.get(globalThis, "newTask")
    fixture.open("chat")
    fixture.useSettingsRevision(2)
  })
  await page.locator('[data-epoch="synthetic-account:2"]').waitFor()
  await emit(signed, 10)
  await page.evaluate(() => Reflect.get(globalThis, "newTask").useAccount("another-account"))
  await page.locator('[data-epoch="another-account:2"]').waitFor()
  await emit(signed, 11)
  assert.equal(await startedReads(), 2, "navigation, a model authority change and an account change all reject the old callback")
  assert.deepEqual(errors, [])
})
