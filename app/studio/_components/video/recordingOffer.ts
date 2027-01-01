import { readCodevalancheDesktopModeFromGlobal } from "../../../../lib/desktop/codevalancheDesktopModeClient.ts"

// What this window can really record. The Studio's WebView answers only the
// microphone request; a camera request there waits for a prompt nobody sees,
// so the camera is offered in a browser only. Window capture is proven on
// Windows; the Linux WebView has no picker to show.
export function recordingOffer(mode: { enabled: boolean, platform?: string | null } = readCodevalancheDesktopModeFromGlobal()) {
  return { screen: !mode.enabled || mode.platform === "windows", camera: !mode.enabled }
}

/** The Browser pane records only in the desktop app, where its window can be captured. */
export function browserPaneRecords() {
  return readCodevalancheDesktopModeFromGlobal().enabled && recordingOffer().screen
}
