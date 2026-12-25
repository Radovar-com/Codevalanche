import {
  normalizeCodevalancheKeyboardKeymap,
  resolveCodevalancheKeyboardShortcutRows,
  type CodevalancheKeyboardKeymap,
} from "../ui/keyboard-keymap.ts"
import {
  CODEVALANCHE_KEYBOARD_SHORTCUTS,
  type CodevalancheKeyboardShortcutRow,
} from "../ui/keyboard-shortcuts.ts"
import type {
  CodevalancheDesktopMenuKeymapOverrides,
  isCodevalancheDesktopMenuKeymapGetResult,
  isCodevalancheDesktopMenuKeymapSetRequest,
} from "./codevalancheDesktopHostContract.ts"
export type { CodevalancheDesktopMenuKeymapOverrides } from "./codevalancheDesktopHostContract.ts"

/**
 * Carrying rebound menu accelerators to the process that owns the menu.
 *
 * The desktop host persists both the renderer keymap and native accelerators.
 * Its receipt reports the number of accepted rows in each document.
 *
 * WHAT CROSSES. Row ids and normalized chords, never an accelerator string.
 * Main builds the accelerator itself from a fixed vocabulary, so a compromised
 * renderer cannot post an arbitrary string into the native menu.
 */

type MenuPayload<Check extends (value: unknown) => value is unknown> =
  Check extends (value: unknown) => value is infer Payload ? Payload : never
type MenuGetSuccess = Extract<MenuPayload<typeof isCodevalancheDesktopMenuKeymapGetResult>, { ok: true }>
type MenuSet = MenuPayload<typeof isCodevalancheDesktopMenuKeymapSetRequest>

type CodevalancheDesktopMenuKeymapGlobalLike = {
  codevalancheDesktop?: {
    capabilities?: { menuKeymap?: unknown }
    menuKeymap?: {
      get?: () => Promise<unknown>
      set?: (overrides: MenuSet["overrides"], keymap: CodevalancheKeyboardKeymap) => Promise<unknown>
    }
  }
}

export function isCodevalancheDesktopMenuKeymapSupported(
  globalLike: CodevalancheDesktopMenuKeymapGlobalLike = globalThis as CodevalancheDesktopMenuKeymapGlobalLike,
): boolean {
  return globalLike.codevalancheDesktop?.capabilities?.menuKeymap === true
    && typeof globalLike.codevalancheDesktop.menuKeymap?.get === "function"
    && typeof globalLike.codevalancheDesktop.menuKeymap?.set === "function"
}

export async function readCodevalancheDesktopKeymapFromHost(
  globalLike: CodevalancheDesktopMenuKeymapGlobalLike = globalThis as CodevalancheDesktopMenuKeymapGlobalLike,
): Promise<CodevalancheKeyboardKeymap | null> {
  const bridge = globalLike.codevalancheDesktop?.menuKeymap
  if (!isCodevalancheDesktopMenuKeymapSupported(globalLike) || typeof bridge?.get !== "function") return null
  try {
    const response = await bridge.get()
    if (!response || typeof response !== "object") return null
    // Derive only the field names. Older hosts may return individual rows that need repair.
    const fields = response as Partial<Record<keyof MenuGetSuccess, unknown>>
    if (fields.ok !== true) return null
    const keymap = fields.keymap
    if (!keymap || typeof keymap !== "object" || Array.isArray(keymap)) return null
    return normalizeCodevalancheKeyboardKeymap(keymap)
  } catch {
    return null
  }
}

/**
 * The menu half of a keymap: only rows the native template can resolve.
 *
 * Studio rows are deliberately excluded. Sending them would invite main to bind
 * an accelerator for a command it does not own, and a menu accelerator wins
 * over a renderer keydown -- so the row would fire twice, or not at all.
 */
export function buildCodevalancheDesktopMenuKeymapOverrides(
  keymap: CodevalancheKeyboardKeymap,
  rows: readonly CodevalancheKeyboardShortcutRow[] = CODEVALANCHE_KEYBOARD_SHORTCUTS,
): CodevalancheDesktopMenuKeymapOverrides {
  const overrides: Record<string, CodevalancheDesktopMenuKeymapOverrides[string]> = {}
  for (const resolved of resolveCodevalancheKeyboardShortcutRows(rows, keymap)) {
    if (resolved.row.rebind.kind !== "desktop-menu" || !resolved.customised) continue
    const chord = resolved.chords[0]
    if (!chord) {
      overrides[resolved.row.id] = null
      continue
    }
    overrides[resolved.row.id] = { modifiers: [...chord.modifiers], key: chord.key }
  }
  return Object.freeze(overrides)
}

/**
 * The host filters malformed rows before saving. A partial write is a refusal
 * even if persisting the remaining rows succeeded.
 */
export async function publishCodevalancheDesktopMenuKeymap(
  keymap: CodevalancheKeyboardKeymap,
  globalLike: CodevalancheDesktopMenuKeymapGlobalLike = globalThis as CodevalancheDesktopMenuKeymapGlobalLike,
): Promise<boolean> {
  const bridge = globalLike.codevalancheDesktop?.menuKeymap
  if (!isCodevalancheDesktopMenuKeymapSupported(globalLike) || typeof bridge?.set !== "function") {
    return false
  }
  try {
    const overrides = buildCodevalancheDesktopMenuKeymapOverrides(keymap)
    const response = await bridge.set(overrides, keymap)
    if (!response || typeof response !== "object") return false
    const receipt = response as { ok?: unknown; persisted?: unknown; count?: unknown; keymapCount?: unknown }
    return receipt.ok === true && receipt.persisted === true
      && receipt.count === Object.keys(overrides).length && receipt.keymapCount === Object.keys(keymap).length
  } catch {
    return false
  }
}
