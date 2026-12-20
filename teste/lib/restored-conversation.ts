import { expect } from "@playwright/test"
import { ids, type BaselineProject, type JourneyApp } from "./user-journeys"
import { readExistingConversation } from "./conversation-read"
import { readableAlerts } from "./visible-alerts"

type CompletedConversation = {
  workspace: BaselineProject
  prompt: string
  responseText: string
}
export type RestorationProof = CompletedConversation & { conversationTitle: string }

async function expectUniqueReply(app: JourneyApp, responseText: string) {
  // A completed queue message can acquire a canonical ID on reload. This one-turn
  // scenario identifies the reply by its unique visible article and exact saved body.
  const response = app.page.getByTestId(ids.assistantMessage).filter({ visible: true })
  await expect(response).toHaveCount(1)
  await expect(response).toBeVisible()
  expect((await response.getByTestId(ids.assistantBody).allTextContents()).join(" ").replace(/\s+/gu, " ").trim()).toBe(responseText)
}

/** Capture the actual saved title before shutdown; never assume the URL is the selection owner. */
export async function captureRestorationProof(app: JourneyApp, saved: CompletedConversation): Promise<RestorationProof> {
  const answer = { conversation: await readExistingConversation(app, saved.workspace) }
  expect(answer.conversation.id).toBe(saved.workspace.conversationId)
  expect(answer.conversation.workspaceId).toBe(saved.workspace.id)
  expect(typeof answer.conversation.title).toBe("string")
  expect(answer.conversation.title.trim().length).toBeGreaterThan(0)
  await expect(app.page.getByTestId(ids.userMessage).filter({ visible: true })).toHaveCount(1)
  await expectUniqueReply(app, saved.responseText)
  return { workspace: saved.workspace, prompt: saved.prompt, responseText: saved.responseText,
    conversationTitle: answer.conversation.title }
}

/** Read-only identity/content proof. No navigation, click, creation or route repair after restart. */
export async function expectRestoredConversation(app: JourneyApp, saved: RestorationProof) {
  await expect(readableAlerts(app.page), "Restaurarea nu trebuie să afișeze o eroare de încărcare.").toHaveCount(0)
  const sidebar = app.page.getByTestId("sidebar-project-focus")
  await expect(sidebar).toBeVisible({ timeout: 30_000 })
  await expect(sidebar).toHaveAttribute("data-workspace-id", saved.workspace.id)
  await expect(sidebar.getByTestId("sidebar-focus-head")).toContainText(saved.workspace.name)

  const current = sidebar.locator(`[data-codevalanche-sidebar-row=${JSON.stringify(saved.workspace.conversationId)}][data-selected]`).filter({ visible: true })
  const heading = app.page.getByRole("heading", { level: 1, name: saved.conversationTitle, exact: true }).filter({ visible: true })
  await expect(current.or(heading).first(), "Aceeași conversație trebuie să fie cea afișată, nu doar să existe în registru.").toBeVisible({ timeout: 30_000 })
  if (await current.count()) await expect(current).toHaveCount(1)
  else await expect(heading).toHaveCount(1)

  const user = app.page.getByTestId(ids.userMessage).filter({ visible: true })
  await expect(user).toHaveCount(1)
  await expect(user.getByText(saved.prompt, { exact: true })).toBeVisible()
  await expectUniqueReply(app, saved.responseText)

  const stored = { conversation: await readExistingConversation(app, saved.workspace) }
  expect(stored.conversation.id).toBe(saved.workspace.conversationId)
  expect(stored.conversation.workspaceId).toBe(saved.workspace.id)
  expect(stored.conversation.title).toBe(saved.conversationTitle)
}
