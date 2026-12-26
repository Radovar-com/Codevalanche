import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/repair-r09/L2/_loader/register.mts"

import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"

import React from "react"
import { renderToStaticMarkup } from "react-dom/server"

/**
 * Maintainer, 23 Dec 2026: every provider, agent and import app shows its own
 * official mark, in every edition. The marks are never replaced with letters.
 * When a vendor changes its logo, take the new official file and its new hash.
 */
const { EXTERNAL_AGENT_MARK_GLYPHS, OpenAiSymbolGlyph, PROVIDER_BRAND_GLYPHS } = await import("../../app/studio/_components/ProviderBrandGlyphs.tsx")

/** Marks that belong to no vendor: our local engine and a generic port. */
const OWN_MARKS = new Set(["creator-local", "openai-compatible", "compatible-cloud"])

const OFFICIAL_FILES: Readonly<Record<string, string>> = {
  openai: "ed615b8fd9703863918daae6106396a42926fd167abc1bcad4aca860ff0f7ba6",
  anthropic: "b150888bc7257af83e3b85d3c2be4294f88986026f8168f6c12fc1fde6697350",
  gemini: "f56df33f86dc0c0257da337c63bf7ad68c0a1b27b796ec707e147984351bccb3",
  deepseek: "9d4d72e889a2cc20b1d0bfdb4e115a499a9800cbc3ce3d129d72d6bed2e75001",
  grok: "c3db0dfaf760b702b8490c6cbefe07fd8bfe00db43cae6a0acccf768f44d6179",
  zai: "07a45e8e35b0b631ed2c68cd1cb041f9721b1ceeb0bd0e34f1459b0304a741c7",
  moonshot: "74d1f0e5f1fa00441cadb24165819aa6ed5117eb86901285d71dc39212030d50",
  meta: "189f72cea890767357bf56e0a7cc6a1a6b1a4e21185a4fd54005b76bfc04171f",
  lmstudio: "2cf30cbb8849fe745c6a6e0b772e52b39208d21643f974d4634873c1d299b15f",
  antigravity: "de7911c3d206a3d2fe3d5b4e76e84b185c581d7a259406f64db247b5b824f02e",
  kimi: "74d1f0e5f1fa00441cadb24165819aa6ed5117eb86901285d71dc39212030d50",
  opencode: "e29bbe33380ad1c1ada9134b52f229d30e9776d60481512c9d81f2bb6f37def9",
  pi: "abd66e7868b2d24f0f0895f9237ee8a6dcb22337583b0dc54aeb595acecb4d6b",
}

const IMPORT_FILES: Readonly<Record<string, string>> = {
  "orca.png": "6fe3a556d695b5a27b70b0f8cda0ca4767390f013895c41d365a32fa4704c4cf",
  "synara.png": "3914e01ffa931a12adef6531e90adbdeb1a267cf3721dbfe8291fe81a77b05b3",
  "t3-code.svg": "fbceddbceeb75136fb8e2c702cf0fe459d153b629abbda6262a63d7c4c65e673",
  "zcode.png": "edd87a182097389b0f59c07f8de283dbe433c9d37cd6e9a2a372611516ab81eb",
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex")
const vendorMarks = Object.entries({ ...PROVIDER_BRAND_GLYPHS, ...EXTERNAL_AGENT_MARK_GLYPHS }).filter(([id]) => !OWN_MARKS.has(id))

test("every vendor has a pinned official mark", () => {
  assert.deepEqual(vendorMarks.map(([id]) => id).sort(), Object.keys(OFFICIAL_FILES).sort())
})

for (const [id, Glyph] of vendorMarks) {
  test(`${id} draws its vendor's own file, never letters`, () => {
    const html = renderToStaticMarkup(React.createElement(Glyph))
    assert.doesNotMatch(html, /<text\b/u, `${id} is drawn with letters`)
    const file = /<image href="data:image\/[a-z+]+;base64,([^"]+)"/u.exec(html)?.[1]
    assert.ok(file, `${id} does not embed the vendor's file`)
    assert.equal(sha256(Buffer.from(file, "base64")), OFFICIAL_FILES[id])
  })
}

test("the small OpenAI symbol is the official knot, never letters", () => {
  const html = renderToStaticMarkup(React.createElement(OpenAiSymbolGlyph))
  assert.doesNotMatch(html, /<text\b/u)
  assert.match(html, /<path fill="currentColor" d="M75\.91 73\.628/u)
})

test("the import apps keep their own icons", () => {
  for (const [name, hash] of Object.entries(IMPORT_FILES)) {
    assert.equal(sha256(readFileSync(new URL(`../../public/brand/import/${name}`, import.meta.url))), hash, name)
  }
})
