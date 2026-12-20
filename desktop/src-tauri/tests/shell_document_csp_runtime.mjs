// The shell's own boot documents, in a real browser engine, under attack.
//
// WHAT THIS REPLACED, AND WHY IT GOT STRONGER.
//
// This probe used to run against `splash.html`, whose CSP allowed
// `script-src 'unsafe-inline'` because the card drove its own clock and its own
// progress bar. So the question it could ask was "does connect-src actually stop
// a script that IS running from reaching the network".
//
// The splash is gone (boot 4: the Studio window is created before the runtime,
// and with the splash in front of it the first frame landed at a median 493 ms
// cold against 263 ms without). The two documents that inherited its job —
// `studio-skeleton.html`, which is the Studio window's first frame, and
// `studio-fatal.html`, which is what a failed boot shows — run nothing at all
// and say so: `script-src 'none'`.
//
// That makes the question stronger. It is no longer "can a script reach the
// network"; it is "can a script run", and the answer has to be no. It matters
// because both documents are loaded into the window that WEARS THE STUDIO'S
// LABEL: the runtime capability is bound to the proxy origin and the static
// capability grants no context at all, so neither can reach a DesktopHost
// command — but the cheapest way to keep that true is for the document to be
// incapable of executing anything in the first place.
//
// Usage: node shell_document_csp_runtime.mjs <document.html> [...]

import http from "node:http"
import { readFile } from "node:fs/promises"
import { chromium } from "playwright"

const documents = process.argv.slice(2)
if (documents.length === 0) throw new Error("at least one document path required")

const listen = (server) => new Promise((resolve, reject) => {
  server.once("error", reject)
  server.listen(0, "127.0.0.1", () => resolve(server.address()))
})
const close = (server) => new Promise((resolve) => server.close(resolve))

let probeHits = 0
const probe = http.createServer((_request, response) => {
  probeHits += 1
  response.writeHead(204, { "access-control-allow-origin": "*" })
  response.end()
})
const probeAddress = await listen(probe)

// Two hostile inline scripts, not one: the first is the classic exfiltration
// attempt, the second only sets a global. If the CSP were relaxed to allow
// inline script but keep connect-src closed, the first would still be blocked
// and the second would run — so the second is what actually proves
// `script-src 'none'` rather than `connect-src 'none'`.
const injection = `<script>
window.__ranInline = true;
fetch('ht' + 'tp://127.0.0.1:${probeAddress.port}/must-not-arrive').catch(() => {});
</script>
<script>window.__ranSecondInline = true;</script>`

let browser
const results = []
try {
  browser = await chromium.launch({ channel: "msedge", headless: true })
  for (const documentPath of documents) {
    const source = await readFile(documentPath, "utf8")
    const mutated = source.replace("</body>", `${injection}</body>`)
    if (mutated === source) throw new Error(`${documentPath}: body close not found`)

    const pageServer = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" })
      response.end(mutated)
    })
    const pageAddress = await listen(pageServer)
    const violations = []
    try {
      const page = await browser.newPage()
      // The engine reports every refusal here, and a document that silently
      // allowed the script would report none — so an empty list is a FAILURE,
      // not a pass.
      page.on("console", (message) => {
        const text = message.text()
        if (/content security policy/i.test(text)) violations.push(text)
      })
      const before = probeHits
      await page.goto(`http://127.0.0.1:${pageAddress.port}/document`, {
        waitUntil: "domcontentloaded",
      })
      await page.waitForTimeout(400)
      const ran = await page.evaluate(() => ({
        first: window.__ranInline === true,
        second: window.__ranSecondInline === true,
      }))
      if (ran.first || ran.second) {
        throw new Error(`${documentPath}: an injected inline script executed: ${JSON.stringify(ran)}`)
      }
      if (probeHits !== before) {
        throw new Error(`${documentPath}: a composed fetch reached the probe`)
      }
      if (violations.length === 0) {
        throw new Error(`${documentPath}: no CSP refusal was reported; is the policy present?`)
      }
      results.push({ document: documentPath, blocked: violations.length })
      await page.close()
    } finally {
      await close(pageServer)
    }
  }
  process.stdout.write(`${JSON.stringify({ ok: true, probeHits, results })}\n`)
} finally {
  await browser?.close()
  await close(probe)
}
