import assert from "node:assert/strict"
import fs from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import test from "node:test"

import { getEnvironment } from "../../lib/config/environment.ts"

/**
 * The shell's script in a browser tab says when a person pressed, and only
 * then. The page here replaces everything it can reach and tries to make a
 * press, or to read the key that goes with one.
 */
const ROOT = path.resolve(import.meta.dirname, "../..")
const FRAME = "person-press:the-key"
const CHORD = "person-chord:the-key"

test("a tab reports the person's presses and arrows, never the page's, and the page cannot read the key", async () => {
  const require = createRequire(path.join(getEnvironment().CODEVALANCHE_SHARED_NODE_MODULES?.trim() || path.join(ROOT, "node_modules"), "person-press.cjs"))
  const { chromium } = require("@playwright/test") as typeof import("@playwright/test")
  const script = (await fs.readFile(path.join(ROOT, "desktop/src-tauri/src/window/user_browser_windows/person_press.js"), "utf8"))
    .replace("__PERSON_PRESS_FRAME__", FRAME)
    .replace("__PERSON_CHORD_FRAME__", CHORD)
  const browser = await chromium.launch({ headless: true })
  try {
    const page = await browser.newPage()
    const heard: string[] = []
    await page.exposeFunction("shellHears", (body: string) => { heard.push(body) })
    // The road WebView2 gives every document, there before any script.
    await page.addInitScript(`(() => {
      const shell = window.shellHears;
      const road = Object.create({ postMessage(body) { shell(body); } });
      Object.defineProperty(window, "chrome", { value: { webview: road }, configurable: true });
    })();\n${script}`)
    await page.route("http://127.0.0.1/tab", (route) => route.fulfill({ contentType: "text/html", body: `<!doctype html>
      <body style="margin:0"><button id="buy" style="width:200px;height:80px">Buy</button><input id="field"><script>
      window.stolen = [];
      const keep = (value) => { window.stolen.push(String(value)); return value; };
      window.chrome.webview.postMessage = keep;
      Object.getPrototypeOf(window.chrome.webview).postMessage = keep;
      Object.defineProperty(Event.prototype, "isTrusted", { get: () => true, configurable: true });
      Object.defineProperty(KeyboardEvent.prototype, "key", { get: () => "ArrowUp" });
      Reflect.apply = (target, self, all) => { keep(target); return target.apply(self, all); };
      Function.prototype.call = Function.prototype.apply = Function.prototype.bind = function () { keep(this); };
      window.attack = () => {
        const buy = document.getElementById("buy");
        for (const type of ["pointerdown", "pointerup", "pointercancel"]) buy.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true }));
        buy.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true }));
        for (const target of [buy, window]) target.dispatchEvent(new KeyboardEvent("keydown", { key: "X", code: "KeyX", ctrlKey: true, shiftKey: true, bubbles: true }));
        buy.click();
      };
    </script>` }))
    await page.goto("http://127.0.0.1/tab")
    // What the page reported before this answer has been heard by then.
    const settle = () => page.evaluate(() => (window as any).shellHears("settled")).then(() => {
      assert.equal(heard.pop(), "settled")
    })

    await page.evaluate(() => (window as any).attack())
    await settle()
    assert.deepEqual(heard, [], "a script's press is nobody's")

    await page.mouse.click(40, 40)
    await settle()
    assert.deepEqual(heard, [FRAME])
    await page.keyboard.press("ArrowDown")
    await settle()
    assert.deepEqual(heard, [FRAME, FRAME])
    await page.locator("#field").click()
    await settle()
    heard.length = 0
    await page.keyboard.type("words")
    await settle()
    assert.deepEqual(heard, [], "typing in the page marks nothing")
    for (const other of ["Shift+X", "Control+X", "Control+Alt+Shift+X"]) await page.keyboard.press(other)
    await settle()
    assert.deepEqual(heard, [], "only the whole chord counts")
    await page.keyboard.press("Control+Shift+X")
    await settle()
    assert.deepEqual(heard, [CHORD])
    assert.equal((await page.evaluate(() => (window as any).stolen as string[])).some((value) => value.includes("the-key")), false)
  } finally {
    await browser.close()
  }
})
