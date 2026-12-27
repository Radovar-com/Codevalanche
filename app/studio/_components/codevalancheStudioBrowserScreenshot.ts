import { SCREENSHOT_TYPE } from "../../../lib/generated/contracts/browser-screenshot.ts"
import { translateCodevalancheStudio as studioT } from "../../../lib/localization/codevalancheStudioLocalization.ts"
import { CODEVALANCHE_STUDIO_ERROR_CODE, CodevalancheStudioError } from "./codevalancheStudioErrors.ts"

const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10] as const

export async function requireCodevalancheStudioBrowserScreenshotBlob(blob: Blob): Promise<Blob> {
  if (blob.size === 0) {
    throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.browserScreenshotEmpty, studioT("studio.browser.screenshotEmpty"))
  }
  if (blob.type.toLowerCase() !== SCREENSHOT_TYPE) {
    throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.browserScreenshotWrongType, studioT("studio.browser.screenshotWrongType", { type: blob.type }))
  }
  const signature = new Uint8Array(await blob.slice(0, PNG_SIGNATURE.length).arrayBuffer())
  if (signature.length !== PNG_SIGNATURE.length || PNG_SIGNATURE.some((byte, index) => signature[index] !== byte)) {
    throw new CodevalancheStudioError(CODEVALANCHE_STUDIO_ERROR_CODE.browserScreenshotInvalidPng, studioT("studio.browser.screenshotInvalidPng"))
  }
  return blob
}
