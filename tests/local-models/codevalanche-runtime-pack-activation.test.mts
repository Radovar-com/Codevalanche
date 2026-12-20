import assert from "node:assert/strict"
import crypto from "node:crypto"
import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import * as runtimePackActivation from "../../lib/ai/runtimePackActivation.ts"

const {
  activateCodevalancheRuntimePack,
  readCodevalancheRuntimePackActivePointer,
  rollbackCodevalancheRuntimePack,
  verifyCodevalancheRuntimePackSignature,
} = runtimePackActivation

/**
 * F6, WO-LOCAL-RUNTIME-BUS: signed activation with anti-rollback, A/B
 * last-known-good, and canary-gated commit. Keys are generated per test run —
 * the pinned production key is data, the MECHANISM is what these pin.
 */

const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519")
const publicPem = publicKey.export({ type: "spki", format: "pem" }).toString()
const foreignPem = crypto.generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "pem" }).toString()

function sign(text: string): string {
  return crypto.sign(null, Buffer.from(text.replace(/\r\n/g, "\n"), "utf8"), privateKey).toString("base64")
}

async function buildPayload(root: string, files: Record<string, string>): Promise<Array<{ file: string; sizeBytes: number; sha256: string }>> {
  await mkdir(root, { recursive: true })
  const payload = []
  for (const [name, content] of Object.entries(files)) {
    const bytes = Buffer.from(content, "utf8")
    await writeFile(path.join(root, name), bytes)
    payload.push({ file: name, sizeBytes: bytes.length, sha256: crypto.createHash("sha256").update(bytes).digest("hex") })
  }
  return payload
}

function descriptorText(payload: Array<{ file: string; sizeBytes: number; sha256: string }>, revision = 1): string {
  return JSON.stringify({
    format: "codevalanche-runtime-pack/v1",
    packId: "fixture-pack",
    engine: "fixture",
    engineVersion: "0.0.1",
    packRevision: revision,
    os: ["windows"], arch: ["x64"], accelerators: ["cpu"],
    artifactFormats: ["gguf"], operations: ["chat"], protocolVersions: [1],
    entrypoint: "server.exe",
    payload,
  }, null, 2)
}

async function withLab(body: (lab: { root: string; payloadRoot: string; stateRoot: string }) => Promise<void>): Promise<void> {
  const root = await mkdtemp(path.join(os.tmpdir(), "pack-activation-"))
  try {
    await body({ root, payloadRoot: path.join(root, "payload"), stateRoot: path.join(root, "state") })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("the committed pack #1 signature verifies against the committed pinned key", async () => {
  const descriptor = await readFile(path.join(process.cwd(), "desktop/runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json"), "utf8")
  const signature = await readFile(path.join(process.cwd(), "desktop/runtime-packs/llama-cpp-b12977.codevalanche-runtime-pack.json.sig"), "utf8")
  const pinned = await readFile(path.join(process.cwd(), "desktop/runtime-packs/codevalanche-pack-signing-public.pem"), "utf8")
  assert.equal(verifyCodevalancheRuntimePackSignature(descriptor, signature, pinned), true)
  assert.equal(verifyCodevalancheRuntimePackSignature(descriptor, signature, foreignPem), false, "a foreign key must not verify")
  assert.equal(verifyCodevalancheRuntimePackSignature(descriptor.replace("b12977", "b12978"), signature, pinned), false, "one changed byte unsigns")
})

test("activation demands signature, descriptor shape and payload digests — in that order of refusal", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "engine bytes" })
    const text = descriptorText(payload)

    const badSig = await activateCodevalancheRuntimePack({ descriptorText: text, signatureBase64: "AAAA", publicKeyPem: publicPem, payloadRoot, stateRoot })
    assert.deepEqual([badSig.ok, (badSig as { code: string }).code], [false, "signature_invalid"])

    const tamperedPayload = await activateCodevalancheRuntimePack({
      descriptorText: text.replace(payload[0]!.sha256, "0".repeat(64)),
      signatureBase64: sign(text.replace(payload[0]!.sha256, "0".repeat(64))),
      publicKeyPem: publicPem, payloadRoot, stateRoot,
    })
    assert.deepEqual([tamperedPayload.ok, (tamperedPayload as { code: string }).code], [false, "payload_invalid"])

    const good = await activateCodevalancheRuntimePack({ descriptorText: text, signatureBase64: sign(text), publicKeyPem: publicPem, payloadRoot, stateRoot })
    assert.equal(good.ok, true, JSON.stringify(good))
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 1)
  })
})

test("legacy activation pointer format is read and canonicalized", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "engine bytes" })
    const text = descriptorText(payload)
    const good = await activateCodevalancheRuntimePack({ descriptorText: text, signatureBase64: sign(text), publicKeyPem: publicPem, payloadRoot, stateRoot })
    assert.equal(good.ok, true)
    const pointerPath = path.join(stateRoot, "runtime-packs", "active-fixture-pack.json")
    const pointer = JSON.parse(await readFile(pointerPath, "utf8"))
    pointer.format = "creator-runtime-pack-activation/v1"
    await writeFile(pointerPath, JSON.stringify(pointer))
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.format, "codevalanche-runtime-pack-activation/v1")
  })
})

test("on-demand install binds Rust archive verification to payload and publisher activation", async () => {
  const install = (runtimePackActivation as Record<string, unknown>).installCodevalancheOnDemandRuntimePack
  assert.equal(typeof install, "function")
  if (typeof install !== "function") return
  await withLab(async ({ root, stateRoot }) => {
    const archive = Buffer.from("publisher archive bytes", "utf8")
    const payloadBytes = Buffer.from("signed executable bytes", "utf8")
    const npmSigning = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" })
    const descriptor = {
      format: "codevalanche-runtime-pack/v1",
      packId: "publisher-pack",
      engine: "publisher runtime",
      engineVersion: "1.0.0",
      packRevision: 1,
      os: ["windows"], arch: ["x64"], accelerators: ["cpu"],
      artifactFormats: ["native-cli"], operations: ["codex"], protocolVersions: [1],
      entrypoint: "bin/tool.exe",
      payload: [{
        file: "bin/tool.exe",
        sizeBytes: payloadBytes.length,
        sha256: crypto.createHash("sha256").update(payloadBytes).digest("hex"),
      }],
    }
    const text = `${JSON.stringify(descriptor, null, 2)}\n`
    const archiveSha512 = crypto.createHash("sha512").update(archive).digest("base64")
    const npmPackage = "@publisher/runtime"
    const npmVersion = "1.0.0-win32-x64"
    const npmSignature = crypto.sign(
      "sha256",
      Buffer.from(`${npmPackage}@${npmVersion}:sha512-${archiveSha512}`, "utf8"),
      npmSigning.privateKey,
    ).toString("base64")
    const source = {
      format: "codevalanche-runtime-pack-source/v1",
      packId: "publisher-pack",
      descriptorFile: "publisher-pack.json",
      descriptorSha256: crypto.createHash("sha256").update(text).digest("hex"),
      archive: {
        file: "publisher-pack.tgz",
        format: "tgz",
        payloadRoot: "package",
        url: "https://packages.example.invalid/publisher-pack.tgz",
        sizeBytes: archive.length,
        sha256: crypto.createHash("sha256").update(archive).digest("hex"),
        sha512: archiveSha512,
      },
      publisher: {
        kind: "authenticode+npm",
        package: npmPackage,
        version: npmVersion,
        npmKeyId: "SHA256:publisher-key",
        npmSignature,
        npmPublicKeySpki: npmSigning.publicKey.export({ type: "spki", format: "der" }).toString("base64"),
        subjectSha256: "1".repeat(64),
        thumbprintSha256: "2".repeat(64),
      },
    }
    const requests: Array<Record<string, unknown>> = []
    const outcome = await install({ source, descriptorText: text, stateRoot, workingRoot: root }, {
      downloadArchive: async (request: Record<string, unknown>) => {
        requests.push(request)
        await writeFile(String(request.destinationPath), archive)
        return {
          kind: "published",
          path: String(request.destinationPath),
          sha256: source.archive.sha256,
          bytes: archive.length,
          resumed: false,
        }
      },
      extractArchive: async (_archivePath: string, extractionRoot: string) => {
        const payloadRoot = path.join(extractionRoot, "package")
        await mkdir(path.join(payloadRoot, "bin"), { recursive: true })
        await writeFile(path.join(payloadRoot, "bin", "tool.exe"), payloadBytes)
      },
      readPublisherIdentity: () => ({
        status: "valid",
        subjectSha256: "1".repeat(64),
        thumbprintSha256: "2".repeat(64),
      }),
    })

    assert.equal(outcome.ok, true, JSON.stringify(outcome))
    assert.equal(requests.length, 1)
    assert.equal(requests[0]?.expectedSizeBytes, archive.length)
    assert.equal(requests[0]?.expectedSha512, source.archive.sha512)
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "publisher-pack")?.descriptor.packId, "publisher-pack")

    let badSignatureDownloads = 0
    const badSignature = await install({
      source: { ...source, publisher: { ...source.publisher, npmSignature: "AAAA" } },
      descriptorText: text,
      stateRoot: path.join(root, "bad-signature-state"),
      workingRoot: path.join(root, "bad-signature-work"),
    }, {
      downloadArchive: async () => {
        badSignatureDownloads += 1
        throw new Error("download must not start")
      },
    })
    assert.deepEqual([badSignature.ok, (badSignature as { code: string }).code], [false, "publisher_invalid"])
    assert.equal(badSignatureDownloads, 0)

    const rejectedState = path.join(root, "rejected-state")
    const rejected = await install({ source, descriptorText: text, stateRoot: rejectedState, workingRoot: root }, {
      downloadArchive: async (request: Record<string, unknown>) => {
        await writeFile(String(request.destinationPath), archive)
        return { kind: "published", path: String(request.destinationPath), sha256: source.archive.sha256, bytes: archive.length, resumed: false }
      },
      extractArchive: async (_archivePath: string, extractionRoot: string) => {
        const payloadRoot = path.join(extractionRoot, "package")
        await mkdir(path.join(payloadRoot, "bin"), { recursive: true })
        await writeFile(path.join(payloadRoot, "bin", "tool.exe"), payloadBytes)
      },
      readPublisherIdentity: () => ({ status: "unsigned_ci", subjectSha256: null, thumbprintSha256: null }),
    })
    assert.deepEqual([rejected.ok, (rejected as { code: string }).code], [false, "publisher_invalid"])
    assert.equal(readCodevalancheRuntimePackActivePointer(rejectedState, "publisher-pack"), null)
  })
})

test("the explicit pack-id activation door refuses unknown packs before download", async () => {
  const installById = (runtimePackActivation as Record<string, unknown>).installCodevalancheOnDemandRuntimePackById
  assert.equal(typeof installById, "function")
  if (typeof installById !== "function") return
  const outcome = await installById("unknown-pack", {
    resourcesPath: path.join(process.cwd(), "desktop"),
    stateRoot: path.join(os.tmpdir(), "unknown-pack-state"),
    workingRoot: path.join(os.tmpdir(), "unknown-pack-work"),
  }) as { ok: boolean; code: string }
  assert.deepEqual([outcome.ok, outcome.code], [false, "descriptor_invalid"])
})

test("anti-rollback: a signed downgrade is still a downgrade, and a same-revision fork is refused", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "v2 bytes" })
    const v2 = descriptorText(payload, 2)
    assert.equal((await activateCodevalancheRuntimePack({ descriptorText: v2, signatureBase64: sign(v2), publicKeyPem: publicPem, payloadRoot, stateRoot })).ok, true)

    const v1 = descriptorText(payload, 1)
    const downgrade = await activateCodevalancheRuntimePack({ descriptorText: v1, signatureBase64: sign(v1), publicKeyPem: publicPem, payloadRoot, stateRoot })
    assert.deepEqual([downgrade.ok, (downgrade as { code: string }).code], [false, "rollback_refused"])

    const fork = descriptorText(payload, 2).replace("fixture", "fixture") // same revision…
    const forked = fork.replace("\"engineVersion\": \"0.0.1\"", "\"engineVersion\": \"0.0.2\"") // …different content
    const forkOutcome = await activateCodevalancheRuntimePack({ descriptorText: forked, signatureBase64: sign(forked), publicKeyPem: publicPem, payloadRoot, stateRoot })
    assert.deepEqual([forkOutcome.ok, (forkOutcome as { code: string }).code], [false, "rollback_refused"])
  })
})

test("A/B: the previous activation survives as last-known-good, and rollback restores it by name", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "bytes" })
    const v1 = descriptorText(payload, 1)
    const v2 = descriptorText(payload, 2)
    await activateCodevalancheRuntimePack({ descriptorText: v1, signatureBase64: sign(v1), publicKeyPem: publicPem, payloadRoot, stateRoot })
    await activateCodevalancheRuntimePack({ descriptorText: v2, signatureBase64: sign(v2), publicKeyPem: publicPem, payloadRoot, stateRoot })

    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 2)
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack", "previous")?.packRevision, 1)

    const restored = rollbackCodevalancheRuntimePack(stateRoot, "fixture-pack")
    assert.equal(restored?.packRevision, 1)
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 1)
  })
})

test("canary: a candidate that cannot prove it serves never displaces last-known-good", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "bytes" })
    const v1 = descriptorText(payload, 1)
    await activateCodevalancheRuntimePack({ descriptorText: v1, signatureBase64: sign(v1), publicKeyPem: publicPem, payloadRoot, stateRoot })

    const v2 = descriptorText(payload, 2)
    const failed = await activateCodevalancheRuntimePack({
      descriptorText: v2, signatureBase64: sign(v2), publicKeyPem: publicPem, payloadRoot, stateRoot,
      canary: async () => { throw new Error("the fixture engine refused to answer health") },
    })
    assert.deepEqual([failed.ok, (failed as { code: string }).code], [false, "canary_failed"])
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 1, "last-known-good is live again")

    const healthy = await activateCodevalancheRuntimePack({
      descriptorText: v2, signatureBase64: sign(v2), publicKeyPem: publicPem, payloadRoot, stateRoot,
      canary: async () => true,
    })
    assert.equal(healthy.ok, true)
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 2)
  })
})

test("pointer reads and rollback reject unsafe pack ids before constructing a path", async () => {
  await withLab(async ({ root, payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "bytes" })
    const text = descriptorText(payload)
    assert.equal((await activateCodevalancheRuntimePack({
      descriptorText: text,
      signatureBase64: sign(text),
      publicKeyPem: publicPem,
      payloadRoot,
      stateRoot,
    })).ok, true)

    const active = readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")
    assert.ok(active)
    const escapedPointer = path.join(root, "outside.json")
    await writeFile(escapedPointer, JSON.stringify(active))

    const unsafeId = "x/../../../outside"
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, unsafeId), null)
    assert.equal(rollbackCodevalancheRuntimePack(stateRoot, unsafeId), null)
  })
})

test("pointer reads reject cross-field identity and revision tampering", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "bytes" })
    const text = descriptorText(payload)
    assert.equal((await activateCodevalancheRuntimePack({
      descriptorText: text,
      signatureBase64: sign(text),
      publicKeyPem: publicPem,
      payloadRoot,
      stateRoot,
    })).ok, true)

    const pointerPath = path.join(stateRoot, "runtime-packs", "active-fixture-pack.json")
    const original = JSON.parse(await readFile(pointerPath, "utf8")) as Record<string, unknown>
    const mutations: Record<string, unknown>[] = [
      { ...original, packId: "another-pack" },
      { ...original, packRevision: 2 },
      { ...original, descriptorSha256: "not-a-digest" },
      { ...original, descriptorSha256: "0".repeat(64) },
      {
        ...original,
        descriptor: { ...(original.descriptor as Record<string, unknown>), packId: "another-pack" },
      },
      {
        ...original,
        descriptor: { ...(original.descriptor as Record<string, unknown>), packRevision: 2 },
      },
    ]
    for (const candidate of mutations) {
      await writeFile(pointerPath, JSON.stringify(candidate))
      assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack"), null)
    }
  })
})

test("a candidate is never observable as active before its canary passes", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "bytes" })
    const v1 = descriptorText(payload, 1)
    assert.equal((await activateCodevalancheRuntimePack({
      descriptorText: v1,
      signatureBase64: sign(v1),
      publicKeyPem: publicPem,
      payloadRoot,
      stateRoot,
    })).ok, true)

    const v2 = descriptorText(payload, 2)
    const outcome = await activateCodevalancheRuntimePack({
      descriptorText: v2,
      signatureBase64: sign(v2),
      publicKeyPem: publicPem,
      payloadRoot,
      stateRoot,
      canary: async () => {
        assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 1)
        return true
      },
    })
    assert.equal(outcome.ok, true)
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 2)
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack", "previous")?.packRevision, 1)
  })
})

// Live bug #36 (10 Oct 2026): the caller's update gate wraps ONLY the pointer
// swap. Verification and the canary run before it, so nothing holds a running
// CLI's gate while a pack downloads or proves itself; a gate that refuses at
// the swap leaves last-known-good live and the verified candidate inactive.
test("the activation lease wraps only the pointer swap, and a refused lease leaves last-known-good active", async () => {
  await withLab(async ({ payloadRoot, stateRoot }) => {
    const payload = await buildPayload(payloadRoot, { "server.exe": "bytes" })
    const v1 = descriptorText(payload, 1)
    assert.equal((await activateCodevalancheRuntimePack({ descriptorText: v1, signatureBase64: sign(v1), publicKeyPem: publicPem, payloadRoot, stateRoot })).ok, true)
    const v2 = descriptorText(payload, 2)
    const order: string[] = []
    const healthy = await activateCodevalancheRuntimePack({
      descriptorText: v2, signatureBase64: sign(v2), publicKeyPem: publicPem, payloadRoot, stateRoot,
      canary: async () => { order.push("canary"); return true },
      withActivation: async (swap) => {
        order.push("lease")
        assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 1, "nothing swapped before the lease")
        const swapped = await swap()
        order.push("swapped")
        return swapped
      },
    })
    assert.equal(healthy.ok, true)
    assert.deepEqual(order, ["canary", "lease", "swapped"], "the canary ran before the gate was taken")
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 2)

    const v3 = descriptorText(payload, 3)
    const refused = await activateCodevalancheRuntimePack({
      descriptorText: v3, signatureBase64: sign(v3), publicKeyPem: publicPem, payloadRoot, stateRoot,
      withActivation: async () => ({ ok: false, code: "runtime_pack_busy", detail: "cli_update_cli_in_use" }),
    })
    assert.deepEqual([refused.ok, (refused as { code: string }).code], [false, "runtime_pack_busy"])
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack")?.packRevision, 2, "a refused swap changes nothing")
    assert.equal(readCodevalancheRuntimePackActivePointer(stateRoot, "fixture-pack", "previous")?.packRevision, 1)
  })
})
