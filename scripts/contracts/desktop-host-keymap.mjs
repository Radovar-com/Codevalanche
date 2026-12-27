// The menu store filters both documents before writing. Its counts must
// match the submitted rows, even when the file itself persisted successfully.
import { shellReply } from "./desktop-host-shell-replies.mjs"
import { readSerdeStructFields } from "./serde-struct-fields.mjs"
import { stripRustComments } from "./wire-constant-readers.mjs"

const context = "Desktop keymap"
const need = (condition, name) => {
  if (!condition) throw new Error(context + ": " + name)
  return condition
}

function menuGuard(name, fields) {
  function guard(type, value) {
    if (type === "string" || type === "boolean") return "typeof " + value + " === " + JSON.stringify(type)
    if (type === "Array<string>") return "readExactSerializableArray(" + value + ", Number.MAX_SAFE_INTEGER)?.every(item => typeof item === \"string\") === true"
    if (type.endsWith(" | null")) return "(" + value + " === null || " + guard(type.slice(0, -7), value) + ")"
    if (type === "MenuKeymapChord" || type === "MenuKeymapCondition") return "is" + type + "(" + value + ")"
    throw new Error("Unmapped keyboard value " + type)
  }
  return [
    "function is" + name + "(value: unknown): value is " + name + " {",
    "  const row = readExactSerializableRecordOrNull(value, " + JSON.stringify(fields.map(f => f.key)) + ")",
    "  return row !== null",
    ...fields.map(({ key, type }) => "    && " + guard(type, "row." + key)),
    "}",
  ].join("\n")
}

export function desktopKeymapContract(read, bridge, commands, structFields) {
  const store = stripRustComments(read("desktop/src-tauri/src/contract.rs"))
  const handler = stripRustComments(read("desktop/src-tauri/src/commands/mod.rs"))
  const args = commands.get("menu_keymap_set")
  need(args?.result === "unknown" && args.params.length === 2 &&
    args.params[0].join(":") === "overrides:Record<string, MenuKeymapChord | null>" &&
    args.params[1].join(":") === "keymap:Record<string, MenuKeymapBinding>", "arguments")
  need(bridge.includes("set: (overrides, keymap) => invokeRaw('menu_keymap_set', { overrides, keymap })"), "bridge")
  need(handler.includes("serde_json::to_value(state.keymap_store.set(overrides, keymap))") &&
    handler.includes("ok: false, persisted: false, count: 0, keymap_count: 0, accelerators: BTreeMap::new()"), "store")
  const unauthorized = need(/#\[error\("(\w+)"\)\]\s*UnauthorizedSender,/u.exec(store), "authorization")[1]
  need(handler.includes('window.url().map_err(|_| "' + unauthorized + '".to_owned())?') &&
    handler.includes('return shell_reply::KeymapSet::send(shell_reply::Refused::new(error));'), "authorization envelope")
  const skipped = "    #[serde(skip)]\n    pub accelerators: BTreeMap<String, Option<String>>,\n"
  need(store.includes(skipped) && /MenuKeymapSetResult \{\s*ok: persisted,\s*persisted,\s*count: state\.accelerators\.len\(\),\s*keymap_count: state\.keymap\.len\(\),/u.test(store),
    "counts or skipped state")
  const fields = readSerdeStructFields(store.replace(skipped, ""), "MenuKeymapSetResult", {
    context, renderType: type => need({ bool: "boolean", usize: "number" }[type], type),
  })
  const members = fields.map(([key, type]) => key + ": " + type).join("; ")
  need(members === "ok: boolean; persisted: boolean; count: number; keymapCount: number", "receipt")
  return {
    signatures: new Map([["menu_keymap_set", { raw: true, result: "MenuKeymapSetResult | MenuKeymapRefusal" }]]),
    lines: [
      "type MenuKeymapSetResult = { " + members + " }",
      "const menuKeymapFields = " + JSON.stringify(fields.map(([key]) => key)) + " as const",
      "const menuKeymapUnauthorized = " + JSON.stringify(unauthorized),
      "type MenuKeymapRefusal = " + shellReply(read, "KeymapSet", "typeof menuKeymapUnauthorized"),
      ...["MenuKeymapChord", "MenuKeymapCondition", "MenuKeymapBinding"].map(name => menuGuard(name, structFields(store, name))),
      ...adapter,
    ],
  }
}

const adapter = `
export type DesktopMenuOutcome<T> =
  | { kind: "success"; keymap: T }
  | { kind: "refused"; error: NonNullable<MenuGetResult["error"]> }
  | { kind: "invalid" | "unavailable" | "transport" }

function menuEnvelope(raw: unknown): DesktopMenuOutcome<object> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { kind: "invalid" }
  const own = (key: keyof DesktopHostResult<"menu_keymap_get">) => Object.getOwnPropertyDescriptor(raw, key)
  const ok: unknown = own("ok")?.value
  const rows: unknown = own("keymap")?.value
  const descriptor = own("error")
  if (descriptor && !("value" in descriptor)) return { kind: "invalid" }
  const error: unknown = descriptor?.value
  if (!rows || typeof rows !== "object" || Array.isArray(rows)) return { kind: "invalid" }
  if (ok === false && typeof error === "string" && error.length && !Object.keys(rows).length) {
    return { kind: "refused", error }
  }
  if (ok !== true || error != null) return { kind: "invalid" }
  return { kind: "success", keymap: rows }
}

export function readDesktopMenuRows(raw: unknown): object | null {
  const result = menuEnvelope(raw)
  return result.kind === "success" ? result.keymap : null
}

export type DesktopMenuRead = (...args: DesktopHostArgs<"menu_keymap_get"> extends undefined
  ? [] : [DesktopHostArgs<"menu_keymap_get">]) => Promise<unknown>

export async function readMenuKeymap<T>(
  bridge: { get?: DesktopMenuRead } | undefined, normalize: (rows: MenuGetResult["keymap"]) => T,
): Promise<DesktopMenuOutcome<T>> {
  if (typeof bridge?.get !== "function") return { kind: "unavailable" }
  let raw: unknown
  try { raw = await bridge.get() } catch { return { kind: "transport" } }
  try {
    const result = menuEnvelope(raw)
    if (result.kind !== "success") return result
    const bindings: MenuGetResult["keymap"] = Object.create(null)
    for (const id of Object.keys(result.keymap)) {
      const row: unknown = Object.getOwnPropertyDescriptor(result.keymap, id)?.value
      // An older host can omit a null condition. Preserve valid sibling rows.
      if (!row || typeof row !== "object" || Array.isArray(row)) continue
      const chord = Object.getOwnPropertyDescriptor(row, "chord")
      const condition = Object.getOwnPropertyDescriptor(row, "condition")
      const binding = { chord: chord?.value, condition: condition ? condition.value : null }
      if (isMenuKeymapBinding(binding)) bindings[id] = binding
    }
    const reply = { ok: true, keymap: bindings } satisfies DesktopHostResult<"menu_keymap_get">
    return { kind: "success", keymap: normalize(reply.keymap) }
  } catch {
    return { kind: "invalid" }
  }
}

type KeymapInput<T> = T extends object ? { readonly [K in keyof T]: KeymapInput<T[K]> } : T

function readMenuReceipt(raw: unknown): DesktopHostResult<"menu_keymap_set"> | null {
  const refusal = readExactSerializableRecordOrNull(raw, ["ok", "error"])
  if (refusal?.ok === false && refusal.error === menuKeymapUnauthorized) return { ok: false, error: menuKeymapUnauthorized }
  const row = readExactSerializableRecordOrNull(raw, menuKeymapFields)
  if (typeof row?.ok !== "boolean" || typeof row.persisted !== "boolean" || row.ok !== row.persisted ||
    typeof row.count !== "number" || !Number.isSafeInteger(row.count) || row.count < 0 ||
    typeof row.keymapCount !== "number" || !Number.isSafeInteger(row.keymapCount) || row.keymapCount < 0) return null
  return { ok: row.ok, persisted: row.persisted, count: row.count, keymapCount: row.keymapCount }
}

export async function publishMenuKeymap<T extends KeymapInput<DesktopHostArgs<"menu_keymap_set">>>(
  request: T, send: (payload: T) => Promise<unknown>,
): Promise<boolean> {
  const expectedOverrides = Object.keys(request.overrides).length
  const expectedBindings = Object.keys(request.keymap).length
  const receipt = readMenuReceipt(await send(request))
  return receipt?.ok === true && receipt.count === expectedOverrides && receipt.keymapCount === expectedBindings
}`.split("\n")
