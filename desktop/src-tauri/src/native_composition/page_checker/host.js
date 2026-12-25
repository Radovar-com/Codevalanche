/* Only this empty, disposable host receives the source. The server serves fixed assets exclusively. */
window.drawPageChecks = function (source, tokens, palettes, capture, defaults) {
  const frames = [], results = [];
  const modes = capture ? [capture.theme] : ["light","dark"];
  const widths = capture ? [capture.width] : [1200,390];
  const height = capture ? capture.height : 740;
  for (const mode of modes) {
    document.documentElement.classList.toggle("dark", mode === "dark");
    const style = getComputedStyle(document.documentElement);
    // A picture shows the page as Studio does: with its reading style when it brings none.
    const reading = capture && !/<(?:style|link)\b/iu.test(source) ? defaults.style.join("\n") : "";
    const css = reading + ":root{color-scheme:" + mode + ";" + Object.entries(tokens).map(([key,token]) => {
      const value = palettes?.[mode]?.[key] || style.getPropertyValue(token).trim() || (key === "--page-font" ? getComputedStyle(document.body).fontFamily
        : key === "--page-font-mono" ? getComputedStyle(document.querySelector("code")).fontFamily : "");
      return key + ":" + value;
    }).join(";") + "}";
    for (const width of widths) {
      const index = frames.length;
      const frame = document.createElement("iframe");
      frame.sandbox = "allow-scripts";
      frame.referrerPolicy = "no-referrer";
      frame.style.cssText = "position:absolute;left:0;top:0;margin:0;border:none;height:" + height + "px;width:" + width + "px";
      frame.style.colorScheme = "only " + mode;
      let loads = 0;
      frame.onload = () => {
        if (++loads > 2) { results[index] = null; return; }
        if (loads !== 1) return;
        const c = new MessageChannel();
        c.port1.onmessage = e => {
          if (e.data === "cv-page-ready") {
            // Wait for the embedder's color scheme to reach the new frame
            // before a page script can observe prefers-color-scheme.
            requestAnimationFrame(() => requestAnimationFrame(() => c.port1.postMessage({source,css})));
            return;
          }
          if (e.data && e.data.type === "cv-page-measured") {
            results[index] = { mode,width,report:e.data };
            c.port1.close();
          }
        };
        frame.contentWindow.postMessage("cv-page-connect","*",[c.port2]);
      };
      frames.push(frame);
      frame.src = "/api/codevalanche-desktop/page-frame" + (capture ? "#capture," + capture.scrollX + "," + capture.scrollY : "");
      document.body.appendChild(frame);
    }
  }
  window.pageCheckResults = () => frames.every((_,i) => results[i]) ? results : null;
  window.showCapture = index => {
    frames.forEach((frame,i) => { frame.style.zIndex = i === index ? "2" : "1"; });
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))));
  };
};
