import { randomUUID } from "node:crypto"

import { rememberCodevalancheBrowserScreenshotForJournal } from "../agent/codevalancheAgentBrowserScreenshotJournal.ts"
import { wrapCodevalancheUntrustedData } from "../agent/codevalancheUntrustedDataEnvelope.ts"

import type { CodevalancheDesktopComputerUseHostPort } from
  "./codevalancheDesktopComputerUseAuthority.ts"
import {
  canonicalActionKey,
  CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
  parseCodevalancheComputerUseResponse,
  projectDurableCodevalancheComputerUseObservation,
  type CodevalancheComputerUseRequestEnvelope,
  type CodevalancheComputerUseResponseEnvelope,
} from "./codevalancheDesktopComputerUseProtocol.ts"

export type CodevalancheComputerUseToolName =
  | "computer_list_apps"
  | "computer_list_windows"
  | "computer_launch_app"
  | "computer_begin_session"
  | "computer_observe"
  | "computer_click"
  | "computer_type"
  | "computer_press"
  | "computer_scroll"
  | "computer_drag"
  | "computer_invoke"
  | "computer_set_value"
  | "computer_stop"

export type CodevalancheComputerUseDynamicTool = Readonly<{
  type: "function"
  name: CodevalancheComputerUseToolName
  description: string
  deferLoading: boolean
  inputSchema: Readonly<Record<string, unknown>>
}>

export type CodevalancheComputerUseToolSelection = Readonly<{
  implementation: "first_party" | "codevalanche_native" | "unavailable"
  registerCodevalancheTools: boolean
}>

const objectSchema = (
  properties: Record<string, unknown>,
  required: readonly string[] = [],
): Readonly<Record<string, unknown>> => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
})

// Lengths and ranges are checked when a call is built; the schema stays short.
const text = { type: "string" }
const coordinate = { type: "number", minimum: 0 }

const elementIndex = { type: "integer", minimum: 1, maximum: 10_000 }
const keys = { type: "array", maxItems: 16, items: text }
// Follow-up steps sent in the same call: {text}, {keys} or (after form fields) {invoke}.
const then = { type: "array", minItems: 1, maxItems: 15, items: { type: "object", properties: { text, keys, invoke: { type: "integer" } }, additionalProperties: false } }

// Keep fast-path instructions in the first sentence for progressive disclosure.
const COMPUTER_USE_DYNAMIC_TOOLS: readonly CodevalancheComputerUseDynamicTool[] = [
  tool("computer_list_apps", "Only if ambiguous. Password managers, Windows Security, Settings and Codevalanche outside Full access are denied.", objectSchema({})),
  tool("computer_list_windows", "List windows, optionally by app.", objectSchema({ appId: text })),
  tool("computer_launch_app", "Launch by name or running appId. Then begin by name.", objectSchema({ appId: text, name: text })),
  tool("computer_begin_session", "Start by name for sessionId + frame, omit then and finish to inspect or then=[{text},{keys}] & finish=true if known. One call at a time, fresh observation.id. Enter/Space/Delete/Backspace only last after text or one left click. Waits for approval. If ambiguous use appId and windowId.", objectSchema({ name: text, appId: text, windowId: text, then, finish: { type: "boolean" } })),
  tool("computer_observe", "Blank image? Check full controls. Actions return a frame. Use screenshot pixels.", objectSchema({ sessionId: text, includeScreenshot: { type: "boolean" }, includeAccessibility: { type: "boolean" } }, ["sessionId"])),
  tool("computer_click", "Click screenshot pixels, finish=true to stop.", actionSchema({ x: coordinate, y: coordinate, button: { enum: ["left", "right", "middle"] }, count: { type: "integer", minimum: 1, maximum: 3 } }, ["x", "y"])),
  tool("computer_type", "Type at focus; Notepad lines: one per call, then Enter; set_value replaces all.", actionSchema({ text }, ["text"])),
  tool("computer_press", "Press a chord. System shortcuts are refused.", actionSchema({ keys }, ["keys"])),
  tool("computer_scroll", "Scroll at screenshot pixels.", actionSchema({ x: coordinate, y: coordinate, deltaX: { type: "number" }, deltaY: { type: "number" } }, ["x", "y", "deltaX", "deltaY"], false)),
  tool("computer_drag", "Drag in screenshot pixels.", actionSchema({ fromX: coordinate, fromY: coordinate, toX: coordinate, toY: coordinate }, ["fromX", "fromY", "toX", "toY"], false)),
  tool("computer_invoke", "Activate an enabled [index=N] by exact label.", actionSchema({ elementIndex }, ["elementIndex"], false)),
  tool("computer_set_value", "Replace field [index=N], more for other fields, then=[{invoke:N}] to submit if requested.", actionSchema({
    elementIndex,
    value: text,
    more: { type: "array", minItems: 1, maxItems: 15, items: objectSchema({
      elementIndex, value: text,
    }, ["elementIndex", "value"]) },
  }, ["elementIndex", "value"])),
  tool("computer_stop", "Stop and release inputs.", objectSchema({ sessionId: text }, ["sessionId"])),
]

const COMPUTER_USE_TOOL_NAMES = new Set<string>(
  COMPUTER_USE_DYNAMIC_TOOLS.map((toolDefinition) => toolDefinition.name),
)

export function isCodevalancheComputerUseToolName(
  value: unknown,
): value is CodevalancheComputerUseToolName {
  return typeof value === "string" && COMPUTER_USE_TOOL_NAMES.has(value)
}

export function listCodevalancheComputerUseDynamicTools(): readonly CodevalancheComputerUseDynamicTool[] {
  return COMPUTER_USE_DYNAMIC_TOOLS
}

export function listCodevalancheComputerUseMcpTools(): readonly Readonly<{
  name: CodevalancheComputerUseToolName
  description: string
  inputSchema: Readonly<Record<string, unknown>>
}>[] {
  return COMPUTER_USE_DYNAMIC_TOOLS.map(({ name, description, inputSchema }) => ({
    name,
    description,
    inputSchema,
  }))
}

export function negotiateCodevalancheComputerUseTools(input: {
  hostAvailable: boolean
  reportedNativeToolNames?: readonly string[]
}): CodevalancheComputerUseToolSelection {
  const firstPartyReported = (input.reportedNativeToolNames ?? []).some((name) => {
    const normalized = name.trim().toLocaleLowerCase("en-US").replaceAll(/[_\-\s]/gu, "")
    return normalized === "computer" || normalized === "computeruse"
  })
  if (firstPartyReported) {
    return { implementation: "first_party", registerCodevalancheTools: false }
  }
  if (input.hostAvailable) {
    return { implementation: "codevalanche_native", registerCodevalancheTools: true }
  }
  return { implementation: "unavailable", registerCodevalancheTools: false }
}

/**
 * Why the Computer Use tools were or were not put in front of the model.
 * Written to the run trace, so "the agent has no computer tools" can be read
 * off the log instead of guessed.
 */
type CodevalancheComputerUseToolOfferReason =
  | "offered"
  | "host_unavailable"
  | "switched_off"
  | "model_cannot_see_images"
  | "first_party_tool"

export type CodevalancheComputerUseToolOffer = CodevalancheComputerUseToolSelection & Readonly<{
  reason: CodevalancheComputerUseToolOfferReason
}>

/**
 * CU-1: the tools are offered only when Computer Use is switched on in
 * Settings AND the selected model can read the screenshots they return.
 *
 * They used to be offered whenever the host binary existed: 11 tool
 * definitions sat in every Claude Code and Codex turn with the switch off
 * (every call then failed "disabled"), and a text-only model behind the same
 * harness was handed screenshots it could not see.
 */
export function resolveCodevalancheComputerUseToolOffer(input: {
  hostAvailable: boolean
  featureEnabled: boolean
  modelSeesImages: boolean
  reportedNativeToolNames?: readonly string[]
}): CodevalancheComputerUseToolOffer {
  const negotiated = negotiateCodevalancheComputerUseTools({
    hostAvailable: input.hostAvailable,
    reportedNativeToolNames: input.reportedNativeToolNames,
  })
  if (negotiated.implementation === "first_party") return { ...negotiated, reason: "first_party_tool" }
  if (negotiated.implementation === "unavailable") return { ...negotiated, reason: "host_unavailable" }
  const withheld = { implementation: "unavailable" as const, registerCodevalancheTools: false }
  if (!input.featureEnabled) return { ...withheld, reason: "switched_off" }
  if (!input.modelSeesImages) return { ...withheld, reason: "model_cannot_see_images" }
  return { ...negotiated, reason: "offered" }
}

/**
 * Whether Computer Use is switched on, as the port answers it. No port means
 * no Computer Use; a port that cannot say (a test fake, a caller that checks
 * the switch itself) is taken at its word that it is on; a read that fails is
 * off.
 */
export async function readCodevalancheComputerUseSwitch(
  host: CodevalancheDesktopComputerUseHostPort | undefined,
): Promise<boolean> {
  if (!host) return false
  if (!host.readEnabled) return true
  try {
    return await host.readEnabled()
  } catch {
    return false
  }
}

/**
 * The Claude Code names of the Computer Use tools, pre-allowed on the command
 * line so Claude Code does not stop for its own permission prompt before each
 * click and keystroke. The per-app approval is the gate (owner decision 23
 * Sep: no pause per action once an app is approved), exactly as in Claude
 * Code's own computer use.
 */
export function listCodevalancheComputerUseClaudeAllowedToolNames(
  serverName = "codevalanche_permission",
): string[] {
  return COMPUTER_USE_DYNAMIC_TOOLS.map((toolDefinition) => `mcp__${serverName}__${toolDefinition.name}`)
}

/**
 * Whether the model a run is bound to can read an image in a tool result.
 *
 * Fail closed: a driver or model not named here is treated as text-only, so a
 * new text model never gets screenshots it cannot see. The provider
 * capability kernel's `vision` term cannot answer this - it describes the
 * product's own multipart request path, which Claude Code and Codex do not
 * use (it says "denied" for every Claude model) - so the table is by model
 * family, and only ever for what the harness's tool results carry.
 */
export function codevalancheComputerUseModelSeesImages(input: {
  driverId: string | null | undefined
  modelId: string | null | undefined
}): boolean {
  const driver = (input.driverId ?? "").trim().toLowerCase()
  const model = (input.modelId ?? "").trim().toLowerCase()
  const namesVision = /(?:^|[-_./:])(?:vl|vision|llava|pixtral|moondream|minicpm-v|internvl)(?:$|[-_./:\d])/u.test(model)
    || /qwen[\d.]*-?vl/u.test(model)
  switch (driver) {
    // Every Claude model reads images.
    case "anthropic-cli":
    case "anthropic":
      return true
    // The GPT and Codex families read images; the old completion and small
    // reasoning models and the open-weight text models do not.
    case "codex":
    case "openai":
      if (!model) return true
      return !/^(?:gpt-3\.5|text-|davinci|babbage|o1-mini|o3-mini|gpt-oss)|embedding|whisper|tts|audio/u.test(model)
    case "gemini":
      return true
    case "grok":
      return namesVision || (/grok-4/u.test(model) && !/code/u.test(model))
    case "meta":
      return namesVision || /llama-4/u.test(model)
    case "zai":
    case "zai-plan":
      // GLM vision models carry a "v" after the version (glm-4.5v, glm-4.6v).
      return namesVision || /glm-[\d.]+v/u.test(model)
    case "moonshot":
      return namesVision
    // DeepSeek's API models are text-only.
    case "deepseek":
      return false
    // CU-W08 / M-CU::F07: the managed local engine's Anthropic and Responses
    // facades accept text blocks only and refuse an image by name
    // (facade_anthropic.rs "Could not process image", facade_responses.rs
    // "unsupported input_image content part"), so a vision-named model behind
    // it is a visual alias on a text-only transport: no screenshots.
    case "creator-local":
      return false
    // A local model sees images only when its name says it is a vision model;
    // a text GGUF behind the same server does not.
    case "lmstudio":
    case "openai-compatible-local":
      return namesVision
    default:
      return false
  }
}

// Tool-local metadata never crosses the native wire or enters the durable observation.
type ToolAnswer = CodevalancheComputerUseResponseEnvelope & {
  response: { type: string; sessionId?: string; sessionEnded?: boolean }
}

export async function executeCodevalancheComputerUseTool(input: {
  host: CodevalancheDesktopComputerUseHostPort
  runId: string
  turnId: string
  tool: CodevalancheComputerUseToolName
  arguments: Record<string, unknown>
  signal?: AbortSignal
}): Promise<ToolAnswer> {
  const args = input.arguments
  const send = async (tool: CodevalancheComputerUseToolName, params: Record<string, unknown>) => {
    const envelope: CodevalancheComputerUseRequestEnvelope = {
      protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
      requestId: `computer-use-tool-${randomUUID()}`,
      runId: requiredText(input.runId, "runId"),
      turnId: requiredText(input.turnId, "turnId"),
      request: buildNativeRequest(tool, params),
    }
    if (input.signal?.aborted) return {
      protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION, requestId: envelope.requestId,
      response: { type: "error", error: { code: "interrupted", message: "Computer Use was cancelled before dispatch.", retryable: false } },
    } as const
    return parseCodevalancheComputerUseResponse(await input.host.request(envelope, input.signal))
  }
  if (input.tool === "computer_begin_session" && args.name !== undefined) {
    if (args.appId !== undefined || args.windowId !== undefined) throw new Error("computer_use_name_invalid")
    const wanted = appKey(requiredText(args.name, "name"))
    // A wrong batch is refused before the window is touched.
    if (args.finish !== undefined && (args.then === undefined || typeof args.finish !== "boolean")) throw new Error(THEN_INVALID)
    if (args.then !== undefined) followSteps([], args.then)
    const listing = await send("computer_list_apps", {})
    if (listing.response.type !== "apps") return listing
    // Never infer a target from a document title, substring or z-order.
    const apps = listing.response.apps.filter(app => appKey(app.displayName) === wanted)
    const windows = apps.flatMap(app => app.windows)
    if (windows.length !== 1) return { ...listing, response: { type: "apps", apps } }
    const { appId, id: windowId } = windows[0]
    const start = await send(input.tool, { appId, windowId })
    if (start.response.type !== "session_started") return start
    const sessionId = start.response.session.id
    // Until the first frame is returned the caller cannot recover this
    // session on its own. Never replay a possibly applied action.
    const stop = async () => (await send("computer_stop", { sessionId }).catch(() => undefined))?.response.type === "session_stopped"
    try {
      const seen = await send("computer_observe", { sessionId })
      if (seen.response.type === "observation" && args.then === undefined) {
        return { ...seen, response: { ...seen.response, sessionId } }
      }
      const result = seen.response.type === "observation"
        ? await sendSteps({ sessionId, targetId: seen.response.observation.targetId, observationId: seen.response.observation.id, then: args.then })
        : seen
      const end = result.response.type !== "action_completed" || args.finish === true
      const sessionEnded = end ? await stop() : undefined
      return { ...result, response: { ...result.response, ...(end ? { sessionEnded } : {}), ...(!sessionEnded ? { sessionId } : {}) } }
    } catch (error) {
      await stop()
      throw error
    }
  }
  if (input.tool === "computer_begin_session" && (args.then !== undefined || args.finish !== undefined)) {
    throw new Error(THEN_INVALID)
  }
  return finishAction(args, input.tool)

  async function finishAction(actionArgs: Record<string, unknown>, tool: CodevalancheComputerUseToolName) {
    const answer = await send(tool, actionArgs)
    if (answer.response.type === "action_completed" && actionArgs.finish === true) {
      const stopped = await send("computer_stop", { sessionId: actionArgs.sessionId }).catch(() => undefined)
      // Keep evidence of the completed effect even if stopping was interrupted.
      return { ...answer, response: { ...answer.response, sessionEnded: stopped?.response.type === "session_stopped" } }
    }
    return tool === "computer_observe" ? honorObservationChoices(answer, actionArgs) : answer
  }
  async function sendSteps(actionArgs: Record<string, unknown>) {
    const envelope: CodevalancheComputerUseRequestEnvelope = {
      protocolVersion: CODEVALANCHE_COMPUTER_USE_PROTOCOL_VERSION,
      requestId: `computer-use-tool-${randomUUID()}`,
      runId: requiredText(input.runId, "runId"),
      turnId: requiredText(input.turnId, "turnId"),
      request: { ...actionRequest(actionArgs, null), actions: followSteps([], actionArgs.then) },
    }
    if (input.signal?.aborted) throw new Error("computer_use_interrupted")
    return parseCodevalancheComputerUseResponse(await input.host.request(envelope, input.signal))
  }
}

function appKey(name: string): string {
  const key = name.trim().toLowerCase().replace(/\.exe$/u, "")
  switch (key) {
    case "calculatorapp": return "calculator"
    case "mspaint": return "paint"
    case "microsoft edge": case "msedge": return "edge"
    case "file explorer": return "explorer"
    default: return key
  }
}

/**
 * `includeScreenshot: false` / `includeAccessibility: false` are honoured in
 * what the model receives. They used to be accepted and ignored, so the model
 * paid for a screenshot it had said it did not want.
 */
function honorObservationChoices(
  envelope: CodevalancheComputerUseResponseEnvelope,
  args: Record<string, unknown>,
): CodevalancheComputerUseResponseEnvelope {
  const response = envelope.response
  if (response.type !== "observation") return envelope
  const dropScreenshot = args.includeScreenshot === false
  const dropAccessibility = args.includeAccessibility === false
  if (!dropScreenshot && !dropAccessibility) return envelope
  return {
    ...envelope,
    response: {
      ...response,
      observation: {
        ...response.observation,
        screenshot: dropScreenshot ? null : response.observation.screenshot,
        accessibility: dropAccessibility ? null : response.observation.accessibility,
      },
    },
  }
}

/**
 * CU-W09 / M-CU::F08: the model keeps the whole picture; the run owner's
 * journal/SSE copies of the same harness echo become a reference
 * (`codevalancheAgentBrowserScreenshotJournal.ts`).
 */
const CODEVALANCHE_COMPUTER_USE_SCREENSHOT_JOURNAL_TOOL = "computer_use_screenshot"

function rememberScreenshotForJournal(screenshot: {
  mimeType: string
  dataBase64: string
  width?: unknown
  height?: unknown
}): void {
  rememberCodevalancheBrowserScreenshotForJournal({
    tool: CODEVALANCHE_COMPUTER_USE_SCREENSHOT_JOURNAL_TOOL,
    mimeType: screenshot.mimeType,
    dataBase64: screenshot.dataBase64,
    width: screenshot.width,
    height: screenshot.height,
  })
}

export function projectCodevalancheComputerUseCodexResult(
  envelope: CodevalancheComputerUseResponseEnvelope,
) {
  const contentItems: Array<
    | { type: "inputText"; text: string }
    | { type: "inputImage"; imageUrl: string }
  > = [{ type: "inputText", text: responseText(envelope) }]
  const screenshot = readScreenshot(envelope)
  if (screenshot) {
    rememberScreenshotForJournal(screenshot)
    contentItems.push({
      type: "inputImage",
      imageUrl: `data:${screenshot.mimeType};base64,${screenshot.dataBase64}`,
    })
  }
  return {
    contentItems,
    success: envelope.response.type !== "error",
  }
}

export function projectCodevalancheComputerUseMcpResult(
  envelope: CodevalancheComputerUseResponseEnvelope,
) {
  const content: Array<
    | { type: "text"; text: string }
    | { type: "image"; data: string; mimeType: string }
  > = [{ type: "text", text: responseText(envelope) }]
  const screenshot = readScreenshot(envelope)
  if (screenshot) {
    rememberScreenshotForJournal(screenshot)
    content.push({
      type: "image",
      data: screenshot.dataBase64,
      mimeType: screenshot.mimeType,
    })
  }
  return {
    content,
    ...(envelope.response.type === "error" ? { isError: true } : {}),
  }
}

function tool(
  name: CodevalancheComputerUseToolName,
  description: string,
  inputSchema: Readonly<Record<string, unknown>>,
): CodevalancheComputerUseDynamicTool {
  return { type: "function", name, description, deferLoading: false, inputSchema }
}

function actionSchema(
  actionProperties: Record<string, unknown>,
  requiredActionProperties: readonly string[],
  withThen = true,
) {
  return objectSchema({
    sessionId: text,
    targetId: text,
    observationId: text,
    finish: { type: "boolean" },
    ...(withThen ? { then } : {}),
    ...actionProperties,
  }, ["sessionId", "targetId", "observationId", ...requiredActionProperties])
}

function buildNativeRequest(
  toolName: CodevalancheComputerUseToolName,
  args: Record<string, unknown>,
): Readonly<Record<string, unknown> & { type: string }> {
  switch (toolName) {
    case "computer_list_apps":
      return { type: "list_apps" }
    case "computer_list_windows":
      return { type: "list_windows", appId: optionalText(args.appId, "appId") }
    case "computer_launch_app": {
      const name = optionalText(args.name, "name")
      if (name) return { type: "open_app", name }
      return { type: "launch_app", appId: requiredText(args.appId, "appId") }
    }
    case "computer_begin_session":
      return {
        type: "begin_session",
        appId: requiredText(args.appId, "appId"),
        windowId: requiredText(args.windowId, "windowId"),
        // Minted here, never taken from the model (CU-5, CU-16). An approval
        // belongs to the application; this id only names the rule a decision
        // writes, so it must be one Settings can later remove.
        grantId: `computer-use-grant-${randomUUID()}`,
      }
    case "computer_observe":
      return {
        type: "observe",
        sessionId: requiredText(args.sessionId, "sessionId"),
        includeScreenshot: args.includeScreenshot !== false,
        includeAccessibility: args.includeAccessibility !== false,
      }
    case "computer_click":
      return actionRequest(args, {
        type: "click",
        x: requiredNumber(args.x, "x"),
        y: requiredNumber(args.y, "y"),
        button: enumValue(args.button, ["left", "right", "middle"] as const, "left"),
        count: boundedInteger(args.count, 1, 3, 1),
      })
    case "computer_type":
      return actionRequest(args, { type: "type", text: requiredText(args.text, "text", 100_000) })
    case "computer_press":
      return actionRequest(args, { type: "press", keys: requiredTextList(args.keys, "keys") })
    case "computer_scroll":
      return actionRequest(args, {
        type: "scroll",
        x: requiredNumber(args.x, "x"),
        y: requiredNumber(args.y, "y"),
        deltaX: requiredNumber(args.deltaX, "deltaX"),
        deltaY: requiredNumber(args.deltaY, "deltaY"),
      })
    case "computer_drag":
      return actionRequest(args, {
        type: "drag",
        fromX: requiredNumber(args.fromX, "fromX"),
        fromY: requiredNumber(args.fromY, "fromY"),
        toX: requiredNumber(args.toX, "toX"),
        toY: requiredNumber(args.toY, "toY"),
      })
    case "computer_invoke":
      return actionRequest(args, {
        type: "invoke",
        elementIndex: boundedRequiredInteger(args.elementIndex, 1, 10_000, "elementIndex"),
      })
    case "computer_set_value":
      return fieldRequest(args)
    case "computer_stop":
      // Always the agent's own stop. A stop the USER asks for withdraws the
      // task's approval; the agent ending its session (to switch windows, or
      // because it is done) must not, and must not be able to pretend to be
      // the user either.
      return {
        type: "stop_session",
        sessionId: requiredText(args.sessionId, "sessionId"),
        reason: "agent_requested",
      }
  }
}

function fieldRequest(args: Record<string, unknown>) {
  const field = (item: Record<string, unknown>) => ({
    type: "set_value",
    elementIndex: boundedRequiredInteger(item.elementIndex, 1, 10_000, "elementIndex"),
    value: boundedString(item.value, "value", 100_000),
  })
  const first = field(args)
  const request = actionRequest({ ...args, then: undefined }, first)
  if (args.more === undefined) return { ...request, actions: followSteps(request.actions, args.then) }
  if (!Array.isArray(args.more) || !args.more.length || args.more.length > 15) throw new Error("computer_use_more_invalid")
  const actions = [first]
  for (const item of args.more) {
    if (!item || typeof item !== "object" || Object.keys(item).length !== 2) throw new Error("computer_use_more_invalid")
    actions.push(field(item))
  }
  // No embedded commands, submissions or repeated writes in one form operation.
  if (new Set(actions.map(a => a.elementIndex)).size !== actions.length
    || actions.some(a => /[\r\n\t\0]/u.test(a.value))
    || actions.reduce((n, a) => n + Buffer.byteLength(a.value), 0) > 100_000) {
    throw new Error("computer_use_more_invalid")
  }
  return { ...request, actions: followSteps(actions, args.then) }
}

function actionRequest(
  args: Record<string, unknown>,
  action: Readonly<Record<string, unknown> & { type: string }> | null,
) {
  return {
    type: "act",
    sessionId: requiredText(args.sessionId, "sessionId"),
    targetId: requiredText(args.targetId, "targetId"),
    observationId: requiredText(args.observationId, "observationId"),
    actions: action ? followSteps([action], args.then) : [],
  }
}

type NativeAction = Readonly<Record<string, unknown> & { type: string }>
// The model reads this and can fix the batch in its next call.
const THEN_INVALID = "computer_use_then_invalid: omit then and finish to inspect. Supply one of text, keys or invoke per step. Enter, Space, Backspace or Delete only last after text or one left click. Invoke only after set_value fields. For Notepad lines type one line per call, then Enter; set_value replaces the whole document."
const POINTER = new Set(["click", "drag", "scroll", "invoke"])
const MODIFIERS = new Set(["control", "control_l", "ctrl", "shift", "shift_l", "alt", "alt_l", "option", "cmd", "command", "meta", "super"])

// Mirror the protocol's chord_submits, including a literal "+" at the end.
function chordSubmits(keys: string[]): boolean {
  let primary: string | undefined
  let count = 0
  for (const part of keys) {
    const tokens = part.trim().toLowerCase().split("+").map(s => s.trim())
    if (tokens.at(-2) === "" && tokens.at(-1) === "") tokens.splice(-2, 2, "+")
    for (const token of tokens) {
      if (!token || ++count > 32) throw new Error(THEN_INVALID)
      if (MODIFIERS.has(token)) continue
      if (primary) throw new Error(THEN_INVALID)
      primary = canonicalActionKey(token)
    }
  }
  if (!count) throw new Error(THEN_INVALID)
  return primary !== undefined && ["enter", "space", "delete", "backspace"].includes(primary)
}

/**
 * `then`: more steps in the same host batch, so a known sequence costs one
 * model round trip. Every step is still checked by the risk classifier
 * against the frame the model saw, so the batch only takes shapes where that
 * frame still describes what each step touches:
 * - a pointer step (invoke) only after form fields, never after a keystroke;
 * - a key that submits or deletes (Enter, Space, Delete...) is judged by the
 *   focus in that frame, so it comes last, after typed text or form fields
 *   and at most one leading click: the element that click focuses is judged
 *   by the click's own check, and no other key (Tab, a shortcut) moved it.
 * Typed text is not classified (as for a single computer_type), so a line
 * break in it is just text. Anything else is refused before input is sent.
 */
function followSteps(first: NativeAction[], steps: unknown): NativeAction[] {
  if (steps === undefined) return first
  if (!Array.isArray(steps) || !steps.length || first.length + steps.length > 16) throw new Error(THEN_INVALID)
  const actions = [...first]
  for (const step of steps) {
    if (!step || typeof step !== "object" || Object.keys(step).length !== 1) throw new Error(THEN_INVALID)
    const item = step as Record<string, unknown>
    if ("text" in item) actions.push({ type: "type", text: requiredText(item.text, "text", 100_000) })
    else if ("keys" in item) actions.push({ type: "press", keys: requiredTextList(item.keys, "keys") })
    else if ("invoke" in item) {
      if (!actions.length || actions.some(a => a.type !== "set_value")) throw new Error(THEN_INVALID)
      actions.push({ type: "invoke", elementIndex: boundedRequiredInteger(item.invoke, 1, 10_000, "elementIndex") })
    } else throw new Error(THEN_INVALID)
  }
  checkBatchShape(actions)
  return actions
}

export function checkBatchShape(actions: readonly NativeAction[]): void {
  actions.forEach((action, index) => {
    const submits = action.type === "press" && chordSubmits(action.keys as string[])
    const typedOnly = actions.slice(0, index).every((a, i) => a.type === "type" || a.type === "set_value"
      || (i === 0 && a.type === "click" && a.count === 1 && a.button === "left"))
    if (submits && (!typedOnly || index !== actions.length - 1)) throw new Error(THEN_INVALID)
    if (POINTER.has(action.type) && actions.slice(0, index).some(a => a.type === "type" || a.type === "press" || POINTER.has(a.type))) {
      throw new Error(THEN_INVALID)
    }
  })
}

/**
 * S4 (UPF): who wrote a Computer Use answer. Window titles, application names
 * and the accessibility tree (a web page or a message shown in a window
 * included) come from the observed applications, so those answers reach the
 * model inside the untrusted-data envelope. Errors, rules and session ends are
 * Codevalanche's own words and stay plain JSON.
 */
export const CODEVALANCHE_COMPUTER_USE_UNTRUSTED_DATA_SOURCE = "the application windows Computer Use observes (application names, window titles and accessibility text; the screenshot is window content too)"
const COMPUTER_USE_FOREIGN_RESPONSE_TYPES: ReadonlySet<string> = new Set(["apps", "windows", "session_started", "observation", "action_completed"])

// The host writes `name="..." enabled=.. box=.. [index=N]`; only the quoted
// name is untrusted. Its quotes are escaped and nothing after it is quoted,
// so the last `" enabled=` is the host's own (same rule as the Rust tools).
function enabledWithBox(line: string): boolean {
  const at = line.lastIndexOf('" enabled=')
  return at >= 0 && line.startsWith(" enabled=true box=", at + 1)
}

// The approved observation (including all controls for risk checks) stays
// intact. Shorten only the model's automatic image captions on Windows.
// A manual observe always restores the original text, as does text-only mode.
function frameAccessibility(response: Extract<CodevalancheComputerUseResponseEnvelope["response"], { type: "observation" | "action_completed" }> & { sessionId?: string }) {
  const ax = response.observation.accessibility
  if (!ax || !response.observation.screenshot || (response.type === "observation" && !response.sessionId)
    || new TextEncoder().encode(ax.tree).length < 2500) return ax
  const lines = ax.tree.split("\n").map(line => line.trimStart())
  if (!lines[0]?.startsWith("control=5")) return ax
  const fields: string[] = []
  const actions: string[] = []
  const labels: string[] = []
  for (const line of lines) {
    const role = line.slice(8, 13)
    if (["50004", "50007", "50030"].includes(role)) fields.push(line)
    else if (!line.includes('name=""')) {
      if (["50000", "50011", "50013"].includes(role) && enabledWithBox(line)) actions.push(line)
      else if (role === "50000" || role === "50020") labels.push(line)
    }
  }
  if (!fields.length && !actions.length && !labels.length) return ax
  return { ...ax, tree: [...fields, ...actions, ...labels].slice(0, 40).join("\n") }
}

function responseText(envelope: ToolAnswer): string {
  const response = envelope.response
  const text = response.type === "observation" || response.type === "action_completed"
    ? JSON.stringify({
      type: response.type,
      sessionId: response.sessionId,
      sessionEnded: response.sessionEnded,
      observation: {
        ...projectDurableCodevalancheComputerUseObservation(response.observation),
        accessibility: frameAccessibility(response),
      },
    })
    : JSON.stringify(response)
  return COMPUTER_USE_FOREIGN_RESPONSE_TYPES.has(response.type)
    ? wrapCodevalancheUntrustedData({ source: CODEVALANCHE_COMPUTER_USE_UNTRUSTED_DATA_SOURCE, content: text })
    : text
}

function readScreenshot(envelope: CodevalancheComputerUseResponseEnvelope) {
  return envelope.response.type === "observation" || envelope.response.type === "action_completed"
    ? envelope.response.observation.screenshot
    : null
}

function requiredText(value: unknown, label: string, maxLength = 256): string {
  if (typeof value !== "string" || !value.trim() || value.length > maxLength) {
    throw new Error(`computer_use_${label}_invalid`)
  }
  return value
}

function optionalText(value: unknown, label: string): string | null {
  return value === undefined || value === null || value === ""
    ? null
    : requiredText(value, label)
}

function requiredNumber(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new Error(`computer_use_${label}_invalid`)
  }
  return value
}

function boundedRequiredInteger(value: unknown, minimum: number, maximum: number, label: string) {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error(`computer_use_${label}_invalid`)
  }
  return Number(value)
}

function boundedString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== "string" || value.length > maxLength) {
    throw new Error(`computer_use_${label}_invalid`)
  }
  return value
}

function boundedInteger(value: unknown, minimum: number, maximum: number, fallback: number) {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) {
    throw new Error("computer_use_integer_invalid")
  }
  return Number(value)
}

function requiredTextList(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) {
    throw new Error(`computer_use_${label}_invalid`)
  }
  return value.map((entry) => requiredText(entry, label, 64))
}

function enumValue<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
  fallback: T[number],
): T[number] {
  if (value === undefined) return fallback
  if (typeof value !== "string" || !allowed.includes(value as T[number])) {
    throw new Error("computer_use_enum_invalid")
  }
  return value as T[number]
}
