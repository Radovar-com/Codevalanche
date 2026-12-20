((input) => {
  // The agent's cursor, click ring and field outline (tab 6, badges 6-7).
  // The shell evaluates this in an ISOLATED world (`overlay.rs`): the page's own
  // scripts share the DOM but not these prototypes, so a page that patched
  // `attachShadow`, `Element.prototype` or `document.createElement` changes
  // nothing here, and the closed shadow root below is out of its reach. Styles
  // go through the CSSOM, which a strict style-src does not block. Every
  // position is the target the action measured; nothing moves along a path.
  const TAG = "codevalanche-agent-overlay";
  for (const previous of Array.from(document.querySelectorAll(TAG))) previous.remove();
  const host = document.createElement(TAG);
  host.setAttribute("aria-hidden", "true");
  const style = (element, properties) => { for (const [name, value] of Object.entries(properties)) element.style.setProperty(name, value, "important"); };
  style(host, { position: "fixed", inset: "0", width: "0", height: "0", margin: "0", padding: "0", border: "0", overflow: "visible", "pointer-events": "none", "z-index": "2147483647", contain: "layout style" });
  const root = host.attachShadow({ mode: "closed" });
  const box = (properties) => {
    const element = document.createElement("div");
    style(element, { position: "fixed", "pointer-events": "none", "box-sizing": "border-box", margin: "0", padding: "0", ...properties });
    root.appendChild(element);
    return element;
  };
  const px = (value) => `${value}px`;
  const { x, y, width, height, color } = input;
  if (input.kind === "type" || input.kind === "frame") {
    // The field it typed into, or the frame it acted on whose inside it cannot see.
    box({ left: px(x - 3), top: px(y - 3), width: px(width + 6), height: px(height + 6), border: `2px solid ${color}`, "border-radius": "6px" });
  }
  if (input.kind !== "frame") {
    const pointX = input.kind === "type" ? x + Math.min(width, 24) : x + width / 2;
    const pointY = input.kind === "type" ? y + height / 2 : y + height / 2;
    if (input.kind === "click") {
      const ring = box({ left: px(pointX - 14), top: px(pointY - 14), width: "28px", height: "28px", border: `2px solid ${color}`, "border-radius": "50%" });
      // One pulse after the click, frame by frame from this world: a Web Animation
      // or CSS transition would be listed by the page's `document.getAnimations()`,
      // whose targets lead into the closed root. The app's own reduced-motion
      // setting arrives with the action; the site's media query is not asked.
      if (!input.reducedMotion) {
        const started = performance.now();
        const step = (now) => {
          const progress = Math.min((now - started) / 400, 1);
          const eased = 1 - (1 - progress) ** 2;
          style(ring, { transform: `scale(${0.4 + eased})`, opacity: String(1 - eased) });
          if (progress < 1) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }
    }
    const cursor = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    cursor.setAttribute("viewBox", "0 0 24 24");
    style(cursor, { position: "fixed", left: px(pointX - 3), top: px(pointY - 2), width: "20px", height: "20px", overflow: "visible", "pointer-events": "none" });
    const arrow = document.createElementNS("http://www.w3.org/2000/svg", "path");
    arrow.setAttribute("d", "M4 2.5 20 14l-7 1.3-3.3 6.2z");
    arrow.setAttribute("fill", color);
    arrow.setAttribute("stroke", "#ffffff");
    arrow.setAttribute("stroke-width", "1.5");
    arrow.setAttribute("stroke-linejoin", "round");
    cursor.appendChild(arrow);
    root.appendChild(cursor);
    if (input.label) {
      const name = box({ left: px(pointX + 16), top: px(pointY + 14), "max-width": "220px", padding: "2px 8px", "border-radius": "999px", background: color, color: "#ffffff",
        font: "600 12px/18px system-ui, sans-serif", "white-space": "nowrap", overflow: "hidden", "text-overflow": "ellipsis" });
      name.textContent = input.label;
    }
  }
  document.documentElement.appendChild(host);
  setTimeout(() => host.remove(), 2400);
  return true;
})(__OVERLAY__)
