import assert from "node:assert/strict"
import test from "node:test"

import { classifyCodevalancheDesktopCommand } from "../../lib/codevalanche/workspace/workspaceCommandPolicy.ts"

test("codevalanche desktop command policy requires approval for arbitrary inline code and shell launchers", () => {
  const riskyCommands = [
    `node -e "require('fs').rmSync('C:/Windows',{recursive:true})"`,
    `node-e "require('fs').rmSync('C:/Windows',{recursive:true})"`,
    `python -c "import shutil; shutil.rmtree('C:/Windows')"`,
    `python-c "import shutil; shutil.rmtree('C:/Windows')"`,
    `powershell -Command "Remove-Item C:\\Windows -Recurse -Force"`,
    `powershell-command "Remove-Item C:\\Windows -Recurse -Force"`,
    `pwsh -c "rm -rf /"`,
    `cmd /c "rmdir /s /q C:\\Windows"`,
    `gci C:\\ -Recurse | Remove-Item -Force`,
    `deno eval "console.log(1)"`,
    `bun -e "console.log(1)"`,
    `REMOVE-ITEM -Path:C:\\Windows -Recurse -Force`,
    `Rm   -Rf   "C:\\Windows"`,
  ]

  for (const command of riskyCommands) {
    const decision = classifyCodevalancheDesktopCommand(command)
    assert.notEqual(decision.risk, "allow", command)
  }
})

test("codevalanche desktop command policy keeps normal development commands allowed", () => {
  const allowedCommands = [
    "node ./scripts/build.js",
    "node --version",
    "npm run build",
    "npx tsc",
    "pnpm test",
    "git status",
    `git commit -m "x"`,
    "Remove-Item ./dist -Recurse -Force",
    "rm -rf ./node_modules",
    "chmod +x ./scripts/run-campaign.sh",
    "dd if=./fixtures/input.bin of=./artifacts/output.bin bs=4k",
    "$report = Get-Content ./report.json; Write-Output $report",
  ]

  for (const command of allowedCommands) {
    const decision = classifyCodevalancheDesktopCommand(command)
    assert.equal(decision.risk, "allow", command)
  }
})

test("codevalanche desktop command policy blocks destructive shell evasions and raw-device commands", () => {
  const blockedCommands = [
    "$(rm -rf /)",
    "`rm -rf /`",
    "eval 'rm -rf /'",
    "dd if=/dev/zero of=/dev/sda",
    "chmod 777 /",
    "mkfs.ext4 /dev/sda1",
  ]

  for (const command of blockedCommands) {
    const decision = classifyCodevalancheDesktopCommand(command)
    assert.equal(decision.risk, "blocked", command)
  }
})

test("codevalanche desktop command policy does not auto-allow benign command substitution", () => {
  const decision = classifyCodevalancheDesktopCommand("echo $(git rev-parse --short HEAD)")

  assert.equal(decision.risk, "approval_required")
})

test("codevalanche desktop command policy requires approval for unsafe filesystem mutations", () => {
  const riskyCommands = [
    `echo hi > C:\\Users\\dev\\Desktop\\proof.txt`,
    `echo hi >> %USERPROFILE%\\proof.txt`,
    `Move-Item ./dist C:\\Windows\\Temp\\dist`,
    `Remove-Item $HOME\\Documents -Force`,
    `rename-item ./dist ..\\dist-old`,
  ]

  for (const command of riskyCommands) {
    const decision = classifyCodevalancheDesktopCommand(command)
    assert.notEqual(decision.risk, "allow", command)
  }
})
