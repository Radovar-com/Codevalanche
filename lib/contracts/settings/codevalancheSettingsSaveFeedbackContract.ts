import type { CodevalancheSettingsMessage } from "@/lib/localization/codevalancheSettingsLocalization"

export type CodevalancheSettingsPreferenceReceipt<Section extends string> = {
  readonly kind: "saved" | "error"
  readonly section: Section
  readonly profileKey: string | null
  readonly message: CodevalancheSettingsMessage
}
