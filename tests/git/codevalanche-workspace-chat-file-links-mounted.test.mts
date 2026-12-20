import "../_helpers/codevalancheTestSandboxIsolate.mts"
import "../_helpers/r08-module-loader/register.mts"
import assert from "node:assert/strict"
import test from "node:test"
import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
const { AssistantMessageBody } = await import("../../app/studio/_components/CodevalancheStudioChatMessageBody.tsx")

function href(markdown: string, workspaceRoot: string | null = "C:/Work/project") {
  const html = renderToStaticMarkup(React.createElement(AssistantMessageBody, {
    messageId: "fixture-message", body: markdown, workspaceId: "fixture-workspace", conversationId: "fixture-chat",
    workspaceRoot, statusPresentation: { status: null },
  } as never))
  const anchor = html.match(/<a [^>]*>/u)?.[0]
  assert.ok(anchor, html)
  const value = /\shref="([^"]*)"/u.exec(anchor)?.[1] ?? null
  return { anchor, value }
}

test("control: relative files retain the selected workspace and conversation, and web links stay external", () => {
  assert.equal(href("[a](src/a.ts)").value, "/studio?workspaceId=fixture-workspace&amp;conversationId=fixture-chat&amp;path=src%2Fa.ts&amp;tab=code")
  const external = href("[web](https://example.invalid/doc)")
  assert.equal(external.value, "https://example.invalid/doc")
  assert.match(external.anchor, /target="_blank"/u)
})

for (const path of ["C:/Work/project/src/a.ts:12", "/c:/work/PROJECT/src/a.ts:12:3", "file:///C:/Work/project/src/a.ts", "vscode://file/C:/Work/project/src/a.ts"]) {
  test(`the real Markdown renderer opens an in-project file in the existing editor: ${path}`, () => {
    assert.equal(href(`[a](${path})`).value, "/studio?workspaceId=fixture-workspace&amp;conversationId=fixture-chat&amp;path=src%2Fa.ts&amp;tab=code")
  })
}

test("an absolute POSIX file in the selected project uses its relative editor path", () => {
  assert.equal(href("[a](/home/fixture/project/src/a.ts:2)", "/home/fixture/project").value,
    "/studio?workspaceId=fixture-workspace&amp;conversationId=fixture-chat&amp;path=src%2Fa.ts&amp;tab=code")
})

test("literal percent signs and encoded Unicode filename characters keep the selected file", () => {
  assert.equal(href("[a](C:/Work/project/src/100%value.ts)").value,
    "/studio?workspaceId=fixture-workspace&amp;conversationId=fixture-chat&amp;path=src%2F100%25value.ts&amp;tab=code")
  assert.equal(href("[a](file:///C:/Work/project/src/%C3%A9%23x.ts)").value,
    "/studio?workspaceId=fixture-workspace&amp;conversationId=fixture-chat&amp;path=src%2F%C3%A9%23x.ts&amp;tab=code")
  const external = href("[web](//example.invalid/doc)")
  assert.equal(external.value, "//example.invalid/doc")
  assert.match(external.anchor, /target="_blank"/u)
})

test("opening a top-level filename with a leading space does not select its sibling", () => {
  assert.equal(href("[a](file:///C:/Work/project/%20a.ts)").value,
    "/studio?workspaceId=fixture-workspace&amp;conversationId=fixture-chat&amp;path=%20a.ts&amp;tab=code")
})

for (const path of ["C:/Other/a.ts", "/c:/Work/project/../outside.ts", "file:///C:/Other/a.ts", "/not-an-app-route/a.ts", "javascript:alert(1)"]) {
  test(`a link outside the selected project never navigates the app or an OS handler: ${path}`, () => {
    const link = href(`[a](${path})`)
    assert.equal(link.value, null)
    assert.match(link.anchor, /aria-disabled="true"/u)
  })
}

test("an unknown workspace root keeps absolute file links inert without an empty href", () => {
  const link = href("[a](file:///C:/Work/project/src/a.ts)", null)
  assert.equal(link.value, null)
  assert.match(link.anchor, /aria-disabled="true"/u)
})
