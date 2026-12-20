import { ChevronRight } from "@/components/ui/icons"

/**
 * The chevron after a collapsible row's label ("Worked for 21s ›", "Ran 4
 * commands ›"), pointing down while the row is open.
 *
 * 9 Nov 2026 (ui-1141): centred on the label's CAP-HEIGHT middle, between the
 * capitals' top and the baseline -- where the eye reads the middle of a line --
 * rather than on the line box, where it sat about 1 CSS px high in Segoe UI.
 * The wrapper repeats the label's line box; the icon is placed in it against
 * the baseline with the font's own `cap` unit (`.cv-cap-icon` in app/disclosure-chevron.css),
 * so any font and size lands on its own cap-height middle.
 */
export function DisclosureChevron({
  open,
  size = "md",
  className = "",
}: {
  open: boolean
  /** md: 14 px, the turn's own line; sm: 12 px, a row inside its list. */
  size?: "sm" | "md"
  className?: string
}) {
  return (
    <span aria-hidden="true" className={`cv-cap-icon ${className}`.trim()} data-size={size} data-slot="disclosure-chevron">
      {/* cv-chevron-turn: the library's turn motion and its right-to-left mirror. */}
      <ChevronRight className={`cv-chevron-turn ${open ? "rotate-90" : ""}`} />
    </span>
  )
}
