import path from "node:path"
import { readWindowsEnvValue } from "./codevalanche-desktop-build-env.mjs"

function readCargoEnvironment(env, name, platform) {
  return platform === "win32" ? readWindowsEnvValue(env, name) : env[name]
}

// Cargo resolves a relative CARGO_TARGET_DIR against the invocation's cwd.
// Standalone preparers keep their existing workspace-local default; the
// Windows build supplies an absolute shared directory to every child process.
export function resolveCodevalancheCargoTargetDirectory({ workspaceRoot, env = process.env, platform = process.platform }) {
  return path.resolve(workspaceRoot, readCargoEnvironment(env, "CARGO_TARGET_DIR", platform) || "target")
}

export function resolveCodevalancheCargoOutputDirectory({
  workspaceRoot,
  env = process.env,
  target = null,
  profile = "release",
  platform = process.platform,
}) {
  const targetDirectory = resolveCodevalancheCargoTargetDirectory({ workspaceRoot, env, platform })
  // An explicit --target takes precedence over CARGO_BUILD_TARGET. Keep the
  // target subdirectory even when it names the compiler's native host triple.
  const buildTarget = target || readCargoEnvironment(env, "CARGO_BUILD_TARGET", platform)
  return buildTarget
    ? path.join(targetDirectory, buildTarget, profile)
    : path.join(targetDirectory, profile)
}
