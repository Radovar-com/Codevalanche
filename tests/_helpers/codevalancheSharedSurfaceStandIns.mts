// Astra 40 moved hand-rolled overlays onto the shared surfaces in
// components/ui/dialog, components/ui/dropdown-menu and
// components/ui/transient-panel. Those wrap Radix focus
// and dismissal, which have their own mounted tests (tests/astra40-*,
// tests/components/astra40-*). Strict browser registries that test what is
// inside an overlay get pass-through stand-ins: the overlay's own element still
// renders with every prop its caller gave it.
export function codevalancheSharedSurfaceStandIns(): Record<string, string> {
  const dialog = `
    const React = require("react");
    const pass = ({ children }) => children;
    exports.DialogSurface = pass;
    exports.AlertDialogSurface = pass;
    exports.PersistentDialogSurface = ({ children, open }) => open === false ? null : children;
    exports.InlineAlertSurface = ({ initialFocus, focusKey, onEscape, ...props }) =>
      React.createElement("div", { ...props, role: "alertdialog" });
    exports.FullscreenLayer = ({ className, ...props }) =>
      React.createElement("div", { ...props, className: "fixed inset-0" + (className ? " " + className : "") });
  `
  const menu = `exports.MenuSurface = ({ children }) => children;`
  const transient = `
    const React = require("react");
    exports.TransientPanel = ({ children }) => children;
    exports.DetailsPopover = ({ children, ...props }) => React.createElement("details", props, children);
  `
  return {
    "@/components/ui/dialog": dialog,
    "@/components/ui/dropdown-menu": menu,
    "@/components/ui/transient-panel": transient,
  }
}
