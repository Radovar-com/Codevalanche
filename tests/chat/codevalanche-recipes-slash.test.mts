import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L14/_loader/register.mts"
import assert from "node:assert/strict"
import test from "node:test"
const {
  appendCodevalancheRecipeCommands,
  appendCodevalancheNewRecipeCommand,
  filterCodevalancheStudioSlashCommands,
} = await import("../../app/studio/_components/codevalancheStudioSlashCommands.ts")
const { createCodevalancheStudioComposerReferenceActions } = await import(
  "../../app/studio/_components/codevalancheStudioComposerReferenceActions.ts"
)

test("recipes share slash filtering and cannot shadow native commands or one another", () => {
  const commands = appendCodevalancheRecipeCommands(
    [
      {
        id: "recipe-tests",
        label: "/recipe-tests",
        title: "Native tests",
        description: "Native",
        kind: "insert",
        insertText: "/recipe-tests ",
      },
    ],
    [
      { id: "a", name: "Tests", text: "Read {file}" },
      { id: "b", name: "Tests", text: "Test {file}" },
    ],
  )
  assert.deepEqual(
    commands.map((command) => command.id),
    ["recipe-tests", "recipe-tests-2", "recipe-tests-3"],
  )
  assert.deepEqual(
    filterCodevalancheStudioSlashCommands("tests", commands).map(
      (command) => command.title,
    ),
    ["Tests", "Tests"],
  )
  assert.equal(commands[1]!.recipe!.text, "Read {file}")
})
test("typed and menu recipes open the fill flow without sending text to a harness", () => {
  const [command] = appendCodevalancheRecipeCommands(
    [],
    [{ id: "a", name: "Tests", text: "Test {file}" }],
  )
  let opens = 0
  let sent = 0
  const noop = () => {}
  const value = "/recipe-tests"
  const actions = createCodevalancheStudioComposerReferenceActions({
    input: {
      agentPrompt: value,
      chatInputRef: {
        current: {
          value,
          selectionStart: value.length,
          selectionEnd: value.length,
        },
      },
      onChangeAgentPrompt: () => {
        sent++
      },
    } as never,
    slashMenuCommands: [command!],
    invokeRecipe: (recipe) => {
      assert.equal(recipe.name, "Tests")
      opens++
    },
    setSlashCommandTrigger: noop,
    slashCommandTrigger: null,
    slashCommandAffordance: { state: "enabled", disabledReason: null },
    prepareHarnessCommandInvocation: async () => {
      throw Error("A recipe must not invoke a harness")
    },
  } as never)
  assert.equal(
    actions.invokeTypedSlashCommand(value, () => {
      sent++
    }),
    true,
  )
  actions.executeSlashCommand(command!)
  assert.equal(opens, 2)
  assert.equal(sent, 0)
})

test("the \"/\" menu's New recipe row is found by its translated title, opens the editor and never reaches a harness", () => {
  const copy = { title: "Rețetă nouă", description: "Salvează o cerere" }
  const commands = appendCodevalancheNewRecipeCommand(
    appendCodevalancheRecipeCommands([], [{ id: "a", name: "Tests", text: "Test {file}" }]),
    copy,
  )
  const command = commands.at(-1)!
  assert.equal(command.createsRecipe, true)
  assert.deepEqual(filterCodevalancheStudioSlashCommands("ret", commands).map((item) => item.id), ["new-recipe"])
  // A harness that already declares /new-recipe keeps it.
  const harness = [{ id: "new-recipe", label: "/new-recipe" as const, title: "Harness", description: "", kind: "insert" as const, insertText: "/new-recipe " }]
  assert.equal(appendCodevalancheNewRecipeCommand(harness, copy).length, 1)
  let creates = 0
  let sent = 0
  const value = "/new-recipe"
  const actions = createCodevalancheStudioComposerReferenceActions({
    input: {
      agentPrompt: value,
      chatInputRef: { current: { value, selectionStart: value.length, selectionEnd: value.length } },
      onChangeAgentPrompt: () => { sent++ },
    } as never,
    slashMenuCommands: [command],
    createRecipe: () => { creates++ },
    setSlashCommandTrigger: () => {},
    slashCommandTrigger: null,
    slashCommandAffordance: { state: "enabled", disabledReason: null },
    prepareHarnessCommandInvocation: async () => {
      throw Error("New recipe must not invoke a harness")
    },
  } as never)
  assert.equal(actions.invokeTypedSlashCommand(value, () => { sent++ }), true)
  actions.executeSlashCommand(command)
  assert.equal(creates, 2)
  assert.equal(sent, 0)
})

// 1.1.11 bug hunt: "/new-recipe Fix the login test" typed as the whole message
// opened the editor with "/new-recipe Fix the login test" as the request.
test("New recipe takes the request around its command, picked or typed, and never the command itself", () => {
  const [command] = appendCodevalancheNewRecipeCommand([], { title: "New recipe", description: "" })
  function run(value: string, typed: boolean) {
    const drafts: { text: string; rest: string }[] = []
    const actions = createCodevalancheStudioComposerReferenceActions({
      input: {
        agentPrompt: value,
        chatInputRef: { current: { value, selectionStart: value.length, selectionEnd: value.length } },
        onChangeAgentPrompt: () => {},
      } as never,
      slashMenuCommands: [command!],
      createRecipe: (draft: { text: string; rest: string }) => { drafts.push(draft) },
      setSlashCommandTrigger: () => {},
      slashCommandTrigger: null,
      slashCommandAffordance: { state: "enabled", disabledReason: null },
      prepareHarnessCommandInvocation: async () => {
        throw Error("New recipe must not invoke a harness")
      },
    } as never)
    if (typed) assert.equal(actions.invokeTypedSlashCommand(value, () => {}), true)
    else actions.executeSlashCommand(command!)
    assert.equal(drafts.length, 1)
    return drafts[0]
  }
  assert.deepEqual(run("/new-recipe Fix the login test\nand add a case", true), {
    text: "Fix the login test\nand add a case",
    rest: "Fix the login test\nand add a case",
  })
  assert.deepEqual(run("/new-recipe", true), { text: "", rest: "" })
  assert.deepEqual(run("Fix the login test /new-rec", false), { text: "Fix the login test", rest: "Fix the login test " })
})
