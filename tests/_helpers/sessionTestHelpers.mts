/**
 * Wave 0/PR-10 micro-cleanup: these helpers were extracted from the
 * route-level session tests that secured API and project
 * assistant routes. Keep this module narrow: add helpers here only when
 * multiple route tests need identical session/env/import-resolution setup.
 */
import fs from "node:fs"
import { registerHooks } from "node:module"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

import { CODEVALANCHE_SESSION_COOKIE_NAME } from "../../lib/codevalanche/session/sessionCookie.ts"
import { signCodevalancheSession } from "../../lib/codevalanche/session/sessionCrypto.ts"
import type { IdentityClaims } from "../../lib/codevalanche/session/sessionTypes.ts"

const ROOT = process.cwd()
const LOCAL_DEV_TEST_SESSION_SECRET = "codevalanche-local-dev-test-session-secret"

let repositoryImportResolutionRegistered = false

export function registerRepositoryImportResolution() {
  if (repositoryImportResolutionRegistered) {
    return
  }
  repositoryImportResolutionRegistered = true

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const resolvedRepositoryPath = resolveRepositorySpecifier(specifier, context.parentURL)
      if (resolvedRepositoryPath) {
        return nextResolve(pathToFileURL(resolvedRepositoryPath).href, context)
      }
      return nextResolve(specifier, context)
    },
  })
}

export async function withEnv<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const original = new Map<string, string | undefined>()
  for (const key of Object.keys(overrides)) {
    original.set(key, process.env[key])
    const value = overrides[key]
    if (value === undefined || value === "") {
      delete process.env[key]
    } else {
      process.env[key] = value
    }
  }

  try {
    return await run()
  } finally {
    for (const [key, value] of original) {
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
  }
}

export async function withLocalDevSession<T>(run: () => Promise<T>): Promise<T> {
  return withEnv({
    CODEVALANCHE_IDENTITY_ADAPTER: "local-dev",
    CODEVALANCHE_ALLOW_LOCAL_DEV_IDENTITY: "1",
    CODEVALANCHE_SESSION_SECRET: LOCAL_DEV_TEST_SESSION_SECRET,
    CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH: "",
    CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET: "",
  }, run)
}

export function buildLocalDevSessionClaims(
  overrides: Partial<IdentityClaims> = {},
): IdentityClaims {
  return {
    tenantId: "local-dev",
    userId: "local-user",
    email: "local-user@codevalanche.local",
    displayName: "Local Dev User",
    groups: ["owner", "tenant_admin"],
    provider: "local-dev",
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    source: "local-dev",
    sourceVersion: "test-signed-cookie",
    ...overrides,
  }
}

export async function buildLocalDevSessionCookieHeader(
  overrides: Partial<IdentityClaims> = {},
): Promise<string> {
  const token = await signCodevalancheSession(buildLocalDevSessionClaims(overrides))
  return `${CODEVALANCHE_SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`
}

export async function buildLocalDevSessionHeaders(
  overrides: Partial<IdentityClaims> = {},
): Promise<Record<string, string>> {
  return {
    cookie: await buildLocalDevSessionCookieHeader(overrides),
  }
}

export async function withHmacProxySession<T>(run: () => Promise<T>): Promise<T> {
  return withEnv({
    CODEVALANCHE_IDENTITY_ADAPTER: "hmac-proxy",
    CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH: "",
    CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET: "",
  }, run)
}

export function buildTrustedHeaders(input: {
  tenantId?: string
  userId?: string
  roles: string[]
  projectRoles?: Record<string, string[]>
}): Record<string, string> {
  return {
    "x-codevalanche-auth-verified": "1",
    "x-codevalanche-tenant-id": input.tenantId || "bank-a",
    "x-codevalanche-user-id": input.userId || "user-1",
    "x-codevalanche-roles": input.roles.join(","),
    "x-codevalanche-auth-provider": "enterprise-idp",
    "x-codevalanche-auth-expires-at": new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    "x-codevalanche-project-roles": JSON.stringify(input.projectRoles || {}),
  }
}

function resolveRepositorySpecifier(specifier: string, parentURL: string | undefined): string | null {
  if (specifier === "next/server") {
    return resolveNodeModuleFromWorkspaceAncestors("next/server.js")
  }

  if (specifier.startsWith("@/")) {
    return resolveExistingModulePath(path.resolve(ROOT, specifier.slice(2)))
  }

  if (
    (specifier.startsWith("./") || specifier.startsWith("../")) &&
    parentURL?.startsWith("file:") &&
    !path.extname(specifier)
  ) {
    const parentPath = fileURLToPath(parentURL)
    if (parentPath.includes(`${path.sep}node_modules${path.sep}`)) {
      return null
    }
    return resolveExistingModulePath(
      path.resolve(path.dirname(parentPath), specifier),
    )
  }

  return null
}

function resolveNodeModuleFromWorkspaceAncestors(relativePath: string): string | null {
  let directory = ROOT
  while (true) {
    const resolved = resolveExistingModulePath(path.join(directory, "node_modules", relativePath))
    if (resolved) return resolved
    const parent = path.dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
}

function resolveExistingModulePath(basePath: string): string | null {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.tsx`,
    path.join(basePath, "index.ts"),
    path.join(basePath, "index.tsx"),
  ]
  // A folder is not a module: components/ui/icons is a folder with an index since 26 Nov, and the bare path matched it first.
  const resolved = candidates.find((candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile())
  return resolved || null
}
