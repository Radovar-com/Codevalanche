/**
 * NO SHIPPED CATALOG ENTRY MAY BE DOWNLOADABLE WITHOUT A USABLE DIGEST.
 *
 * This file exists because of a finding that turned out to be half right, and
 * the half that was wrong is worth writing down.
 *
 * THE FINDING, as it was handed over: "integrity is opt-in at runtime in the
 * shipped download path", citing
 *
 *     const hash = model.gguf.sha256 ? crypto.createHash("sha256") : null
 *     if (!expectedSha256) return ""
 *
 * and noting that `assertCodevalancheDesktopLocalAiCatalogSchema`, the guard that
 * would forbid a digest-free entry, has zero product call sites. The proposed
 * fix was to make a digest-free entry unconstructable rather than to add a call
 * site.
 *
 * WHAT ACTUALLY TURNED OUT TO BE TRUE. Those branches are not an oversight. The
 * absence of a catalog digest is a MODELLED STATE with its own contract, named
 * in the suite that owns it: "an existing valid final installation is idempotent
 * with zero fetch and zero hash WITHOUT CATALOG AUTHORITY"
 * (tests/codevalanche-desktop-managed-local-engine-model-store.test.mts). Thirteen
 * cases there construct it deliberately, to exercise legacy partials, migration,
 * resume and promotion for artifacts that predate digests. Hardening the runtime
 * to refuse it — which was tried, and measured — turns those thirteen RED. It
 * would not have been a fix; it would have been one contract broken to enforce
 * another.
 *
 * SO WHERE IS THE PROPERTY ACTUALLY GUARANTEED? At the only place a catalog
 * entry can enter the system. The catalog is a static TypeScript module — nothing
 * parses it from disk, an update feed, or the network — and `gguf.sha256` is
 * declared `readonly sha256: string`, required. A digest-free downloadable entry
 * is therefore unconstructable already, exactly as the handoff proposed, and the
 * runtime's tolerance is reachable only by a test that deletes the field.
 *
 * WHAT THIS FILE ADDS is the thing that was missing: the guarantee was true and
 * unwatched. `assertCodevalancheDesktopLocalAiCatalogSchema` is a test-only guard, so
 * nothing failed if a future entry arrived with `sha256?:` or a malformed value.
 * Now something does.
 */

import assert from "node:assert/strict"
import test from "node:test"

import { CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG } from "../../lib/desktop/codevalancheDesktopLocalAiCatalog.ts"

const DOWNLOADABLE = CODEVALANCHE_DESKTOP_LOCAL_AI_CATALOG.filter((entry) => entry.gguf)

test("the catalog has downloadable entries at all — otherwise every pin below is vacuous", () => {
  assert.ok(DOWNLOADABLE.length > 0, "no entry carries a `gguf` block; this file would prove nothing")
})

test("every downloadable catalog entry carries a SHA-256 of the exact form a comparison needs", (t) => {
  t.diagnostic(`downloadable entries: ${DOWNLOADABLE.map((entry) => entry.tag).join(", ")}`)
  for (const entry of DOWNLOADABLE) {
    const digest = entry.gguf?.sha256
    assert.equal(
      typeof digest,
      "string",
      `${entry.tag} has no sha256. A downloadable entry without one is verified by SIZE ALONE, and a size ` +
        "check is satisfied by any file of the right length — including one an attacker chose.",
    )
    assert.match(
      String(digest),
      /^[0-9a-f]{64}$/u,
      `${entry.tag} has sha256=${JSON.stringify(digest)}, which is not 64 lowercase hex. A digest that cannot ` +
        "be compared byte-for-byte is not a digest; uppercase or truncated values fail comparison silently " +
        "rather than loudly.",
    )
  }
})

test("no downloadable entry declares a zero or negative size either", () => {
  // The size is the OTHER half of admission, and a zero size makes the size
  // check itself vacuous — it would admit an empty file.
  for (const entry of DOWNLOADABLE) {
    const size = entry.gguf?.sizeBytes
    assert.equal(typeof size, "number", `${entry.tag} has no sizeBytes`)
    assert.ok(Number.isSafeInteger(size) && Number(size) > 0, `${entry.tag} has sizeBytes=${String(size)}`)
  }
})

test("digest and size are DISTINCT per artifact — a copy-paste would make two models verify as one", () => {
  // Cheap, and it catches the mistake a human actually makes when adding a
  // catalog row: duplicating the line above and changing only the name.
  const byDigest = new Map<string, string[]>()
  for (const entry of DOWNLOADABLE) {
    const digest = String(entry.gguf?.sha256)
    byDigest.set(digest, [...(byDigest.get(digest) ?? []), entry.tag])
  }
  for (const [digest, tags] of byDigest) {
    assert.equal(
      tags.length,
      1,
      `${tags.join(" and ")} share the digest ${digest}. Either they are the same artifact under two names, ` +
        "or one row was copied and its digest not updated — and the second case installs the wrong bytes " +
        "while every check passes.",
    )
  }
})
