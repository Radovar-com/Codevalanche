import { CODEVALANCHE_UI_LOCALE_TAGS } from "../../lib/localization/codevalancheLocaleCatalog.ts"
import { loadCodevalancheLocaleBundle } from "../../lib/localization/codevalancheLocaleBundleRegistry.ts"

await Promise.all(CODEVALANCHE_UI_LOCALE_TAGS.map((tag) => loadCodevalancheLocaleBundle(tag)))
