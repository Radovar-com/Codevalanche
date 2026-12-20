import assert from "node:assert/strict"
import os from "node:os"
import path from "node:path"
import test from "node:test"

import {
  classifyWorkspaceCommandRisk,
  findBlockedWorkspaceCommandReason,
} from "../../lib/codevalanche/workspace/workspaceCommandRunner.ts"

const workspaceRoot = path.join(os.tmpdir(), "codevalanche-workspace-denylist")

test("workspace command denylist blocks PowerShell recursive force delete bypasses", () => {
  const blockedCommands = [
    String.raw`Remove-Item -Recurse -Force C:\Windows`,
    String.raw`ri -Recurse -Force C:\Windows\System32`,
    String.raw`rm -Recurse -Force C:\Windows`,
    String.raw`rm -rf C:\Windows`,
    String.raw`rm -rf "C:\Windows"`,
    String.raw`rm   -rf   C:\Windows`,
    String.raw`Rm -Rf C:\Windows`,
    String.raw`REMOVE-ITEM -Recurse -Force "C:\Windows"`,
    String.raw`Remove-Item -Path:C:\Windows -Recurse -Force`,
    String.raw`Remove-Item -LiteralPath:C:\Windows -Recurse -Force`,
    String.raw`Remove-Item -Literal-Path=C:\Windows -Recurse -Force`,
    String.raw`rm -rf C:\Users\dev\Desktop`,
    String.raw`rm -rf \server\share`,
    String.raw`Remove-Item -Recurse -Force \server\share`,
    String.raw`rm -rf ~/Documents`,
    String.raw`rm -rf %USERPROFILE%\Desktop`,
    String.raw`rm -rf $HOME\Documents`,
    String.raw`rm -rf $env:USERPROFILE\Desktop`,
    String.raw`Remove-Item -Recurse -Force .`,
    String.raw`rd C:\Windows /s /q`,
    String.raw`del C:\Windows\System32 /f /s /q`,
  ]

  for (const command of blockedCommands) {
    assert.notEqual(findBlockedWorkspaceCommandReason(command, { workspaceRoot }), null, command)
  }
})

test("workspace command denylist blocks recursive delete targets that leave workspace", () => {
  const blockedCommands = [
    String.raw`Remove-Item ..\outside -Recurse -Force`,
    String.raw`rm -rf ../outside`,
  ]

  for (const command of blockedCommands) {
    assert.notEqual(findBlockedWorkspaceCommandReason(command, {
      cwd: workspaceRoot,
      workspaceRoot,
    }), null, command)
  }
})

test("workspace command denylist does not block legitimate dev commands", () => {
  const allowedCommands = [
    "npm install",
    "npm run build",
    "pnpm test",
    "npx tsc",
    "node build.js",
    'git commit -m "x"',
    "git status",
    "git push",
    "Remove-Item ./dist -Recurse -Force",
    "Remove-Item -Path ./dist -Recurse -Force",
    "rm -rf ./node_modules",
    "rmdir /s /q ./dist",
  ]

  for (const command of allowedCommands) {
    assert.equal(findBlockedWorkspaceCommandReason(command, {
      cwd: workspaceRoot,
      workspaceRoot,
    }), null, command)
  }
})

test("workspace command safety requires approval for destructive targets it cannot classify", () => {
  for (const command of [
    "Remove-Item $target -Recurse -Force",
    "rm -rf $unknownTarget",
    "Remove-Item * -Recurse -Force",
  ]) {
    assert.equal(classifyWorkspaceCommandRisk(command, {
      cwd: workspaceRoot,
      workspaceRoot,
    }).risk, "approval_required", command)
    assert.equal(findBlockedWorkspaceCommandReason(command, {
      cwd: workspaceRoot,
      workspaceRoot,
    }), null, command)
  }
})

test("workspace command classifier never allows dynamic PowerShell destructive forms", () => {
  const commands = [
    "$cmd='Remove-Item'; & $cmd -Recurse C:\\",
    "& ('Remove-'+'Item') C:\\",
    "powershell -EncodedCommand UgBlAG0AbwB2AGUALQBJAHQAZQBtACAAQwA6AFwA",
    "`Remove-Item` C:\\",
  ]

  for (const command of commands) {
    assert.notEqual(
      classifyWorkspaceCommandRisk(command, { cwd: workspaceRoot, workspaceRoot }).risk,
      "allow",
      command,
    )
  }
})

test("delete target analysis resolves traversal against the supplied cwd", () => {
  const deepCwd = path.join(workspaceRoot, "deep")
  assert.equal(
    classifyWorkspaceCommandRisk("Remove-Item ..\\sibling -Recurse", {
      cwd: deepCwd,
      workspaceRoot,
    }).risk,
    "allow",
  )
  assert.equal(
    classifyWorkspaceCommandRisk("Remove-Item ..\\..\\outside -Recurse", {
      cwd: deepCwd,
      workspaceRoot,
    }).risk,
    "blocked",
  )
})
