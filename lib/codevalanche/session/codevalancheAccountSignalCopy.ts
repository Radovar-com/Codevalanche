import { translateCodevalancheSettings } from '../../localization/codevalancheSettingsLocalization.ts'
const keys = {
  receivedWithoutReference: "settings.feedback.account.receivedWithoutReference",
  identifiedSendPrivacy: "settings.feedback.account.identifiedSendPrivacy",
} as const
export type AccountSignalCopyKey = keyof typeof keys
export function accountSignalText(key: AccountSignalCopyKey): string { return translateCodevalancheSettings(keys[key]) }
