import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

import { buildCodevalanchePageFrameShellDocument } from "../../lib/desktop/codevalancheDesktopPageFrame.ts"
import {
  isCodevalancheWorkspaceClientReadablePath,
  isCodevalancheWorkspaceResourceId,
  isCodevalancheWorkspaceCredentialOrInternalPath,
} from "../../lib/codevalanche/workspace/workspacePathPolicyShared.ts"

const NAMES = ["app/[...slug]/page.tsx", "app/[[...path]]/route.ts", "notes..old.md", "..hidden/a.txt"]
const CLIMBS = [
  "..", "../x", "a/../b", "a\\..\\b", "..\\x", "a/..", "./../x", "a/.. /b", "a/...", "a/... /b", "%2e%2e/x", "a/%2E%2E/b",
]

test("two dots inside a name are only a name", () => {
  for (const name of NAMES) assert.equal(isCodevalancheWorkspaceClientReadablePath(name), true, name)
})

test("every spelling of the folder above stays refused", () => {
  for (const name of CLIMBS) assert.equal(isCodevalancheWorkspaceClientReadablePath(name), false, name)
  assert.equal(isCodevalancheWorkspaceResourceId("project-1"), true)
  assert.equal(isCodevalancheWorkspaceResourceId("a..b"), false)
})

test("a file of secrets is known by its name, however many dots follow", () => {
  for (const name of ["secret.env", "secrets.prod.json", "credentials.json", "secret..a", "secrets..", "a/Secret.txt"]) {
    assert.equal(isCodevalancheWorkspaceCredentialOrInternalPath(name), true, name)
  }
  for (const name of ["secret", "credentials.", "secretary.txt", "my.secret.txt", "secret-a.txt"]) {
    assert.equal(isCodevalancheWorkspaceCredentialOrInternalPath(name), false, name)
  }
  const cpu = process.cpuUsage()
  isCodevalancheWorkspaceCredentialOrInternalPath(`secret${".a".repeat(100_000)}\n`)
  isCodevalancheWorkspaceCredentialOrInternalPath(`secret${".".repeat(200_000)}`)
  assert.ok(process.cpuUsage(cpu).user < 1_000_000)
})

test("a page's opening is found the same way in the app, in its frame and in the export", () => {
  const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8")
  const [exported, frame] = ["lib/desktop/codevalanchePageTheme.ts", "desktop/native/rust/codevalanche-desktop-route-domains/src/desktop_page_frame.html"]
    .map(file => /prefix = \/(.+)\/iu?\.exec\(source\)/u.exec(read(file))?.[1])
  assert.ok(exported)
  assert.equal(frame, exported)
  assert.ok(buildCodevalanchePageFrameShellDocument().includes(exported))
  const opening = (page: string) => new RegExp(exported, "iu").exec(page)![0]
  for (const [page, start] of [
    ["<!-- a -- > b -->\n<!doctype html><html lang=\"en\"><head><title>", "<!-- a -- > b -->\n<!doctype html><html lang=\"en\"><head>"],
    ["<!----><!-- x --><p>", "<!----><!-- x -->"], ["<!-- open <html>", ""], ["<p><!-- a -->", ""],
  ]) assert.equal(opening(page!), start)
  const cpu = process.cpuUsage()
  opening("<!-- -->".repeat(25_000) + "<!--")
  opening("<!--" + "-".repeat(200_000))
  assert.equal(opening(`<!--${"a".repeat(2_000_000)}--><p>`).length, 2_000_007)
  assert.ok(process.cpuUsage(cpu).user < 2_000_000)
})
