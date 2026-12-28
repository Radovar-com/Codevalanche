import assert from "node:assert/strict"
import { test } from "node:test"
import { readFileSync } from "node:fs"
import { readProjectsOverview } from "../../lib/generated/contracts/workspace-routes/project-views.ts"
import { codevalancheStudioCoordinatorQuestionProjection as project } from "../../app/studio/_components/codevalancheStudioCoordinatorQuestionModel.ts"

const card = { requestId: "c".repeat(64), question: "Which?", state: "open", recommended: 0,
  options: ["One", "Two"].map(label => ({ label, consequence: "Select " + label })) }
const read = (ownerQuestions: unknown) => readProjectsOverview({
  ok: true, workspaceId: "W", view: { threads: [], coordinatorConversationId: "C", ownerQuestions },
}, "W", "C")

test("a bad option or date cannot break a neighboring decision", () => {
  for (const change of [{ options: undefined }, { options: [null, card.options[1]] }, { atMs: 8640000000000001 },
    { recommended: 2 }, { chosen: -1 }, { options: [card.options[0]] }, { options: [...card.options, ...card.options, card.options[0]] },
    { question: " " }, { state: "other" }, { projectMessage: { project: "Other", message: 9 } }]) {
    const invalid = { ...card, requestId: "b".repeat(64), ...change }
    const result = read([invalid, card])
    assert.equal(result?.incomplete, true, JSON.stringify(change))
    assert.deepEqual(result?.overview.ownerQuestions, [card])
    assert.equal(project(result!.overview.ownerQuestions![0]).questions[0].prompt, card.question)
    const alone = read([invalid])
    assert.equal(alone?.incomplete, true)
    assert.deepEqual(alone?.overview.ownerQuestions, [])
  }
  assert.equal(read({}), null)
  assert.equal(read([])?.incomplete, false)
})

test("tasks or questions that are all unreadable leave the agents on screen, unreadable agents do not", () => {
  const thread = { threadId: "a", conversationId: "agent", title: "Test", status: "working", group: "working",
    modelLabel: null, why: null, effort: null, fastMode: false, attentionCount: 0 }
  const load = (fields: object) => readProjectsOverview({ ok: true, workspaceId: "W",
    view: { threads: [thread], coordinatorConversationId: "C", ...fields } }, "W", "C")
  for (const list of ["tasks", "ownerQuestions"] as const) {
    const result = load({ [list]: [null, { requestId: 7 }] })
    assert.equal(result?.incomplete, true, list)
    assert.deepEqual(result?.overview[list], [])
    assert.deepEqual(result?.overview.threads, [thread])
  }
  assert.equal(load({ threads: [null, { ...thread, status: "bad" }] }), null)
})

test("project messages and valid older replies keep their fields and option indices", () => {
  const projectMessage = { project: "App", message: "x".repeat(4000) }
  const letter = { ...card, question: "Send?\n" + projectMessage.message, projectMessage,
    options: [...card.options, { label: "No", consequence: "Do nothing" }] }
  const answered = { ...card, requestId: "d".repeat(64), state: "answered", chosen: 1, atMs: 2 }
  const result = read([letter, answered])
  assert.equal(result?.incomplete, false)
  assert.deepEqual(result?.overview.ownerQuestions, [letter, answered])
  assert.equal(read([card, { ...card, question: "Different" }]), null)
})

test("a message must offer all three choices, without accepting a free answer", () => {
  const letter = { ...card, requestId: "pm" + "f".repeat(62), projectMessage: { project: "App", message: "Ready?" },
    options: [...card.options, { label: "No", consequence: "Do nothing" }] }
  for (const change of [{ options: card.options }, { options: [...letter.options, card.options[0]] },
    { freeAnswer: "Yes", state: "answered" }]) {
    const mixed = read([card, { ...letter, ...change }])
    assert.equal(mixed?.incomplete, true)
    assert.deepEqual(mixed?.overview.ownerQuestions, [card])
  }
  assert.equal(read([letter])?.incomplete, false)
  assert.equal(read([{ ...card, freeAnswer: "Yes", state: "answered" }])?.incomplete, false)
})

test("renaming a native question field or changing its bounds invalidates the generated contract", async () => {
  const { renderProjectViews } = await import("../../scripts/contracts/generate-project-views.mjs")
  const source = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8")
  const before = renderProjectViews(source)
  const target = "desktop/native/rust/codevalanche-missions/src/questions.rs"
  for (const [from, to] of [['"consequence": o.consequence', '"more": o.consequence'],
    ['"atMs": self.created_at_ms', '"when": self.created_at_ms'], ["OPTIONS_MIN: usize = 2", "OPTIONS_MIN: usize = 3"],
    ["OPTIONS_MAX: usize = 4", "OPTIONS_MAX: usize = 6"]]) {
    assert.ok(source(target).includes(from))
    let updated
    try { updated = renderProjectViews((file: string) => file === target ? source(file).replace(from, to) : source(file)) }
    catch (error) { assert.match(String(error), /Project views/u); continue }
    assert.notEqual(updated, before)
  }
})
