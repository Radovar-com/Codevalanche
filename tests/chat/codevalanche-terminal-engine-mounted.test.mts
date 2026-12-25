/**
 * The Terminal pane's engine (xterm and its fit addon) in a real Chromium:
 * the calls the pane makes, on long output, accents, a selection, a resize and
 * the keyboard. A new xterm that changes one of them fails here first.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createRequire, stripTypeScriptTypes } from "node:module"
import test from "node:test"
import { openCodevalancheChromiumBundle } from "../_helpers/codevalancheChromiumComponentBundle.mts"

const require = createRequire(import.meta.url)
const wheel = stripTypeScriptTypes(readFileSync(new URL("../../lib/ui/codevalanche-terminal-wheel.ts", import.meta.url), "utf8")).replace(/^export /gmu, "")
const file = (specifier: string) => readFileSync(require.resolve(specifier), "utf8")

test("the terminal engine keeps output, selection, scrolling, resizing and typing", async t => {
  const script = [
    file("@xterm/xterm/lib/xterm.js"),
    file("@xterm/addon-fit/lib/addon-fit.js"),
    wheel,
    `const host = document.getElementById("root"); host.style.cssText = "width:800px;height:400px";
     const terminal = new (window.Terminal ?? Terminal)({ scrollback: 10000, allowProposedApi: false, fontSize: 13, cursorBlink: false, scrollSensitivity: CODEVALANCHE_TERMINAL_WHEEL_SENSITIVITY, theme: { background: "#101010", foreground: "#eeeeee" } });
     const fit = new (FitAddon.FitAddon ?? FitAddon)(); terminal.loadAddon(fit); terminal.open(host); fit.fit();
     attachCodevalancheTerminalWheel(terminal); window.sent = []; terminal.onData(data => window.sent.push(data)); window.terminal = terminal; window.fit = fit; window.__ready = true;`,
  ].join("\n;\n")
  const { page, errors } = await openCodevalancheChromiumBundle(t, script, { initialCss: file("@xterm/xterm/css/xterm.css") })

  const written = await page.evaluate(async () => {
    const { terminal } = window as never as { terminal: import("@xterm/xterm").Terminal }
    const lines = Array.from({ length: 6000 }, (_, index) => `rand ${index} \u001b[32mverde\u001b[0m ășțîâ 漢字`).join("\r\n")
    await new Promise<void>(resolve => terminal.write(lines, resolve))
    const buffer = terminal.buffer.active
    const row = (index: number) => buffer.getLine(index)?.translateToString(true)
    return { first: row(0), last: row(buffer.length - 1), length: buffer.length, atBottom: buffer.viewportY === buffer.baseY }
  })
  assert.deepEqual(written, { first: "rand 0 verde ășțîâ 漢字", last: "rand 5999 verde ășțîâ 漢字", length: 6000, atBottom: true })

  // What Find does: select the match, then bring its row into view.
  const found = await page.evaluate(() => {
    const { terminal } = window as never as { terminal: import("@xterm/xterm").Terminal }
    terminal.select(5, 1234, 4); terminal.scrollToLine(1234 - Math.floor(terminal.rows / 2))
    const { viewportY } = terminal.buffer.active
    return { text: terminal.getSelection(), visible: viewportY <= 1234 && 1234 < viewportY + terminal.rows }
  })
  assert.deepEqual(found, { text: "1234", visible: true })

  // The wheel moves through the scrollback, up and back down.
  const top = () => page.evaluate(() => (window as never as { terminal: import("@xterm/xterm").Terminal }).terminal.buffer.active.viewportY)
  const before = await top()
  await page.mouse.move(300, 200)
  await page.mouse.wheel(0, -100)
  await page.waitForFunction(value => (window as never as { terminal: import("@xterm/xterm").Terminal }).terminal.buffer.active.viewportY < value, before)
  // Until the scroll has come to rest: the same top row for twenty frames.
  await page.evaluate(() => new Promise<void>(resolve => {
    const { terminal } = window as never as { terminal: import("@xterm/xterm").Terminal }
    let last = terminal.buffer.active.viewportY, still = 0
    const frame = () => {
      const row = terminal.buffer.active.viewportY
      still = row === last ? still + 1 : 0
      last = row
      if (still === 20) resolve()
      else requestAnimationFrame(frame)
    }
    requestAnimationFrame(frame)
  }))
  const up = await top()
  // One notch is 100 px, six or seven rows of this size; the engine alone moves three.
  assert.ok(before - up >= 5 && before - up <= 8, `one notch moved ${before - up} rows`)
  await page.mouse.wheel(0, 100)
  await page.waitForFunction(value => (window as never as { terminal: import("@xterm/xterm").Terminal }).terminal.buffer.active.viewportY > value, up)

  const sizes = await page.evaluate(() => {
    const { terminal, fit } = window as never as { terminal: import("@xterm/xterm").Terminal; fit: { fit(): void } }
    const wide = [terminal.cols, terminal.rows]
    document.getElementById("root")!.style.cssText = "width:400px;height:200px"
    fit.fit()
    return { wide, narrow: [terminal.cols, terminal.rows], proposed: terminal.element!.getBoundingClientRect().width }
  })
  assert.ok(sizes.narrow[0] < sizes.wide[0] && sizes.narrow[1] < sizes.wide[1], JSON.stringify(sizes))
  assert.ok(sizes.narrow[0] >= 40, "the fit leaves out only the scrollbar, not half of the pane")

  await page.evaluate(() => (window as never as { terminal: import("@xterm/xterm").Terminal }).terminal.focus())
  await page.keyboard.type("ls")
  await page.keyboard.press("Enter")
  await page.keyboard.press("ArrowUp")
  await page.keyboard.press("Control+c")
  assert.deepEqual(await page.evaluate("window.sent"), ["l", "s", "\r", "\u001b[A", "\u0003"])

  // A full-screen program that does not read the mouse gets a key per row, not one per notch.
  const wheelKeys = async (enter: string) => {
    await page.evaluate(async sequence => {
      const scope = window as never as { terminal: import("@xterm/xterm").Terminal; sent: string[] }
      await new Promise<void>(resolve => scope.terminal.write(sequence, resolve)); scope.sent.length = 0
    }, enter)
    await page.mouse.move(100, 100)
    await page.mouse.wheel(0, -100)
    await page.waitForFunction("window.sent.length > 0")
    return page.evaluate("window.sent.join('')") as Promise<string>
  }
  assert.match(await wheelKeys("\u001b[?1049h"), /^(\u001b\[A){5,8}$/u)
  assert.match(await wheelKeys("\u001b[?1h"), /^(\u001bOA){5,8}$/u)
  assert.match(await wheelKeys("\u001b[?1000h\u001b[?1006h"), /^(\u001b\[<64;\d+;\d+M)+$/u)
  assert.deepEqual(errors, [])
})
