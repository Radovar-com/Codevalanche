import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_STUDIO_ASSISTANT_DATA_IMAGE_MAX_CHARACTERS,
  CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS,
  CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE,
  buildCodevalancheStudioExternalImageProxyUrl,
  buildCodevalancheStudioYouTubeThumbnailProxyUrl,
  isCodevalancheStudioAssistantDataImageUrl,
  normalizeCodevalancheStudioAssistantImageAlt,
  resolveCodevalancheStudioAssistantImageSource,
  resolveCodevalancheStudioYouTubeVideoId,
} from "../../app/studio/_components/codevalancheStudioAssistantMarkdownImage.ts"

/**
 * WHERE AN IMAGE IN AN ANSWER MAY COME FROM (owner, 13 Oct 2026).
 *
 * Until this decision every Markdown image was "[Image omitted]". Now an
 * image is drawn, but only through one of three doors, and the browser is
 * never handed the model's address. These are the pure decisions; the drawn
 * result is pinned in Chromium by
 * tests/components/codevalanche-assistant-visual-media-mounted.test.mts.
 */

const WORKSPACE = { workspaceId: "ws-1" }

function proxied(url: string): string {
  return `${CODEVALANCHE_STUDIO_EXTERNAL_IMAGE_PROXY_ROUTE}?url=${encodeURIComponent(url)}`
}

test("a remote image is asked of the image proxy, never of its own host", () => {
  const source = resolveCodevalancheStudioAssistantImageSource("https://upload.example.org/Colosseum.jpg?width=800", WORKSPACE)
  assert.deepEqual(source, { kind: "external", url: proxied("https://upload.example.org/Colosseum.jpg?width=800") })
  // The raw address appears nowhere a browser would request it from.
  assert.equal(source.kind === "external" && source.url.startsWith("/api/codevalanche-desktop/image-proxy?url="), true)
  assert.equal(source.kind === "external" && source.url.includes("https://upload"), false)
  // http is handed to the proxy too; it decides how to reach it.
  assert.equal(resolveCodevalancheStudioAssistantImageSource("http://photos.example.net/a.png", WORKSPACE).kind, "external")
  // The fragment never reaches a server, so it is not part of the request.
  assert.deepEqual(
    resolveCodevalancheStudioAssistantImageSource("https://upload.example.org/a.png#section", WORKSPACE),
    { kind: "external", url: proxied("https://upload.example.org/a.png") },
  )
})

test("a workspace-relative raster file goes through the produced-file door", () => {
  for (const [raw, path] of [
    ["charts/revenue.png", "charts/revenue.png"],
    ["./out/plot.webp", "out/plot.webp"],
    ["images\\diagram.JPEG", "images/diagram.JPEG"],
    ["my%20chart.gif?v=2", "my chart.gif"],
  ] as const) {
    assert.deepEqual(resolveCodevalancheStudioAssistantImageSource(raw, WORKSPACE), {
      kind: "workspace",
      path,
      url: `/api/codevalanche/workspaces/ws-1/chat-attachments/produced?path=${encodeURIComponent(path)}`,
    }, raw)
  }
  assert.deepEqual(
    resolveCodevalancheStudioAssistantImageSource("charts/revenue.png", { workspaceId: null }),
    { kind: "blocked", reason: "no-project" },
  )
})

test("everything else stays blocked, with a reason and no request", () => {
  for (const [raw, reason] of [
    ["", "empty"],
    ["data:image/svg+xml,%3Csvg%20onload%3Dalert(1)%3E%3C/svg%3E", "scheme"],
    ["data:image/svg+xml;base64,PHN2Zz4=", "scheme"],
    ["data:text/html;base64,PGgxPg==", "scheme"],
    ["file:///C:/Users/codevalanche/secret.png", "scheme"],
    ["blob:https://codevalanche.local/attacker-controlled", "scheme"],
    ["javascript:alert(1)", "scheme"],
    ["ftp://files.example.org/a.png", "scheme"],
    ["//attacker.example/pixel.png", "scheme"],
    ["\\\\server\\share\\a.png", "scheme"],
    ["https://user:pass@attacker.example/a.png", "scheme"],
    ["C:\\Users\\me\\secret.png", "absolute-path"],
    ["C:/Users/me/secret.png", "absolute-path"],
    ["/etc/secret.png", "absolute-path"],
    ["~/secret.png", "absolute-path"],
    ["../outside.png", "outside-project"],
    ["charts/../../outside.png", "outside-project"],
    ["charts/%2e%2e/%2e%2e/outside.png", "outside-project"],
    ["charts//double.png", "outside-project"],
    ["charts/%00.png", "outside-project"],
    ["notes/readme.md", "type"],
    ["diagram.svg", "type"],
    [`https://example.org/${"a".repeat(CODEVALANCHE_STUDIO_ASSISTANT_IMAGE_MAX_URL_CHARACTERS)}.png`, "too-long"],
  ] as const) {
    assert.deepEqual(
      resolveCodevalancheStudioAssistantImageSource(raw, WORKSPACE),
      { kind: "blocked", reason },
      raw.slice(0, 80),
    )
  }
})

test("a raster data URI is drawn as it is, within its cap; anything else in data: is not", () => {
  const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
  assert.deepEqual(resolveCodevalancheStudioAssistantImageSource(png, WORKSPACE), { kind: "data", url: png })
  assert.equal(isCodevalancheStudioAssistantDataImageUrl(png), true)
  for (const type of ["jpeg", "gif", "webp"]) {
    assert.equal(isCodevalancheStudioAssistantDataImageUrl(`data:image/${type};base64,AAAA`), true, type)
  }
  for (const value of [
    "data:image/svg+xml;base64,PHN2Zz4=",
    "data:image/png,rawbytes",
    "data:image/png;base64,AAAA\"onerror=\"x",
    "data:image/avif;base64,AAAA",
    `data:image/png;base64,${"A".repeat(CODEVALANCHE_STUDIO_ASSISTANT_DATA_IMAGE_MAX_CHARACTERS)}`,
  ]) {
    assert.equal(isCodevalancheStudioAssistantDataImageUrl(value), false, value.slice(0, 60))
    assert.equal(resolveCodevalancheStudioAssistantImageSource(value, WORKSPACE).kind, "blocked", value.slice(0, 60))
  }
})

test("the proxy URL builder refuses what the proxy would never fetch", () => {
  assert.equal(buildCodevalancheStudioExternalImageProxyUrl("ftp://example.org/a.png"), null)
  assert.equal(buildCodevalancheStudioExternalImageProxyUrl("https://u:p@example.org/a.png"), null)
  assert.equal(buildCodevalancheStudioExternalImageProxyUrl("not a url"), null)
  assert.equal(buildCodevalancheStudioExternalImageProxyUrl(`https://example.org/${"x".repeat(2100)}`), null)
})

test("the alt text is trimmed and bounded, and is the caption", () => {
  assert.equal(normalizeCodevalancheStudioAssistantImageAlt("  The Colosseum  "), "The Colosseum")
  assert.equal(normalizeCodevalancheStudioAssistantImageAlt("q".repeat(500)).length, 240)
  assert.equal(normalizeCodevalancheStudioAssistantImageAlt(undefined), "")
})

test("YouTube video links are recognised by their shapes and an 11-character id", () => {
  for (const href of [
    "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/watch?v=dQw4w9WgXcQ&t=42s",
    "https://m.youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ",
    "https://youtu.be/dQw4w9WgXcQ?si=abc",
    "https://www.youtube.com/shorts/dQw4w9WgXcQ",
    "https://www.youtube.com/embed/dQw4w9WgXcQ",
    "https://www.youtube.com/live/dQw4w9WgXcQ",
    "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    "https://youtube-nocookie.com/embed/dQw4w9WgXcQ",
    "http://www.youtube.com/watch?v=dQw4w9WgXcQ",
  ]) {
    assert.equal(resolveCodevalancheStudioYouTubeVideoId(href), "dQw4w9WgXcQ", href)
  }
  for (const href of [
    "https://www.youtube.com/watch?v=short",
    "https://www.youtube.com/watch?v=dQw4w9WgXcQx",
    "https://www.youtube.com/watch?v=dQw4w9WgXc%22",
    "https://www.youtube.com/channel/UC1234567890",
    "https://www.youtube.com/@someone",
    "https://youtube.com.attacker.example/watch?v=dQw4w9WgXcQ",
    "https://notyoutube.com/watch?v=dQw4w9WgXcQ",
    "https://www.youtube.com:8443/watch?v=dQw4w9WgXcQ",
    // The privacy-enhanced host serves embeds and nothing else.
    "https://www.youtube-nocookie.com/watch?v=dQw4w9WgXcQ",
    "https://youtube-nocookie.com.attacker.example/embed/dQw4w9WgXcQ",
    "https://user@youtu.be/dQw4w9WgXcQ",
    "javascript:alert('https://youtu.be/dQw4w9WgXcQ')",
    "youtu.be/dQw4w9WgXcQ",
  ]) {
    assert.equal(resolveCodevalancheStudioYouTubeVideoId(href), null, href)
  }
})

test("the YouTube thumbnail is a remote image like any other: it goes through the proxy", () => {
  assert.equal(
    buildCodevalancheStudioYouTubeThumbnailProxyUrl("dQw4w9WgXcQ"),
    proxied("https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg"),
  )
  assert.equal(buildCodevalancheStudioYouTubeThumbnailProxyUrl("../../x"), null)
})
