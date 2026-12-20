/** Default modal chrome shared by Dialog and AlertDialog. Consumers may still
 * override geometry, transparent backgrounds and shadows through className. */
export const PLATFORM_DIALOG_OVERLAY_CLASS =
  "data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 fixed inset-0 z-50 bg-black/50"

export const PLATFORM_DIALOG_CONTENT_CLASS =
  "[-webkit-app-region:no-drag] bg-[var(--ui-bg-surface)] text-[var(--ui-text-primary)] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 fixed top-[50%] left-[50%] z-50 grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-[var(--cv-radius-surface)] border border-[var(--ui-border-subtle)] p-6 shadow-[0_2px_4px_var(--shadow-color),0_12px_24px_var(--shadow-color)] duration-200 sm:max-w-lg"

/** An anchored nonmodal surface supplies its own viewport geometry. */
export const PLATFORM_DIALOG_ANCHORED_CONTENT_CLASS =
  "fixed z-[var(--z-popover)] bg-[var(--ui-bg-surface)] text-[var(--ui-text-primary)] rounded-[var(--cv-radius-panel)] border border-[var(--ui-border-subtle)] shadow-[0_2px_4px_var(--shadow-color),0_12px_24px_var(--shadow-color)]"

/**
 * A window-sized dialog (Settings, project settings). Maintainer, 16 Nov 2026: in a
 * smaller window the Settings dialog kept 16 px from the top and ran under the
 * window buttons, its own close button beside theirs. It keeps 48 px clear above
 * and below (the 42 px tab bar where the window buttons live, plus a 6 px gap),
 * 24 px at each side, and is no larger than a comfortable reading size.
 */
export const PLATFORM_DIALOG_WINDOW_SIZE_CLASS =
  "h-[min(860px,calc(100dvh-96px))] w-[min(1240px,calc(100vw-48px))] min-h-0 max-w-none sm:max-w-none"
