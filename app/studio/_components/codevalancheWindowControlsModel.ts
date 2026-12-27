import { invokeCaptionAction } from "../../../lib/generated/contracts/desktop-host/index.ts"

/**
 * The variant-B titlebar decision, as a pure function of the injected bridge
 * surface — kept out of the .tsx so the node test suite can import it without
 * a JSX loader, following the appearance-settings model pattern.
 */

export type CodevalancheWindowControlsButton = {
  id: "minimize" | "toggleMaximize" | "close"
  labelKey:
    | "studio.core.windowMinimize"
    | "studio.core.windowToggleMaximize"
    | "studio.core.windowClose"
  invoke: () => ReturnType<typeof invokeCaptionAction>
}

export type CodevalancheWindowControlsModel = {
  stripHeight: number
  dragRegionAttribute: string
  buttons: CodevalancheWindowControlsButton[]
}

type CodevalancheWindowControlsBridge = {
  rendererDrawsControls: boolean
  stripHeight: number
  dragRegionAttribute: string
  minimize: () => Promise<unknown>
  toggleMaximize: () => Promise<unknown>
  close: () => Promise<unknown>
}

/** Read the pre-page bridge without requiring a browser global on the server. */
export function readCodevalancheWindowControlsModel(globalLike: unknown): CodevalancheWindowControlsModel | null {
  if (typeof globalLike !== "object" || globalLike === null) return null
  const desktop = (globalLike as { codevalancheDesktop?: unknown }).codevalancheDesktop
  if (typeof desktop !== "object" || desktop === null) return null
  return resolveCodevalancheWindowControlsModel((desktop as { windowControls?: unknown }).windowControls)
}

/**
 * Strict about shape on purpose: a half-formed `windowControls` (wrong types,
 * missing operations, a non-positive strip height) yields `null` — no strip at
 * all — rather than a titlebar whose buttons throw. Rendering nothing degrades
 * to "the window cannot be dragged", which the user can survive; a broken
 * close button cannot be survived from inside a frameless window.
 */
export function resolveCodevalancheWindowControlsModel(
  candidate: unknown,
): CodevalancheWindowControlsModel | null {
  if (typeof candidate !== "object" || candidate === null) return null
  const bridge = candidate as Partial<CodevalancheWindowControlsBridge>
  if (typeof bridge.rendererDrawsControls !== "boolean") return null
  if (typeof bridge.stripHeight !== "number" || !(bridge.stripHeight > 0)) return null
  if (typeof bridge.dragRegionAttribute !== "string" || bridge.dragRegionAttribute.length === 0) {
    return null
  }
  if (
    typeof bridge.minimize !== "function"
    || typeof bridge.toggleMaximize !== "function"
    || typeof bridge.close !== "function"
  ) {
    return null
  }
  const handlers = { minimize: bridge.minimize, toggleMaximize: bridge.toggleMaximize, close: bridge.close }
  return {
    stripHeight: bridge.stripHeight,
    dragRegionAttribute: bridge.dragRegionAttribute,
    buttons: bridge.rendererDrawsControls
      ? [
        { id: "minimize", labelKey: "studio.core.windowMinimize", invoke: () => invokeCaptionAction("minimize", handlers) },
        {
          id: "toggleMaximize",
          labelKey: "studio.core.windowToggleMaximize",
          invoke: () => invokeCaptionAction("toggleMaximize", handlers),
        },
        { id: "close", labelKey: "studio.core.windowClose", invoke: () => invokeCaptionAction("close", handlers) },
      ]
      : [],
  }
}
