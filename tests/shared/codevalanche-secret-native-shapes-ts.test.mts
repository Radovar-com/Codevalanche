/**
 * The TypeScript redactors mask the same credential shapes as the native ones:
 * the whole-text pass, the live text stream at every chunk split, and the
 * frame boundaries. The shape lists are compared with the generated Rust table
 * so the two sides cannot drift apart again.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  findNativeSecretShapes,
  NATIVE_SECRET_TRIGGER_SOURCE,
  STREAM_SECRET_SHAPES,
  secretShapeBodyAccepts,
  type NativeSecretShape,
} from "../../lib/codevalanche/redaction/secretShapes.ts"
import { ownerSecretFrameBoundaries, redactSecretLikePlainText } from "../../lib/agent/codevalancheSecretLikeRedaction.ts"
import { CodevalancheSecretTextStream } from "../../lib/agent/codevalancheSecretLikeTextStream.ts"
import { CodexRawTextContext } from "../../lib/desktop/codexAssistantTextAssembly.ts"

const RUST_TABLE = new URL("../../desktop/native/rust/codevalanche-redaction/src/shapes_generated.rs", import.meta.url)
const RUST_BODY: Record<string, string> = { Word: "word", WordDash: "wordDash", AlnumDash: "alnumDash", Alnum: "alnum", UpperDigit: "upperDigit" }

function rustTable(name: string): NativeSecretShape[] {
  const source = readFileSync(RUST_TABLE, "utf8")
  const block = new RegExp(`pub const ${name}: &\\[TokenShape\\] = &\\[([\\s\\S]*?)\\];`, "u").exec(source)?.[1]
  assert.ok(block, `${name} is missing from the generated Rust table`)
  return [...block.matchAll(/shape\("([^"]+)", "([^"]+)", Body::(\w+), (\d+), (None|Some\((\d+)\))\)/gu)].map((match) => ({
    name: match[1]!, prefix: match[2]!, body: RUST_BODY[match[3]!]!, min: Number(match[4]), max: match[6] ? Number(match[6]) : null,
  }))
}

/** A body the shape accepts, long enough to be masked. */
function token(shape: NativeSecretShape): string {
  const accepts = secretShapeBodyAccepts(shape.body)
  const alphabet = [..."aB3cD4eF5gH6jK7mN8pQ9rS2tU"].filter((character) => accepts(character.charCodeAt(0)))
  const length = shape.max ?? shape.min + 5
  return shape.prefix + Array.from({ length }, (_, index) => alphabet[index % alphabet.length]).join("")
}

function stream(chunks: readonly string[]): string {
  const source = new CodexRawTextContext(), redactor = new CodevalancheSecretTextStream(source, [])
  let out = "", offset = 0
  for (const chunk of chunks) { source.add(chunk, ""); out += redactor.push(offset, chunk); offset += chunk.length }
  out += redactor.finish(); redactor.release()
  return out
}

test("the TypeScript shape lists are the generated Rust lists", () => {
  const native = rustTable("SHAPES")
  // The stream keeps the first shape of a prefix: its own thresholds win.
  const expected = [...rustTable("STREAM_OVERRIDES"), ...native]
    .filter((shape, index, all) => all.findIndex((other) => other.prefix === shape.prefix) === index)
  assert.deepEqual(STREAM_SECRET_SHAPES, expected)
  assert.equal(NATIVE_SECRET_TRIGGER_SOURCE, native.map(({ prefix }) => prefix.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")).join("|"))
  for (const prefix of ["github_pat_", "hf_", "xoxb-", "xoxp-", "AKIA", "ASIA", "glpat-", "npm_", "rk_live_", "sk_live_", "gho_"]) {
    assert.ok(STREAM_SECRET_SHAPES.some((shape) => shape.prefix === prefix), `the stream does not know ${prefix}`)
  }
})

for (const shape of rustTable("SHAPES")) {
  test(`${shape.name}: the whole-text finder keeps the native prefix, body and length`, () => {
    const alphabet = Array.from({ length: 95 }, (_, index) => String.fromCharCode(32 + index)).filter((character) => secretShapeBodyAccepts(shape.body)(character.charCodeAt(0)))
    const body = (length: number) => Array.from({ length }, (_, index) => alphabet[index % alphabet.length]).join("")
    const ends = (length: number) => findNativeSecretShapes(shape.prefix + body(length)).filter(({ start }) => start === 0).map(({ end }) => end)
    assert.deepEqual(ends(shape.min - 1), [], "one character short is not a token")
    // Every character of the body class is accepted, so the match runs to the end.
    const long = shape.max ?? Math.max(shape.min, alphabet.length)
    assert.deepEqual(ends(long), [shape.prefix.length + long])
    assert.deepEqual(ends(shape.min), [shape.prefix.length + shape.min])
    if (shape.max !== null) assert.deepEqual(ends(shape.max + 1), [shape.prefix.length + shape.max], "the body stops at its limit")
    for (let code = 32; code < 127; code += 1) {
      if (secretShapeBodyAccepts(shape.body)(code)) continue
      const cut = shape.prefix + body(shape.min - 1) + String.fromCharCode(code)
      assert.deepEqual(findNativeSecretShapes(cut).filter(({ start }) => start === 0), [], `${JSON.stringify(cut.at(-1))} is not part of the body`)
    }
  })
}

for (const shape of STREAM_SECRET_SHAPES) {
  const secret = token(shape)
  const text = `key ${secret} end`

  test(`${shape.name}: the whole text hides it`, () => {
    assert.equal(redactSecretLikePlainText(text), "key [REDACTED] end")
    assert.equal(redactSecretLikePlainText(`{"note":"${secret}"}`), '{"note":"[REDACTED]"}')
    assert.ok(ownerSecretFrameBoundaries(text).includes(4 + shape.prefix.length), "no frame boundary after the prefix")
  })

  test(`${shape.name}: the stream hides it at every split point and one character at a time`, () => {
    for (let split = 1; split < text.length; split += 1) {
      assert.equal(stream([text.slice(0, split), text.slice(split)]), "key [REDACTED] end", `split at ${split}`)
    }
    assert.equal(stream([...text]), "key [REDACTED] end")
  })

  test(`${shape.name}: inside a longer word or too short it stays`, () => {
    const inside = `key x${secret} end`
    assert.equal(redactSecretLikePlainText(inside), inside)
    assert.equal(stream([...inside]), inside)
    const short = `key ${secret.slice(0, shape.prefix.length + shape.min - 1)} end`
    assert.equal(redactSecretLikePlainText(short), short)
    assert.equal(stream([...short]), short)
  })
}
