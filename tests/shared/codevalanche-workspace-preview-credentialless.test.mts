import assert from "node:assert/strict"
import { createServer, type IncomingMessage, type Server } from "node:http"
import test from "node:test"

import { chromium } from "playwright"

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject)
      const address = server.address()
      if (!address || typeof address === "string") {
        reject(new Error("Expected a TCP address"))
        return
      }
      resolve(address.port)
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

test("credentialless local preview cannot send the Codevalanche cookie to loopback ports", async () => {
  const received: Array<{ path: string; cookie?: string }> = []
  let websocketUpgrade: IncomingMessage | null = null

  const bypassServer = createServer((request, response) => {
    received.push({ path: request.url || "/", cookie: request.headers.cookie })
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end("<!doctype html><title>bypass target</title>")
  })
  bypassServer.on("upgrade", (request, socket) => {
    websocketUpgrade = request
    socket.destroy()
  })
  const bypassPort = await listen(bypassServer)

  const previewServer = createServer((request, response) => {
    received.push({ path: request.url || "/", cookie: request.headers.cookie })
    response.writeHead(200, {
      "Content-Security-Policy": "default-src 'self'; script-src 'unsafe-inline'; connect-src 'self'",
      "Content-Type": "text/html; charset=utf-8",
    })
    response.end(`<!doctype html>
      <script>
        fetch("http://127.0.0.1:${bypassPort}/fetch", { mode: "no-cors" }).catch(() => {})
        try { new WebSocket("ws://127.0.0.1:${bypassPort}/socket") } catch {}
        setTimeout(() => { location.href = "http://127.0.0.1:${bypassPort}/direct" }, 100)
      </script>`)
  })
  const previewPort = await listen(previewServer)

  const shellServer = createServer((request, response) => {
    received.push({ path: "/shell", cookie: request.headers.cookie })
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end(`<!doctype html>
      <iframe
        id="preview"
        src="http://127.0.0.1:${previewPort}/preview"
        sandbox="allow-scripts allow-forms allow-downloads"
        credentialless
      ></iframe>`)
  })
  const shellPort = await listen(shellServer)

  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext()
    await context.addCookies([{
      name: "codevalanche_session",
      value: "TOP_SECRET",
      url: `http://127.0.0.1:${shellPort}/`,
      httpOnly: true,
      sameSite: "Lax",
    }])
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${shellPort}/`)
    await page.waitForTimeout(750)

    assert.match(
      received.find((entry) => entry.path === "/shell")?.cookie || "",
      /codevalanche_session=TOP_SECRET/,
      "the host-scoped control cookie must exist in the shell session",
    )
    assert.equal(
      received.find((entry) => entry.path === "/preview")?.cookie,
      undefined,
      "the initial credentialless preview request must omit the cookie",
    )
    assert.equal(
      received.find((entry) => entry.path === "/direct")?.cookie,
      undefined,
      "a direct frame navigation to another loopback port must omit the cookie",
    )
    assert.equal(
      received.some((entry) => entry.path === "/fetch"),
      false,
      "the proxy CSP must block direct cross-port fetches",
    )
    assert.equal(websocketUpgrade, null, "the proxy CSP must block direct cross-port WebSockets")

    await context.close()
  } finally {
    await browser.close()
    await Promise.all([close(shellServer), close(previewServer), close(bypassServer)])
  }
})

test("opaque attachment preview authenticates its initial GET without leaking cookies to SVG subresources", async () => {
  const received: Array<{ path: string; cookie?: string }> = []
  const collectorServer = createServer((request, response) => {
    received.push({ path: request.url || "/", cookie: request.headers.cookie })
    response.writeHead(204)
    response.end()
  })
  const collectorPort = await listen(collectorServer)

  const attachmentServer = createServer((request, response) => {
    received.push({ path: request.url || "/", cookie: request.headers.cookie })
    response.writeHead(200, { "Content-Type": "image/svg+xml" })
    response.end(`<svg xmlns="http://www.w3.org/2000/svg">
      <image href="http://127.0.0.1:${collectorPort}/svg-subresource" width="1" height="1"/>
    </svg>`)
  })
  const attachmentPort = await listen(attachmentServer)

  const shellServer = createServer((_request, response) => {
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" })
    response.end(`<!doctype html>
      <iframe
        src="http://127.0.0.1:${attachmentPort}/attachment.svg"
        sandbox=""
      ></iframe>`)
  })
  const shellPort = await listen(shellServer)

  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext()
    await context.addCookies([{
      name: "codevalanche_session",
      value: "TOP_SECRET",
      url: `http://127.0.0.1:${shellPort}/`,
      httpOnly: true,
      sameSite: "Lax",
    }])
    const page = await context.newPage()
    await page.goto(`http://127.0.0.1:${shellPort}/`)
    await page.waitForTimeout(500)

    assert.match(
      received.find((entry) => entry.path === "/attachment.svg")?.cookie || "",
      /codevalanche_session=TOP_SECRET/,
      "the authenticated attachment endpoint must still receive the initial cookie",
    )
    assert.equal(
      received.find((entry) => entry.path === "/svg-subresource")?.cookie,
      undefined,
      "the opaque attachment document must not send the host cookie to a subresource port",
    )

    await context.close()
  } finally {
    await browser.close()
    await Promise.all([close(shellServer), close(attachmentServer), close(collectorServer)])
  }
})
