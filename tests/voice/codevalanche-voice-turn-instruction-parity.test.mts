/**
 * The hands-free instruction exists twice: the renderer appends it to a spoken
 * turn (`codevalancheVoiceSpokenReply.ts`) and the native queue re-appends its
 * own copy when it folds queued messages into one turn
 * (`codevalanche-agent-runtime/src/workspace/queue_coalesce.rs`).
 *
 * On 9 Nov 2026 the Rust copy was found ten days behind: it still asked for
 * `<voice>…</voice>` with no language and knew nothing of `<voice … end>`, so
 * a folded turn was read in the wrong voice and could not close the
 * conversation. Nothing compared the two. This does, on Windows, without cargo.
 */
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_VOICE_TURN_CLOSE,
  CODEVALANCHE_VOICE_TURN_INSTRUCTION,
  CODEVALANCHE_VOICE_TURN_OPEN,
} from "../../lib/codevalanche/voice/codevalancheVoiceSpokenReply.ts"

const RUST = path.join(import.meta.dirname, "..", "..", "desktop", "native", "rust", "codevalanche-agent-runtime", "src", "workspace", "queue_coalesce.rs")

/** The value of a Rust `&str` constant written as one literal or as `concat!(…)` of literals. */
function readRustStr(source: string, name: string): string {
  const declaration = new RegExp(`pub const ${name}: &str = (concat!\\(([\\s\\S]*?)\\n\\);|"((?:[^"\\\\]|\\\\.)*)";)`, "u").exec(source)
  assert.ok(declaration, `${name} is not a string constant in queue_coalesce.rs`)
  const body = declaration[2] ?? `"${declaration[3]}"`
  const literals = [...body.matchAll(/"((?:[^"\\]|\\.)*)"/gu)].map(match => match[1]!)
  assert.ok(literals.length > 0, `${name} holds no string literal`)
  return literals.map(literal => literal.replace(/\\(u\{([0-9a-fA-F]+)\}|.)/gu, (_escape, kind: string, code: string | undefined) => {
    if (code) return String.fromCodePoint(Number.parseInt(code, 16))
    if (kind === "n") return "\n"
    if (kind === "t") return "\t"
    return kind
  })).join("")
}

test("the native queue appends the same hands-free instruction as the renderer, word for word", () => {
  const source = fs.readFileSync(RUST, "utf8")
  assert.equal(readRustStr(source, "VOICE_TURN_INSTRUCTION"), CODEVALANCHE_VOICE_TURN_INSTRUCTION)
  assert.equal(readRustStr(source, "VOICE_TURN_OPEN"), CODEVALANCHE_VOICE_TURN_OPEN)
  assert.equal(readRustStr(source, "VOICE_TURN_CLOSE"), CODEVALANCHE_VOICE_TURN_CLOSE)
})

test("the instruction says what a voice conversation needs of an agent", () => {
  const instruction = CODEVALANCHE_VOICE_TURN_INSTRUCTION
  // Names the language of the block, and how to close the conversation.
  assert.match(instruction, /<voice lang="xx">…<\/voice>/u)
  assert.match(instruction, /<voice lang="xx" end>/u)
  // The words are a transcript: a misheard name is matched to the project, not asked about.
  assert.match(instruction, /speech recognition, which mishears/u)
  assert.match(instruction, /match names to what exists in the project, and ask only when you cannot tell/u)
  // Voice changes how the agent reports, not what it can do.
  assert.match(instruction, /use your tools and do the work they ask for, rather than describing it/u)
  // Before ANY tool it says what it is about to do (11 Nov 2026: "long work" was the model's guess, and three
  // turns of eleven began with 5 to 11 s of silence), and the result comes in a new block (each block is said).
  assert.match(instruction, /Before you use any tool, first say what you are about to do, in one short sentence in a spoken block, so that they are never left in silence/u)
  assert.match(instruction, /when the work is done, say the result in a new spoken block/u)
  assert.match(instruction, /One update covers the tool calls that serve the same purpose/u)
  assert.match(instruction, /Report a result only after checking it/u)
  assert.match(instruction, /Ask about the first missing fact by itself/u)
  assert.match(instruction, /one short spoken sentence.*second only when needed/u)
  assert.doesNotMatch(instruction, /more than a moment/u)
  // Nothing is spelled out character by character (an address was read as "http colon slash slash...").
  assert.match(instruction, /never spell out an address, a path or a command either: say that it is on screen and write it after the block/u)
  // The voice starts when the first sentence ends: a few words that already answer, never a greeting or an echo.
  assert.match(instruction, /Make the block's first sentence a few words that already answer or say what you will do, so that the voice can start at once/u)
  assert.match(instruction, /no greeting, no question of theirs said back, and not the same opening every time/u)
  // Written for the ear: numbers in words, names as a person says them, and no offer of more help at every end.
  assert.match(instruction, /write numbers and units in words, and say a name from the code the way a person would say it/u)
  assert.match(instruction, /do not close by offering more help/u)
  // One question at a time, and it waits.
  assert.match(instruction, /ask one short question and wait for it/u)
  // Short enough to ride on every spoken turn.
  assert.ok(instruction.length < 2_600, `the instruction grew to ${instruction.length} characters`)
})
