export const CODEVALANCHE_STUDIO_PANEL_MOTION_DURATION_MS = 220

export const CODEVALANCHE_STUDIO_PANEL_MOTION_CLASS =
  "transition-[opacity,translate,transform] duration-[var(--motion-panel)] ease-[var(--ease-panel)] motion-reduce:transition-none"

export function getCodevalancheStudioPanelPresence(
  placement: "sidebar" | "side",
  isOpen: boolean,
  isPresent: boolean,
) {
  const closedClassName = placement === "sidebar"
    ? "pointer-events-none -translate-x-1 opacity-0 rtl:translate-x-1"
    : "pointer-events-none translate-x-1 opacity-0 rtl:-translate-x-1"

  return {
    shouldRender: isPresent,
    dataState: isOpen ? "open" : "closed",
    ariaHidden: !isOpen,
    inert: !isOpen,
    className: isOpen ? "translate-x-0 opacity-100" : closedClassName,
  }
}
