/** What the Add MCP server dialog says about the system keyring (Linux). */
export const SETTINGS_PLUGIN_KEYRING_LOCALE_KEYS = [
  {
    key: "settings.plugins.addDialog.keyringTimeout",
    description: "Add MCP server dialog: the plugins route answered secret_custody_service_timeout, the system keyring (Linux Secret Service) did not answer in time, so nothing was saved (app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx). GNOME Keyring and KWallet are product names: keep them.",
  },
  {
    key: "settings.plugins.addDialog.keyringUnavailable",
    description: "Add MCP server dialog: the plugins route answered secret_custody_service_unavailable, there is no system keyring, so nothing was saved; secrets are never stored outside the keyring (app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx). GNOME Keyring and KWallet are product names: keep them.",
  },
  {
    key: "settings.plugins.addDialog.keyringUnlockPending",
    description: "Add MCP server dialog, while the save runs: the system keyring (Linux Secret Service) is locked and the system opened its own window asking the person for the keyring password (app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx).",
  },
  {
    key: "settings.plugins.addDialog.keyringUnlockTimeout",
    description: "Add MCP server dialog: the plugins route answered secret_custody_unlock_timeout, the person did not unlock the system keyring within 90 seconds, so nothing was saved (app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx).",
  },
  {
    key: "settings.plugins.addDialog.keyringUnlockDismissed",
    description: "Add MCP server dialog: the plugins route answered secret_custody_unlock_dismissed, the person closed the system keyring's unlock window without unlocking it, so nothing was saved (app/studio/settings/_components/CodevalancheDesktopSettingsPluginsSection.tsx).",
  },
] as const
