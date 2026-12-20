export const IMPORT_DISCOVERY_LOCALE_KEYS = [
  { key: "settings.archive.showExcerpt", description: "Read a short message excerpt for an archived namesake." },
  { key: "settings.archive.excerptUnavailable", description: "No verified excerpt is available for this archived chat." },
  {
    key: "settings.import.noDirectImport",
    description: "Explain why detected apps sharing provider history do not offer direct import.",
  },
  {
    key: "settings.import.availableOriginals",
    description: "Only original providers with importable history. {sources} contains product names.",
    placeholders: ["sources"],
  },
] as const
