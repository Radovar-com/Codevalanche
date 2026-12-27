import { answer, keys, ptyWire, typeOf } from "./desktop-host-pty-wire.mjs"
// Wire projections for the byte cursor and the two native event shapes.
import { readRustConstant, stripRustComments } from "./wire-constant-readers.mjs"

const need = (condition, name) => {
  if (!condition) throw new Error("Desktop PTY stream: " + name)
  return condition
}

export function desktopPtyStreamContract(read, bridge) {
  const rust = file => stripRustComments(read("desktop/src-tauri/src/" + file + ".rs"))
    .split("#[cfg(test)]")[0].replace(/\s+/gu, " ")
  const shim = rust("host_bridge")
  const native = rust("commands/pty")
  const authority = rust("commands/authorities/pty")
  const cursor = rust("commands/authorities/pty_replay")
  const controls = rust("commands/authorities/pty/session_controls")
  const frames = rust("commands/authorities/pty/host_session")
  need(shim.includes('pty_replay => ("pty.replay", HostGroup::Pty)') && authority.includes('"pty.replay" => self.replay(request)') &&
    bridge.includes("call('pty_replay', maxBytes === undefined ? { sessionId, fromOffset } : { sessionId, fromOffset, maxBytes })"), "route")
  const channel = need(/\("pty.subscribe", "([^"]+)"\)/u.exec(shim), "channel")[1]
  need(bridge.includes("subscribe: (callback) => subscribe('" + channel + "', callback)"), "subscribe")
  const { requests, routes } = ptyWire(read)
  const request = requests["pty.replay"]
  need(native.includes('"pty.replay", INVALID_INPUT, {"sessionId": Session, "fromOffset": Offset}, {"maxBytes": Bytes};') &&
    native.includes("integer_in(object, key, 0, i64::MAX, INVALID_INPUT)") &&
    native.includes("integer_in(object, key, 1, REPLAY_MAX_BYTES, INVALID_INPUT)"), "arguments")
  const limit = readRustConstant(native, "REPLAY_MAX_BYTES").value
  need(Number.isSafeInteger(limit) && limit > 0, "limit value")
  need(controls.split("Writer::<wire::Replay>::send(wire::Replayed { ok: Yes, replay: resolved })").length === 3 &&
    controls.includes("Writer::<wire::Replay>::send(wire::Replayed { ok: Yes, replay: ReplayLog::unknown_session(from_offset), })") &&
    controls.includes("runtime.replay.resolve_bounded(from_offset, max_bytes)") && controls.includes("runtime.replay.resolve(from_offset)"), "response")

  const variants = need(/pub enum ReplayStatus \{ ([^}]+)\}/u.exec(cursor), "status enum")[1].split(", ").filter(Boolean)
  const statuses = Object.fromEntries([...cursor.matchAll(/Self::(\w+) => "(\w+)"/gu)].map(([, name, literal]) => [name, literal]))
  need(variants.join(",") === "Exact,Gap,AheadOfProduction,UnalignedCursor,UnknownSession" &&
    variants.every(name => Object.hasOwn(statuses, name)) && new Set(Object.values(statuses)).size === variants.length, "statuses")
  const response = routes["pty.replay"][0], replay = response.properties.replay
  const fields = need(/pub struct ReplayResult \{ ([^}]+)\}/u.exec(cursor), "response fields")[1].split(", ").filter(Boolean)
  const members = fields.map((field, i) => field.slice(4) + " => " + JSON.stringify(replay.required[i]))
  need(fields.length === keys(replay).length && cursor.includes("record!(@impl ReplayResult { " + members.join(", ") + ", });") &&
    cursor.includes("s.serialize_str(self.wire())"), "response serializer")
  const [data, exit] = routes["pty.subscribe"]
  const drops = "wire::Drops { dropped_bytes: runtime.dropped_bytes, dropped_chunks: runtime.dropped_chunks, }"
  need(frames.includes("(runtime.dropped_bytes > 0).then_some(" + drops + ")") &&
    frames.includes("Some(Writer::<wire::Subscribe>::send(wire::Data { tag: wire::DataTag, session_id, data: &redacted.text, from_offset: placed.start_offset, to_offset: placed.end_offset, drops, }))"), "data frame")
  need(frames.includes("exit_code: Option<i64>") &&
    frames.includes("let exit_frame = Writer::<wire::Subscribe>::send(wire::Exit { tag: wire::ExitTag, session_id, exit_code, signal: (), ended_at: &ended_at, closed_by_user, total_drops: " +
      drops + ", redacted_spans: runtime.redacted_spans, native_operation_results: [], redaction_failed_bytes: runtime.redaction_failed_bytes, })"), "exit frame")
  need(typeOf(data.properties.drops.anyOf[0]) === typeOf(exit.properties.totalDrops), "drop accounting")
  const streamKeys = { data: keys(data), exit: keys(exit), drops: keys(exit.properties.totalDrops), response: keys(response) }
  return {
    signatures: new Map([["pty_replay", { request: typeOf(request), result: answer(response, { replay: "DesktopPtyReplayResult" }) }]]),
    lines: [
      "const ptyReplayMaxBytes = " + limit,
      "const ptyReplayKeys = " + JSON.stringify(keys(replay)) + " as const",
      "const ptyStreamKeys = " + JSON.stringify(streamKeys) + " as const",
      "const ptyReplayStatuses = " + JSON.stringify(statuses) + " as const",
      "type DesktopPtyReplayStatus = typeof ptyReplayStatuses[keyof typeof ptyReplayStatuses]",
      "type DesktopPtyReplayResult = Readonly<" + typeOf(replay, { status: "DesktopPtyReplayStatus" }) + ">",
      "type PtyDrops = " + typeOf(exit.properties.totalDrops),
      "export type DesktopPtyEvent = " + typeOf(data, { drops: "PtyDrops | null" }) + " | " + typeOf(exit, { totalDrops: "PtyDrops" }),
      ...adapter,
    ],
  }
}

const adapter = String.raw`
type PtyReplayArgs = DesktopHostArgs<"pty_replay">["request"]
export type DesktopPtyStream = {
  replay(sessionId: PtyReplayArgs["sessionId"], fromOffset: PtyReplayArgs["fromOffset"],
    maxBytes?: PtyReplayArgs["maxBytes"]): Promise<DesktopHostResult<"pty_replay">>
  subscribe(callback: (event: DesktopSubscriptionFrames["pty.subscribe"]["frame"]) => void): () => void
}
export type NativePtyStream = {
  replay(...args: Parameters<DesktopPtyStream["replay"]>): Promise<unknown>
  subscribe(callback: (event: unknown) => void): () => void
}

function ptyCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
}

function ptyInstant(value: unknown): value is string {
  return typeof value === "string" && value.length === 24 && Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
}

function readPtyDrops(value: unknown): PtyDrops | null {
  const row = readExactSerializableRecordOrNull(value, ptyStreamKeys.drops)
  if (!row || !ptyCount(row.droppedBytes) || !ptyCount(row.droppedChunks)) return null
  return { droppedBytes: row.droppedBytes, droppedChunks: row.droppedChunks }
}

function readPtyEvent(raw: unknown): DesktopPtyEvent | null {
  const frame = readExactSerializableRecordOrNull(raw, ptyStreamKeys.data)
  if (frame?.type === "data") {
    const { sessionId, data, fromOffset, toOffset } = frame
    const drops = readPtyDrops(frame.drops)
    if (!validPtySession(sessionId) || typeof data !== "string" || !data || /[\ud800-\udfff]/u.test(data) || !ptyCount(fromOffset) || !ptyCount(toOffset) ||
      toOffset - fromOffset !== new TextEncoder().encode(data).length || (frame.drops !== null && !drops)) return null
    return { type: "data", sessionId, data, fromOffset, toOffset, drops }
  }
  const exit = readExactSerializableRecordOrNull(raw, ptyStreamKeys.exit)
  if (exit?.type !== "exit") return null
  const { sessionId, exitCode, endedAt, closedByUser, redactedSpans, redactionFailedBytes } = exit
  const totalDrops = readPtyDrops(exit.totalDrops)
  if (!validPtySession(sessionId) || (exitCode !== null && (typeof exitCode !== "number" || !Number.isSafeInteger(exitCode))) ||
    !ptyInstant(endedAt) || typeof closedByUser !== "boolean" || !totalDrops || !ptyCount(redactedSpans) ||
    !ptyCount(redactionFailedBytes) || exit.signal !== null || !readExactSerializableArray(exit.nativeOperationResults, 0)) return null
  return { type: "exit", sessionId, exitCode, signal: null, endedAt, closedByUser, totalDrops, redactedSpans,
    nativeOperationResults: [], redactionFailedBytes }
}

function readPtyReplay(value: unknown, requestedFromOffset: number, maxBytes?: number): DesktopPtyReplayResult | null {
  const row = readExactSerializableRecordOrNull(value, ptyReplayKeys)
  if (!row || row.requestedFromOffset !== requestedFromOffset) return null
  const { status, fromOffset, toOffset, data, missingBytes, producedBytes, retainedFromOffset } = row
  if (typeof data !== "string" || /[\ud800-\udfff]/u.test(data) || !ptyCount(missingBytes) || !ptyCount(producedBytes) ||
    !ptyCount(retainedFromOffset) || retainedFromOffset > producedBytes) return null
  const tags = ptyReplayStatuses
  if (status === tags.Exact || status === tags.Gap) {
    if (!ptyCount(fromOffset) || fromOffset < Math.max(requestedFromOffset, retainedFromOffset) ||
      toOffset !== producedBytes || fromOffset > toOffset || (status === tags.Exact) !== (missingBytes === 0)) return null
    const bytes = new TextEncoder().encode(data).length
    // An ended transcript may also have lost its tail. Bounded replay is live
    // only and can omit a prefix, never a suffix.
    if (missingBytes !== producedBytes - requestedFromOffset - bytes || missingBytes < fromOffset - requestedFromOffset ||
      (maxBytes !== undefined && (bytes > maxBytes || fromOffset !== producedBytes - bytes))) return null
    return { status, requestedFromOffset, fromOffset, toOffset, data, missingBytes, producedBytes, retainedFromOffset }
  }
  if (fromOffset !== null || toOffset !== null || data !== "" || missingBytes !== 0) return null
  if ((status === tags.UnknownSession && producedBytes === 0) ||
    (status === tags.AheadOfProduction && requestedFromOffset > producedBytes) ||
    (status === tags.UnalignedCursor && requestedFromOffset > retainedFromOffset && requestedFromOffset < producedBytes)) {
    return { status, requestedFromOffset, fromOffset, toOffset, data, missingBytes, producedBytes, retainedFromOffset }
  }
  return null
}

export function createDesktopPtyStream(api: NativePtyStream): DesktopPtyStream {
  return {
    async replay(sessionId, fromOffset, maxBytes): Promise<DesktopHostResult<"pty_replay">> {
      if (!validPtySession(sessionId)) return ptyFailure(ptyControlCodes.session)
      if (!ptyCount(fromOffset) || (maxBytes !== undefined && (!ptyCount(maxBytes) || !maxBytes || maxBytes > ptyReplayMaxBytes))) {
        return ptyFailure(ptyControlCodes.input)
      }
      const raw = await api.replay(sessionId, fromOffset, maxBytes)
      const row = readExactSerializableRecordOrNull(raw, ptyStreamKeys.response)
      const replay = row?.ok === true && readPtyReplay(row.replay, fromOffset, maxBytes)
      return replay ? { ok: true, replay } : ptyRefusalOrInvalid(raw)
    },
    subscribe(callback) {
      let active = true
      const stop = api.subscribe(raw => {
        if (!active) return
        const event = readPtyEvent(raw)
        if (event) callback(event)
      })
      return () => { if (active) { active = false; stop() } }
    },
  }
}`.split("\n")
