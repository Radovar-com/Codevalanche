/** Figma's mark, for the Figma tab, its menu entry, its floating bar and the composer's context chip. */
export function CodevalancheFigmaLogo(input: { className?: string }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 12 18" className={input.className ?? "h-3.5 w-2.5"} focusable="false">
      <path d="M3 18a3 3 0 0 0 3-3v-3H3a3 3 0 0 0 0 6z" fill="#0ACF83" />
      <path d="M0 9a3 3 0 0 1 3-3h3v6H3a3 3 0 0 1-3-3z" fill="#A259FF" />
      <path d="M0 3a3 3 0 0 1 3-3h3v6H3A3 3 0 0 1 0 3z" fill="#F24E1E" />
      <path d="M6 0h3a3 3 0 0 1 0 6H6z" fill="#FF7262" />
      <circle cx="9" cy="9" r="3" fill="#1ABCFE" />
    </svg>
  )
}
