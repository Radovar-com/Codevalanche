/**
 * THE PROJECT READ, STILL ON ITS WAY (26 Nov 2026).
 *
 * The owner, starting 1.1.75.1: "retrying ... Loading..." in raw white type on
 * a black window for about twenty seconds. "Retrying must not exist, only
 * loading, with the small Codevalanche logo." The words were the bootstrap's
 * own retry screen: its first reads were refused while the backend was still
 * settling, and the boot gate came down to show that screen.
 *
 * This is the picture that replaces it: the boot gate's mark, in the same box
 * and the same breath, with one quiet line under it. The gate fades out onto
 * this, so a slow start reads as one continuous loading screen rather than a
 * cut to a different one. A read that really fails still ends in the existing
 * "could not be loaded" screen with Try again; only the waiting changed.
 *
 * `window` covers the whole window above the Studio chrome (nothing is mounted
 * yet, so there is nothing to keep usable); without it the picture fills only
 * the conversation area over a held shell. `delayed` holds the picture back
 * for a moment, so a route change that answers quickly never flashes the mark.
 */
export function CodevalancheStudioBootLoading(input: {
  readonly label: string
  readonly window?: boolean
  readonly delayed?: boolean
}) {
  return (
    <main
      role="status"
      aria-busy="true"
      data-testid="codevalanche-studio-boot-loading"
      data-codevalanche-boot-loading={input.window ? "window" : "area"}
      {...(input.window ? { "data-codevalanche-window-cover": "" } : {})}
      className={"codevalanche-boot-loading" + (input.delayed ? " codevalanche-boot-loading--delayed" : "")}
    >
      <span className="codevalanche-boot-loading__stack">
        <span className="codevalanche-boot-gate__mark" aria-hidden="true" />
        <span className="codevalanche-boot-loading__label">{input.label}</span>
      </span>
    </main>
  )
}
