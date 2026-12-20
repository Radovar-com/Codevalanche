import assert from "node:assert/strict"
import test from "node:test"

import { buildCodevalancheChromiumBundle, openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

// Regression: already-received text was dripped through a second animation-frame
// queue. A large provider chunk could stay invisible for seconds.
test("streamed text is current in the same commit, without animation frames or motion listeners", async (t) => {
  const script = await buildCodevalancheChromiumBundle({ entry: `
    import React from "react";
    import { createRoot } from "react-dom/client";
    import { flushSync } from "react-dom";
    import { useCodevalancheStudioSmoothStreamedText } from "@/app/studio/_components/useCodevalancheStudioSmoothStreamedText";
    const matchMedia = window.matchMedia.bind(window);
    window.__streamMotionQueries = 0;
    window.matchMedia = (query) => { window.__streamMotionQueries++; return matchMedia(query); };
    const root = createRoot(document.getElementById("root"));
    function Probe(props) {
      const text = useCodevalancheStudioSmoothStreamedText(props);
      return <output>{text}</output>;
    }
    window.renderStream = (text, resetKey = "a", isStreaming = true) => {
      flushSync(() => root.render(<Probe text={text} resetKey={resetKey} isStreaming={isStreaming} />));
      return document.querySelector("output").textContent;
    };
    window.renderStream("");
    window.__ready = true;
  ` })
  const { page, errors } = await openCodevalancheChromiumBundle(t, script)
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    await page.emulateMedia({ reducedMotion })
    const result = await page.evaluate(() => {
      const win = window as unknown as { renderStream: (text: string, key?: string, streaming?: boolean) => string }
      const raf = window.requestAnimationFrame
      let frames = 0
      window.requestAnimationFrame = () => { frames++; return 0 }
      try {
        const chunks = ["Hello", "Hello 👋\n", "Hello 👋\n" + "const x = 42;\n".repeat(2000)]
        const values = chunks.map(text => ({ expected: text, actual: win.renderStream(text) }))
        values.push({ expected: "Other thread", actual: win.renderStream("Other thread", "b") })
        values.push({ expected: "Finished", actual: win.renderStream("Finished", "b", false) })
        return { values, frames }
      } finally { window.requestAnimationFrame = raf }
    })
    for (const { actual, expected } of result.values) assert.equal(actual, expected, `${reducedMotion}: no received text may wait for a frame`)
    assert.equal(result.frames, 0, "the text binding must never schedule a reveal loop")
  }
  assert.equal(await page.evaluate(() => (window as unknown as { __streamMotionQueries: number }).__streamMotionQueries), 0, "text delivery has no per-message media-query subscription")
  assert.deepEqual(errors, [])
})
