/** Provenance vocabulary shared by descriptors and their transport-only references. */
export const CODEVALANCHE_PROVIDER_MODEL_DESCRIPTOR_SOURCES = [
  "static-snapshot", "live-discovery", "custom", "unavailable",
] as const
export type CodevalancheProviderModelDescriptorSource = (typeof CODEVALANCHE_PROVIDER_MODEL_DESCRIPTOR_SOURCES)[number]
