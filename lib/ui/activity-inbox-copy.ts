

import {
  CODEVALANCHE_ACTIVITY_INBOX_MODULES,
  type CodevalancheActivityInboxModuleGroup,
  type CodevalancheActivityInboxModuleId,
} from "./activity-inbox-preferences.ts"
import { asCodevalancheSettingsTranslationKey as settingsKey } from "../localization/codevalancheSettingsTranslationKey.ts"
import { translateCodevalancheSettings as settingsT } from "../localization/codevalancheSettingsLocalization.ts"

export type CodevalancheActivityInboxModuleCopy = {
  readonly label: string
  readonly description: string
}

/**
 * #194 (13 Oct 2026): a module's name and description, in the reader's language.
 * They were English sentences here, so the Activity overlay printed "Repository"
 * and "Pull request" in every language while Settings, which reads the same
 * `settings.activityInbox.modules.<id>.*` keys, was already translated. One set
 * of keys now names a module everywhere it appears.
 */
export function getCodevalancheActivityInboxModuleCopy(
  moduleId: CodevalancheActivityInboxModuleId,
): CodevalancheActivityInboxModuleCopy {
  return {
    label: settingsT(settingsKey(`settings.activityInbox.modules.${moduleId}.label`)),
    description: settingsT(settingsKey(`settings.activityInbox.modules.${moduleId}.description`)),
  }
}

export function listCodevalancheActivityInboxModuleRows(
  group: CodevalancheActivityInboxModuleGroup,
): readonly {
  readonly id: CodevalancheActivityInboxModuleId
  readonly label: string
  readonly description: string
}[] {
  return CODEVALANCHE_ACTIVITY_INBOX_MODULES
    .filter((module) => module.group === group)
    .map((module) => ({ id: module.id, ...getCodevalancheActivityInboxModuleCopy(module.id) }))
}
