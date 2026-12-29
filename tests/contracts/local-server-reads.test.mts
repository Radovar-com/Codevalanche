import { replyJson } from "../../app/studio/_components/replyJson.ts"
import assert from "node:assert/strict"
import test from "node:test"
import { readFileSync } from "node:fs"
import { stripTypeScriptTypes } from "node:module"
import { parseCodevalancheLocalBrowserReachabilityTarget } from "../../lib/codevalanche/browser/codevalancheLocalBrowserReachability.ts"
import { localServerOutput, renderLocalServerReads } from "../../scripts/contracts/generate-local-server-reads.mjs"
import { replay } from "../_helpers/codevalanchePtyReplies.ts"
import { readLocalServers, readServerDeclarationText, readServerObservation } from "../../lib/codevalanche/workspace/readLocalServers.ts"

const port = 3141
const origin = "http://127.0.0.1:3141"
const address = { host: "0.0.0.0", port, url: origin + "/" }
const server = { id: "s", displayName: "Local", command: "", ports: [port], addresses: [address] }
const declaration = { id: "d", name: "Local", port, url: address.url, source: "launch.json", running: true }
const read = (servers: unknown[], launchServers: unknown[] = []) => readLocalServers({ ok: true, servers, launchServers }, "a")

test("local server schemas track the compiled inventory and HTTP envelopes", () => {
  const source = (file: string) => readFileSync(new URL("../../" + file, import.meta.url), "utf8").replaceAll("\r", "")
  const snapshot = source(localServerOutput)
  assert.equal(renderLocalServerReads(source), snapshot)
  for (const field of ["displayName", "generatedAt", "workspaceId", "running", "launch.json", "65535"]) {
    assert.notEqual(renderLocalServerReads((file: string) => source(file).replaceAll(field, field === "65535" ? "65534" : "changed")), snapshot)
  }
  for (const field of ["launchServers", 'process: reachable.then', 'content: read["content"]']) {
    assert.throws(() => renderLocalServerReads((file: string) => source(file).replaceAll(field, "unsupported")))
  }
})

test("legacy manual servers survive without optional inventory details", () => {
  const reply = readLocalServers({ ok: true, servers: [server] }, "a")
  assert.deepEqual(reply?.servers, [server])
  assert.deepEqual(reply?.launchServers, [])
  assert.equal(reply?.incomplete, false)
  assert.deepEqual(read([])?.servers, [])
})

test("only attributed and manual servers remain, including future diagnostic fields", () => {
  const row = { ...server, workspaceId: "a", pid: 0, args: "", diagnostic: { state: "future" } }
  const reply = readLocalServers({
    ok: true, generatedAt: "2026-01-01T00:00:00Z", servers: [row, server, { ...row, workspaceId: "b" }],
    launchServers: [declaration], detail: 3,
  }, "a")
  assert.deepEqual(reply?.servers, [row, server])
  assert.deepEqual(reply?.launchServers, [declaration])
  assert.equal(reply?.detail, 3)
  assert.equal(reply?.incomplete, false)
})

test("one malformed row, address or port does not suppress valid neighbours", () => {
  const row = { ...server, addresses: [null, address], ports: [0, port, 65536, 0.1, "3141"] }
  const reply = read([null, { ...server, addresses: {} }, row], [false, declaration])
  assert.deepEqual(reply?.servers, [server])
  assert.deepEqual(reply?.launchServers, [declaration])
  assert.equal(reply?.incomplete, true)
  const malformed = readLocalServers({ ok: true, servers: [server], launchServers: {} }, "a")
  assert.deepEqual(malformed?.servers, [server])
  assert.equal(malformed?.incomplete, true)
})

test("unusable replies and mismatched ports do not become local addresses", () => {
  for (const body of [null, {}, { ok: 1, servers: [] }, { ok: false, servers: [] }, { ok: true, error: "bad", servers: [] }]) {
    assert.equal(readLocalServers(body, "a"), null)
  }
  for (const change of [{ workspaceId: "" }, { ports: [1] }, { addresses: [null] },
    { addresses: [{ ...address, url: "http://localhost:42/" }] },
    { addresses: [{ ...address, url: "http://example.invalid:3141/" }] }]) {
    assert.equal(read([{ ...server, ...change }]), null)
  }
})

test("declarations require local URLs and never supply a command through the listing", () => {
  for (const change of [{ source: "other" }, { running: "true" }, { port: 1 }, { url: "http://example.invalid:3141/" }]) {
    assert.equal(read([], [{ ...declaration, ...change }]), null)
  }
  const added = { ...declaration, command: {}, processName: "unknown", note: "future" }
  const reply = read([], [added])
  assert.deepEqual(reply?.launchServers, [{ ...declaration, note: "future" }])
  assert.deepEqual(added.command, {})
  const ipv6 = { ...declaration, port: 65535, url: "http://[::1]:65535/" }
  assert.deepEqual(read([], [ipv6])?.launchServers, [ipv6])
})

test("reachability is bound to the exact origin, with optional process details", () => {
  const body = { ok: true, origin, reachable: true }
  const seen = (value: unknown) => {
    const reply = readServerObservation(value, origin)
    return reply.kind === "observed" ? reply.observation : null
  }
  assert.equal(seen(body)?.reachable, true)
  assert.equal(seen({ ...body, process: { name: "Local" } })?.process?.name, "Local")
  assert.equal(seen({ ...body, process: { name: 7 } })?.process, undefined)
  for (const change of [{ ok: false }, { origin: origin + "/" }, { reachable: 1 }, { error: "bad" }]) {
    assert.equal(seen({ ...body, ...change }), null)
  }
})

test("the text reader preserves content but rejects another path or a failed reply", () => {
  const path = "source"
  const content = "\uFEFF{} "
  assert.equal(readServerDeclarationText({ content }, path), content)
  assert.equal(readServerDeclarationText({ ok: true, path, content }, path), content)
  for (const change of [{ ok: false }, { path: "other" }, { content: false }, { error: "bad" }]) {
    assert.equal(readServerDeclarationText({ content, ...change }, path), null)
  }
})

// Keep the real desktop aggregation and readers. Supply all I/O in memory.
async function desktopSelection(fault: string, options: { bridge?: unknown; seen?: Map<string, unknown>; urls?: string[]; declarations?: number } = {}) {
  const source = readFileSync(new URL("../../app/studio/_components/codevalancheStudioProjectLocalServers.ts", import.meta.url), "utf8")
  const body = source.slice(source.indexOf("const MAX_TERMINAL_SESSIONS"), source.indexOf("export function createCodevalancheStudioProjectLocalServerReader"))
  const reply = (status: number, body?: unknown) => ({ ok: status === 200, status, json: async () => body })
  const ports = {
    replyJson, readLocalServers, readServerDeclarationText, readServerObservation, parseCodevalancheLocalBrowserReachabilityTarget,
    stripCodevalancheAnsiEscapes: (text: string) => text,
    readCodevalancheStudioLaunchCommand: () => null,
    CodevalancheStudioError: Error, CODEVALANCHE_ROUTE_LOCAL_READ_TIMEOUT_MS: 1,
    codevalancheDesktopLocalServersRequests: { GET: () => ({ path: "/inventory", method: "GET" }) },
    codevalancheRoutePath: (path: string) => path,
    listCodevalancheAgentRunServerUrls: (_workspace: string, limit: number) => options.urls?.slice(0, limit) ?? [address.url],
    requestCodevalancheRoute: async (path: string) => {
      if (path.startsWith("/inventory?")) {
        if (fault === "offline") throw Error("offline")
        if (fault === "inventory") return reply(500)
        if (fault === "unsupported") return reply(404)
        return reply(200, { ok: true, servers: fault === "partial" ? [server, null] : [] })
      }
      if (path.includes("/files?")) {
        if (options.declarations) {
          const configurations = Array.from({ length: options.declarations }, (_, i) => ({ port: 4000 + i }))
          return reply(200, { content: JSON.stringify({ configurations }) })
        }
        if (fault === "declared-503") {
          const content = JSON.stringify({ configurations: [{ name: "Other", port: 3142 }] })
          return reply(200, { content })
        }
        if (fault === "declaration") return reply(500)
        if (fault === "invalid") return reply(200, { ok: false })
        return reply(404)
      }
      if (path.includes("/browser-reachability?")) {
        const target = new URLSearchParams(path.split("?")[1]).get("url")
        if (target === origin) return reply(200, { ok: true, origin, reachable: true })
        if (fault === "offline-check") throw Error("offline")
        if (fault === "invalid-check") return reply(200, { ok: true, origin, reachable: false })
        if (fault === "negative-check") return reply(200, { ok: true, origin: target, reachable: false })
        return reply(503)
      }
      throw Error("unexpected request")
    },
  }
  const select = Function(...Object.keys(ports), stripTypeScriptTypes(body) + "\nreturn readDesktopProjectServers")(...Object.values(ports))
  const bridge = fault === "terminal" ? { list: async () => ({ ok: false }) } : null
  return select(options.bridge ?? bridge, "a", options.seen ?? new Map(), new AbortController().signal)
}

for (const fault of ["none", "unsupported", "partial", "inventory", "offline", "declaration", "invalid", "terminal"]) {
  test("desktop selection keeps a reachable server when the source state is " + fault, async () => {
    const result = await desktopSelection(fault)
    const complete = fault === "none" || fault === "unsupported"
    assert.deepEqual(result.servers.map((row: { url: string }) => row.url), [address.url])
    assert.equal(result.autoOpenUrl, complete ? address.url : null)
    assert.equal(result.failed, !complete)
  })
}

for (const fault of ["check-503", "invalid-check", "offline-check", "negative-check", "declared-503"]) {
  test("desktop selection distinguishes a negative check from an unknown one: " + fault, async () => {
    const urls = fault === "declared-503" ? [address.url] : [address.url, "http://127.0.0.1:3142/"]
    const result = await desktopSelection(fault, { urls })
    assert.deepEqual(result.servers.map((row: { url: string }) => row.url), [address.url])
    assert.equal(result.autoOpenUrl, fault === "negative-check" ? address.url : null)
    assert.equal(result.failed, fault !== "negative-check")
    if (fault === "declared-503") assert.equal(result.launchServers[0].port, 3142)
  })
}

for (const fault of ["rejected", "refused", "missing"]) {
  test("a failed replay keeps a sibling session selectable only by hand: " + fault, async () => {
    const text = "Local: " + address.url + "\n"
    const sessions = ["ready", "other"].map(sessionId => ({ sessionId, workspaceId: "a", producedBytes: text.length }))
    const bridge = {
      list: async () => ({ ok: true, sessions }),
      replay: async (id: string, offset: number) => {
        if (id === "ready") return replay(offset, text)
        if (fault === "rejected") throw Error("unavailable")
        return fault === "refused" ? { ok: false } : replay(offset, "", true)
      },
    }
    const result = await desktopSelection("none", { bridge, urls: [] })
    assert.deepEqual(result.servers.map((row: { url: string }) => row.url), [address.url])
    assert.equal(result.autoOpenUrl, null)
    assert.equal(result.failed, true)
  })
}

test("replay retries the same cursor and restores automatic selection only after confirmation", async () => {
  const seen = new Map<string, unknown>()
  const offsets: number[] = []
  let text = "Local: " + address.url + "\n"
  let unavailable = false
  const bridge = {
    list: async () => ({ ok: true, sessions: [{ sessionId: "t", workspaceId: "a", producedBytes: text.length }] }),
    replay: async (_id: string, offset: number) => {
      offsets.push(offset)
      if (unavailable) throw Error("unavailable")
      return replay(offset, text)
    },
  }
  const read = () => desktopSelection("none", { bridge, seen, urls: [] })
  assert.equal((await read()).autoOpenUrl, address.url)
  const cursor = text.length
  text += "ok\n"
  unavailable = true
  const partial = await read()
  assert.equal(partial.failed, true)
  assert.equal(partial.autoOpenUrl, null)
  assert.equal(partial.servers[0].url, address.url)
  unavailable = false
  const recovered = await read()
  assert.equal(recovered.failed, false)
  assert.equal(recovered.autoOpenUrl, address.url)
  assert.deepEqual(offsets, [0, cursor, cursor])
})

for (const mode of ["gap", "legacy", "retained", "tail", "sessions"]) {
  test("a skipped section keeps selection manual until the session leaves: " + mode, async () => {
    const seen = new Map<string, unknown>()
    const hidden = "Local: http://127.0.0.1:3142/\n"
    let text = hidden + "x\n".repeat(32768)
    let active = true
    let calls = 0
    const bridge = {
      list: async () => ({
        ok: true, supportsBoundedReplay: mode !== "legacy",
        sessions: !active ? [] : Array.from({ length: mode === "sessions" ? 9 : 1 }, (_, index) => ({
          sessionId: String(index), workspaceId: "a", producedBytes: mode === "sessions" ? 0 : text.length,
          retainedFromOffset: mode === "retained" ? hidden.length : 0,
        })),
      }),
      replay: async (_id: string, offset: number) => {
        calls++
        if (offset > 0) return replay(offset, text)
        const reply = replay(0, text)
        if (mode === "tail") {
          return { ok: true, replay: { ...reply.replay, toOffset: 3, data: text.slice(0, 3) } }
        }
        return { ok: true, replay: { ...reply.replay, status: "gap", missingBytes: hidden.length,
          fromOffset: hidden.length, data: text.slice(hidden.length) } }
      },
    }
    const read = () => desktopSelection("none", { bridge, seen, urls: [address.url] })
    for (let i = 0; i < 3; i++) {
      if (i === 2) text += "ok\n"
      const result = await read()
      assert.equal(result.failed, true)
      assert.equal(result.autoOpenUrl, null)
      assert.equal(result.servers[0].url, address.url)
      if (mode === "legacy" && i < 2) assert.equal(calls, 0)
    }
    active = false
    assert.equal((await read()).autoOpenUrl, address.url)
  })
}

for (const source of ["agent", "declarations", "line", "terminal"]) {
  test("a full local scan differs from a truncated one: " + source, async () => {
    for (const extra of [0, 1]) {
      const urls = Array.from({ length: 8 + extra }, (_, i) => "http://127.0.0.1:" + (3141 + i) + "/")
      const text = source === "line" ? "x".repeat(4096 + extra) : urls.map(url => "Local: " + url + "\n").join("")
      const bridge = {
        list: async () => ({ ok: true, sessions: [{ workspaceId: "a", sessionId: "s", producedBytes: text.length }] }),
        replay: async (_id: string, offset: number) => replay(offset, text),
      }
      const seen = new Map<string, unknown>()
      for (let poll = 0; poll < 2; poll++) {
        const result = await desktopSelection("negative-check", {
          seen,
          bridge: source === "terminal" || source === "line" ? bridge : null,
          declarations: source === "declarations" ? 24 + extra : undefined,
          urls: source === "agent" ? urls : [address.url],
        })
        assert.equal(result.failed, extra > 0)
        assert.equal(result.autoOpenUrl, extra ? null : address.url)
        assert.equal(result.servers[0].url, address.url)
        if (source === "declarations") assert.equal(result.launchServers.length, 24)
      }
    }
  })
}

test("an overlong line cannot supply a fabricated URL to the next poll", async () => {
  for (const ending of ["\n", "\r\n", "\r"]) {
    const seen = new Map<string, unknown>()
    let text = "Local: ".padStart(4096, " ") + "hidden"
    const bridge = {
      list: async () => ({ ok: true, sessions: [{ sessionId: "s", workspaceId: "a", producedBytes: text.length }] }),
      replay: async (_id: string, offset: number) => replay(offset, text),
    }
    const poll = () => desktopSelection("none", { bridge, seen, urls: [] })
    assert.deepEqual((await poll()).servers, [])
    text += address.url + ending
    assert.deepEqual((await poll()).servers, [])
    text += "x".repeat(4097)
    assert.deepEqual((await poll()).servers, [])
    text += "Local: " + address.url
    assert.deepEqual((await poll()).servers, [])
    text += ending
    assert.deepEqual((await poll()).servers, [])
    text += "Local: " + address.url + ending
    const fresh = await poll()
    assert.equal(fresh.servers.length, 1)
    assert.equal(fresh.servers[0].url, address.url)
    assert.equal(fresh.autoOpenUrl, null)
  }
})
