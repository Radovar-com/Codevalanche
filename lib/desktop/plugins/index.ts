/** Browser entry for plugins; server operations use the server port. */
export * as pluginCatalog from "./codevalancheDesktopPluginCatalog.ts"
export { CODEVALANCHE_DESKTOP_PLUGIN_HARNESS_LABELS  } from "./codevalancheDesktopPluginCatalog.ts"
export type { CodevalancheDesktopPluginAvailability } from "./codevalancheDesktopPluginCatalog.ts"
export { isPluginRegistryAction, readConnectorTools, readPluginPageAfterAction, readPluginReceipt, readPluginReferences, readPluginRegistry } from "./readPluginSnapshot.ts"
