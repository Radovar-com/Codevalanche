import assert from "node:assert/strict"
import test from "node:test"

import {
  extractWorkspaceRecursiveDeleteTargets,
} from "../lib/codevalanche/workspace/workspaceCommandDenylist.ts"

/**
 * THE PARSE, on its own and on every platform: which paths a recursive delete is
 * about to descend into. A launch-site reparse-point scan can only check the
 * trees this returns, so all three syntaxes are pinned here.
 */
test("the recursive-delete parse covers all three syntaxes, their aliases, and multiple targets", () => {
  const cases: readonly (readonly [string, readonly string[]])[] = [
    // POSIX
    ["rm -rf ./node_modules", ["./node_modules"]],
    ["rm -r ./node_modules", ["./node_modules"]],
    ["rm -fr ./node_modules/", ["./node_modules/"]],
    ["rm --recursive --force ./build", ["./build"]],
    ["rm -rf ./dist ./node_modules/", ["./dist", "./node_modules/"]],
    // PowerShell, including the aliases that share the cmdlet
    ["Remove-Item ./dist -Recurse -Force", ["./dist"]],
    ["Remove-Item -Path ./Dist -Recurse", ["./Dist"]],
    ["Remove-Item -LiteralPath:./Dist -Recurse", ["./Dist"]],
    ["ri -Recurse -Force ./node_modules/", ["./node_modules/"]],
    ["rm -Recurse -Force ./node_modules/*", ["./node_modules/*"]],
    ["del -Recurse ./out", ["./out"]],
    // cmd
    ["rmdir /s /q ./dist", ["./dist"]],
    ["rd /s /q node_modules\\", ["node_modules\\"]],
    ["del /s /q .\\out", [".\\out"]],
    // More than one delete on a line, separated however the shell allows
    ["Remove-Item ./dist -Recurse -Force; rm -rf ./node_modules/", ["./dist", "./node_modules/"]],
    ["rmdir /s /q dist && rd /s /q node_modules", ["dist", "node_modules"]],
    // Case survives the parse: the target is handed to a filesystem, not compared
    ["rm -rf ./Node_Modules/", ["./Node_Modules/"]],
    // NOT recursive: nothing to walk into, so nothing to scan
    ["Remove-Item ./dist -Force", []],
    ["rm ./stale.log", []],
    ["del /q ./out.txt", []],
    ["npm run build", []],
  ]

  for (const [command, expected] of cases) {
    assert.deepEqual(extractWorkspaceRecursiveDeleteTargets(command), expected, command)
  }
})
