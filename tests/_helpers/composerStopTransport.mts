import assert from "node:assert/strict"

type Cancel = { runId: string; pressedAtMs?: number; viewEpoch?: string; viewSeq?: number }

/** Intercept only the synthetic HTTP boundary, including the actual protocol encoding and response parser. */
export function composerStopTransport(answer: (command: Cancel) => unknown): typeof fetch {
  return async (url, init) => {
    const path = new URL(String(url), "https://studio.test").pathname
    const match = /^\/api\/codevalanche-desktop\/agent\/runs\/([^/]+)\/cancel$/u.exec(path)
    assert.ok(match, path)
    assert.equal(init?.method, "POST")
    const body = JSON.parse(String(init.body))
    assert.ok(body.id)
    return Response.json(await answer({
      runId: decodeURIComponent(match[1]!),
      ...(body.pressedAt !== undefined ? { pressedAtMs: Date.parse(body.pressedAt) } : {}),
      ...(body.viewEpoch !== undefined ? { viewEpoch: body.viewEpoch, viewSeq: body.viewSeq } : {}),
    }))
  }
}
