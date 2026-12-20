import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  CODEVALANCHE_KERNEL_API_VERSION,
  CODEVALANCHE_KERNEL_CAPABILITIES,
  CODEVALANCHE_KERNEL_MUTATING_CAPABILITIES,
  codevalancheKernelRequiredCapability,
  connectCodevalancheKernelHost,
  readCodevalancheKernelHelloAck,
  readCodevalancheKernelResponseEnvelope,
  readCodevalancheKernelWireError,
  readCodevalancheLocalPrefixCacheCommittedResponse,
  type CodevalancheKernelCapability,
  type CodevalancheKernelRequest,
} from "../../lib/desktop/codevalancheNativeKernelClient.ts"

// These readers are the ONE door through which a kernel host's bytes become
// something the product acts on. Every case below is a frame that must NOT get
// through, because the failure they prevent is the same one every time: a
// malformed or unrecognized host completing a handshake and then being trusted.

const CONFORMING_HELLO = {
  type: "hello_ack",
  protocolVersion: 1,
  apiVersion: CODEVALANCHE_KERNEL_API_VERSION,
  bulkProtocolVersion: 2,
  concurrentWorkers: 2,
  host: "codevalanche-native-host",
  hostVersion: "0.1.0",
  capabilities: ["text_compute", "workspace_read"],
  mutating: false,
  pid: 4242,
}

test("the conforming handshake is accepted and normalized", () => {
  const hello = readCodevalancheKernelHelloAck(CONFORMING_HELLO)
  assert.ok(hello)
  assert.equal(hello.host, "codevalanche-native-host")
  assert.equal(hello.hostVersion, "0.1.0")
  assert.equal(hello.apiVersion, CODEVALANCHE_KERNEL_API_VERSION)
  assert.equal(hello.bulkProtocolVersion, 2)
  assert.equal(hello.concurrentWorkers, 2)
  assert.equal(hello.pid, 4242)
  assert.deepEqual([...hello.capabilities], ["text_compute", "workspace_read"])
  assert.equal(hello.mutating, false)
})

const REFUSED_HANDSHAKES: ReadonlyArray<readonly [string, unknown]> = [
  ["not an object", "hello_ack"],
  ["an array", []],
  ["null", null],
  ["a different frame type", { ...CONFORMING_HELLO, type: "hello" }],
  ["a missing frame type", { ...CONFORMING_HELLO, type: undefined }],
  ["a protocol version this client does not speak", { ...CONFORMING_HELLO, protocolVersion: 2 }],
  ["a protocol version as a string", { ...CONFORMING_HELLO, protocolVersion: "1" }],
  ["an api version this client does not speak", { ...CONFORMING_HELLO, apiVersion: 99 }],
  ["a missing api version", { ...CONFORMING_HELLO, apiVersion: undefined }],
  ["a bulk version this client does not speak", { ...CONFORMING_HELLO, bulkProtocolVersion: 1 }],
  ["a missing bulk version", { ...CONFORMING_HELLO, bulkProtocolVersion: undefined }],
  ["a serial host", { ...CONFORMING_HELLO, concurrentWorkers: 1 }],
  ["a fractional worker count", { ...CONFORMING_HELLO, concurrentWorkers: 2.5 }],
  ["a blank host name", { ...CONFORMING_HELLO, host: "   " }],
  ["a missing host name", { ...CONFORMING_HELLO, host: undefined }],
  ["a blank host version", { ...CONFORMING_HELLO, hostVersion: "" }],
  ["capabilities that are not an array", { ...CONFORMING_HELLO, capabilities: "text_compute" }],
  ["a capability that is not a string", { ...CONFORMING_HELLO, capabilities: [1] }],
  ["a capability outside the known set", { ...CONFORMING_HELLO, capabilities: ["root"] }],
  ["a capability with the wrong spelling", { ...CONFORMING_HELLO, capabilities: ["workspace-write"] }],
  ["a pid of zero", { ...CONFORMING_HELLO, pid: 0 }],
  ["a negative pid", { ...CONFORMING_HELLO, pid: -1 }],
  ["a fractional pid", { ...CONFORMING_HELLO, pid: 12.5 }],
  ["a pid as a string", { ...CONFORMING_HELLO, pid: "4242" }],
  ["a missing mutating flag", { ...CONFORMING_HELLO, mutating: undefined }],
  ["a mutating flag that is not a boolean", { ...CONFORMING_HELLO, mutating: "no" }],
]

for (const [label, frame] of REFUSED_HANDSHAKES) {
  test(`the handshake reader refuses ${label}`, () => {
    assert.equal(readCodevalancheKernelHelloAck(frame), null)
  })
}

test("an unknown capability is refused rather than passed through", () => {
  // The point of this one specifically: a host that invents a capability must
  // not have it forwarded to the product as though the client understood it.
  const hello = readCodevalancheKernelHelloAck({
    ...CONFORMING_HELLO,
    capabilities: ["text_compute", "quantum_write"],
  })
  assert.equal(hello, null)
})

test("a conforming ok envelope is readable and carries its result tag", () => {
  const envelope = readCodevalancheKernelResponseEnvelope({
    id: 7,
    status: "ok",
    result: "patch",
    diff: "--- a\n",
    hunks: 1,
  })
  assert.ok(envelope)
  assert.equal(envelope.ok, true)
  assert.equal(envelope.id, 7)
  assert.equal(envelope.ok === true ? envelope.frame.result : null, "patch")
})

test("a conforming err envelope carries the kernel code verbatim", () => {
  const envelope = readCodevalancheKernelResponseEnvelope({
    id: 8,
    status: "err",
    error: {
      kernel: "workspace",
      code: "anchor_ambiguous",
      detail: "the anchor matches 3 times",
      path: "src/a.rs",
      callerFixable: true,
    },
  })
  assert.ok(envelope)
  assert.equal(envelope.ok, false)
  if (envelope.ok === false) {
    assert.equal(envelope.error.kernel, "workspace")
    assert.equal(envelope.error.code, "anchor_ambiguous")
    assert.equal(envelope.error.path, "src/a.rs")
    assert.equal(envelope.error.callerFixable, true)
  }
})

const REFUSED_ENVELOPES: ReadonlyArray<readonly [string, unknown]> = [
  ["a missing id", { status: "ok", result: "patch" }],
  ["a string id", { id: "1", status: "ok", result: "patch" }],
  ["a negative id", { id: -1, status: "ok", result: "patch" }],
  ["a status that is neither ok nor err", { id: 1, status: "maybe", result: "patch" }],
  ["an ok envelope with no result tag", { id: 1, status: "ok" }],
  ["an ok envelope with an empty result tag", { id: 1, status: "ok", result: "" }],
  ["an err envelope with no error", { id: 1, status: "err" }],
  ["an err envelope whose error is a string", { id: 1, status: "err", error: "boom" }],
  [
    "an err envelope whose error has no code",
    { id: 1, status: "err", error: { kernel: "text", detail: "x", callerFixable: false } },
  ],
  [
    "an err envelope whose callerFixable is not a boolean",
    { id: 1, status: "err", error: { kernel: "text", code: "no_match", detail: "", callerFixable: "yes" } },
  ],
]

for (const [label, frame] of REFUSED_ENVELOPES) {
  test(`the response reader refuses ${label}`, () => {
    assert.equal(readCodevalancheKernelResponseEnvelope(frame), null)
  })
}

test("the wire-error reader refuses a payload it cannot attribute", () => {
  assert.equal(readCodevalancheKernelWireError({ code: "no_match", detail: "", callerFixable: true }), null)
  assert.equal(readCodevalancheKernelWireError({ kernel: "  ", code: "no_match", detail: "", callerFixable: true }), null)
  assert.ok(readCodevalancheKernelWireError({ kernel: "text", code: "no_match", detail: "", callerFixable: true }))
})

// The capability table is duplicated on the TypeScript side so a caller can
// refuse locally instead of paying a round trip. A duplicated table that drifts
// is worse than none, so its shape is pinned here: every request type maps to
// exactly one capability, and the mapping is exhaustive.

const ALL_REQUEST_TYPES: ReadonlyArray<CodevalancheKernelRequest["type"]> = [
  "textDiff",
  "textFormatPatch",
  "textApplyPatch",
  "textSearch",
  "textApplyEdits",
  "textReplace",
  "workspaceRead",
  "workspaceStat",
  "workspacePlan",
  "workspaceEvaluatePolicy",
  "workspaceApply",
  "workspaceRecover",
  "fsBorrowOffer",
  "fsBorrowCommit",
  "fsLocalPrefixCacheCommit",
  "fsWriteAtomic",
  "fsSweepAtomicTemps",
  "fsLockTryAcquire",
  "fsLockHeartbeat",
  "fsLockRelease",
  "indexWalk",
  "indexRefresh",
  "indexGrep",
  "indexConversationSearch",
  "indexSymbols",
]

test("every request type maps to a known capability", () => {
  const known = new Set<string>(CODEVALANCHE_KERNEL_CAPABILITIES)
  for (const type of ALL_REQUEST_TYPES) {
    const capability = codevalancheKernelRequiredCapability(type)
    assert.ok(known.has(capability), `${type} mapped to unknown capability ${capability}`)
  }
})

test("no read-only request family requires a mutating capability", () => {
  const readOnly: ReadonlyArray<CodevalancheKernelRequest["type"]> = [
    "textDiff",
    "textFormatPatch",
    "textApplyPatch",
    "textSearch",
    "textApplyEdits",
    "textReplace",
    "workspaceRead",
    "workspaceStat",
    "workspacePlan",
    "workspaceEvaluatePolicy",
    "indexWalk",
    "indexRefresh",
    "indexGrep",
    "indexConversationSearch",
    "indexSymbols",
  ]
  for (const type of readOnly) {
    const capability = codevalancheKernelRequiredCapability(type)
    assert.equal(
      CODEVALANCHE_KERNEL_MUTATING_CAPABILITIES.has(capability),
      false,
      `${type} must not require the mutating capability ${capability}`,
    )
  }
})

test("every mutating request family requires a mutating capability", () => {
  const mutating: ReadonlyArray<CodevalancheKernelRequest["type"]> = [
    "workspaceApply",
    "workspaceRecover",
    "fsBorrowOffer",
    "fsBorrowCommit",
    "fsLocalPrefixCacheCommit",
    "fsWriteAtomic",
    "fsSweepAtomicTemps",
    "fsLockTryAcquire",
    "fsLockHeartbeat",
    "fsLockRelease",
  ]
  for (const type of mutating) {
    const capability = codevalancheKernelRequiredCapability(type)
    assert.equal(
      CODEVALANCHE_KERNEL_MUTATING_CAPABILITIES.has(capability),
      true,
      `${type} must require a mutating capability, got ${capability}`,
    )
  }
})

const PREFIX_CACHE_COMMITTED = {
  result: "localPrefixCacheCommitted",
  resource: "local-prefix-cache",
  operationId: "cache-1",
  requestSha256: "1".repeat(64),
  requestLeaseId: "lease-1",
  requestLeaseDigest: "2".repeat(64),
  cacheRootIdentitySha256: "3".repeat(64),
  cacheNamespaceSha256: "4".repeat(64),
  slotId: 0,
  slotIdentityBeforeSha256: null,
  slotIdentityAfterSha256: "5".repeat(64),
  save: { filename: "affinity.publication.slot", bytes: 12, sha256: "6".repeat(64) },
  index: {
    filename: "index.json",
    beforeSha256: null,
    afterSha256: "7".repeat(64),
    entryCountAfter: 1,
    totalBytesAfter: 12,
    identityAfterSha256: "8".repeat(64),
  },
  deletedTargets: [{ filename: "old.slot", identitySha256: "9".repeat(64) }],
  transactionReceiptSha256: "a".repeat(64),
  handlesRetainedThroughCommit: true,
  durable: true,
  committed: true,
} as const

test("the local prefix cache receipt reader accepts only the complete kernel observation", () => {
  assert.deepEqual(
    readCodevalancheLocalPrefixCacheCommittedResponse(PREFIX_CACHE_COMMITTED),
    PREFIX_CACHE_COMMITTED,
  )
})

test("the local prefix cache receipt reader fails closed on weakened or extended observations", () => {
  assert.equal(readCodevalancheLocalPrefixCacheCommittedResponse({
    ...PREFIX_CACHE_COMMITTED,
    durable: false,
  }), null)
  assert.equal(readCodevalancheLocalPrefixCacheCommittedResponse({
    ...PREFIX_CACHE_COMMITTED,
    requestSha256: "not-a-digest",
  }), null)
  assert.equal(readCodevalancheLocalPrefixCacheCommittedResponse({
    ...PREFIX_CACHE_COMMITTED,
    futureMeaning: true,
  }), null)
  assert.equal(readCodevalancheLocalPrefixCacheCommittedResponse({
    ...PREFIX_CACHE_COMMITTED,
    deletedTargets: [{ ...PREFIX_CACHE_COMMITTED.deletedTargets[0], sizeBytes: 1 }],
  }), null)
})

test("exactly the workspace_write capability is classified as mutating", () => {
  const mutating = CODEVALANCHE_KERNEL_CAPABILITIES.filter((capability: CodevalancheKernelCapability) =>
    CODEVALANCHE_KERNEL_MUTATING_CAPABILITIES.has(capability),
  )
  assert.deepEqual([...mutating], ["workspace_write"])
})

test("kernel helper process does not inherit parent credentials or arbitrary environment", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "codevalanche-kernel-child-env-"))
  const capturedEnvironment = path.join(root, "environment.json")
  t.after(() => rm(root, { recursive: true, force: true }))

  const session = await connectCodevalancheKernelHost({
    executablePath: process.execPath,
    clientName: "native-child-env-test",
    capabilities: [],
    args: ["-e", [
      "const fs = require('node:fs')",
      "fs.writeFileSync(process.argv[1], JSON.stringify(process.env))",
      "process.stdout.write(JSON.stringify({ type: 'hello_ack', protocolVersion: 1, apiVersion: 1, bulkProtocolVersion: 2, concurrentWorkers: 2, host: 'fixture', hostVersion: '1', capabilities: [], mutating: false, pid: process.pid }) + '\\n')",
      "setInterval(() => {}, 1_000)",
    ].join(";"), capturedEnvironment],
    env: {
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      HTTPS_PROXY: "http://proxy.invalid:8080",
      OPENAI_API_KEY: "provider-secret",
      CODEVALANCHE_SESSION_SECRET: "session-secret",
      CODEVALANCHE_DESKTOP_LAUNCH_TOKEN: "launch-token",
      ARBITRARY_PARENT_VALUE: "must-not-cross",
    },
  })
  try {
    const observed = JSON.parse(await readFile(capturedEnvironment, "utf8")) as Record<string, string>
    assert.equal(observed.OPENAI_API_KEY, undefined)
    assert.equal(observed.CODEVALANCHE_SESSION_SECRET, undefined)
    assert.equal(observed.CODEVALANCHE_DESKTOP_LAUNCH_TOKEN, undefined)
    assert.equal(observed.HTTPS_PROXY, undefined)
    assert.equal(observed.ARBITRARY_PARENT_VALUE, undefined)
  } finally {
    session.kill()
  }
})
