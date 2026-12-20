import assert from "node:assert/strict"
import test from "node:test"

import {
  CODEVALANCHE_ENTERPRISE_AUTH_EXPIRES_AT_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_PROJECT_ROLES_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_ROLES_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER,
  CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER,
  assertCodevalancheEnterpriseAuthProductionConfig,
  createCodevalancheEnterpriseAuthSignature,
  sanitizeCodevalancheEnterpriseAuthRequestHeaders,
  verifyCodevalancheEnterpriseAuthHeaders,
  writeVerifiedCodevalancheEnterpriseAuthHeaders,
  type CodevalancheEnterpriseAuthSession,
} from "../../lib/codevalanche/workspace/workspaceEnterpriseAuth.ts"
import {
  getCurrentCodevalancheWorkspaceTenantContext,
  resolveCodevalancheWorkspaceTenantContext,
} from "../../lib/codevalanche/workspace/workspaceTenantContext.ts"

test("enterprise auth production guard is a no-op outside production", () => {
  assert.doesNotThrow(() =>
    assertCodevalancheEnterpriseAuthProductionConfig({
      nodeEnv: "development",
      requireEnterpriseAuth: "",
      headerSecret: "",
    }),
  )
  assert.doesNotThrow(() =>
    assertCodevalancheEnterpriseAuthProductionConfig({
      nodeEnv: "test",
      requireEnterpriseAuth: "1",
      headerSecret: "",
    }),
  )
})

test("enterprise auth production guard skips when hmac-proxy is not the active adapter", () => {
  // No explicit adapter and no legacy flag: hmac-proxy not active, no-op.
  assert.doesNotThrow(() =>
    assertCodevalancheEnterpriseAuthProductionConfig({
      nodeEnv: "production",
      requireEnterpriseAuth: "",
      headerSecret: "",
    }),
  )
  // Explicit enterprise-oidc adapter even without a secret: no-op for this guard.
  assert.doesNotThrow(() =>
    assertCodevalancheEnterpriseAuthProductionConfig({
      nodeEnv: "production",
      identityAdapter: "enterprise-oidc",
      requireEnterpriseAuth: "",
      headerSecret: "",
    }),
  )
  // Explicit local-dev adapter is also a no-op for this guard (covered by the
  // identity-adapter production guard instead).
  assert.doesNotThrow(() =>
    assertCodevalancheEnterpriseAuthProductionConfig({
      nodeEnv: "production",
      identityAdapter: "local-dev",
      requireEnterpriseAuth: "",
      headerSecret: "",
    }),
  )
})

test("enterprise auth production guard fails loud when hmac-proxy is active and the secret is missing", () => {
  // Legacy backward-compat path: CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH=1 with no
  // explicit adapter is still treated as hmac-proxy and requires the secret.
  assert.throws(
    () =>
      assertCodevalancheEnterpriseAuthProductionConfig({
        nodeEnv: "production",
        requireEnterpriseAuth: "1",
        headerSecret: " ",
      }),
    /CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET is required in production for the hmac-proxy adapter/,
  )
  // Explicit hmac-proxy adapter without the legacy flag must still require the secret.
  assert.throws(
    () =>
      assertCodevalancheEnterpriseAuthProductionConfig({
        nodeEnv: "production",
        identityAdapter: "hmac-proxy",
        requireEnterpriseAuth: "",
        headerSecret: "",
      }),
    /CODEVALANCHE_ENTERPRISE_AUTH_HEADER_SECRET is required in production for the hmac-proxy adapter/,
  )
})

test("enterprise auth production guard passes when hmac-proxy is active and the secret is set", () => {
  // Legacy path: CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH=1 + secret set.
  assert.doesNotThrow(() =>
    assertCodevalancheEnterpriseAuthProductionConfig({
      nodeEnv: "production",
      requireEnterpriseAuth: "1",
      headerSecret: "codevalanche-enterprise-auth-secret",
    }),
  )
  // Explicit adapter is sufficient on its own; the legacy flag is no longer required.
  assert.doesNotThrow(() =>
    assertCodevalancheEnterpriseAuthProductionConfig({
      nodeEnv: "production",
      identityAdapter: "hmac-proxy",
      requireEnterpriseAuth: "",
      headerSecret: "codevalanche-enterprise-auth-secret",
    }),
  )
})

test("enterprise auth accepts only signed, unexpired tenant sessions", async () => {
  const secret = "codevalanche-enterprise-auth-secret"
  const now = new Date("2026-04-25T10:00:00.000Z")
  const session: CodevalancheEnterpriseAuthSession = {
    tenantId: "bank-tenant",
    userId: "bank-user",
    roles: ["owner", "tenant_operator"],
    provider: "forgerock",
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
  }
  const signature = await createCodevalancheEnterpriseAuthSignature(session, secret)
  const headers = buildEnterpriseAuthHeaders(session, signature)

  const verified = await verifyCodevalancheEnterpriseAuthHeaders(headers, { secret, now })
  assert.equal(verified.status, "pass")
  assert.deepEqual(verified.session, session)

  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER, "sha256=0".padEnd(71, "0"))
  const invalid = await verifyCodevalancheEnterpriseAuthHeaders(headers, { secret, now })
  assert.equal(invalid.status, "blocked")
  assert.ok(invalid.blockingReasons.some((reason) => /signature is invalid/i.test(reason)))
})

test("enterprise auth signature covers project roles", async () => {
  const secret = "codevalanche-enterprise-auth-secret"
  const now = new Date("2026-04-25T10:00:00.000Z")
  const session: CodevalancheEnterpriseAuthSession = {
    tenantId: "bank-tenant",
    userId: "bank-user",
    roles: ["owner"],
    projectRoles: { project_a: ["viewer"] },
    provider: "forgerock",
    expiresAt: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
  }
  const signature = await createCodevalancheEnterpriseAuthSignature(session, secret)
  const headers = buildEnterpriseAuthHeaders(session, signature)

  const verified = await verifyCodevalancheEnterpriseAuthHeaders(headers, { secret, now })
  assert.equal(verified.status, "pass")
  assert.deepEqual(verified.session?.projectRoles, { project_a: ["viewer"] })

  headers.set(CODEVALANCHE_ENTERPRISE_AUTH_PROJECT_ROLES_HEADER, JSON.stringify({ project_a: ["admin"] }))
  const forged = await verifyCodevalancheEnterpriseAuthHeaders(headers, { secret, now })
  assert.equal(forged.status, "blocked")
  assert.ok(forged.blockingReasons.some((reason) => /signature is invalid/i.test(reason)))
})

test("enterprise auth blocks expired or overlong tenant sessions", async () => {
  const secret = "codevalanche-enterprise-auth-secret"
  const now = new Date("2026-04-25T10:00:00.000Z")
  const expiredSession: CodevalancheEnterpriseAuthSession = {
    tenantId: "bank-tenant",
    userId: "bank-user",
    roles: ["owner"],
    provider: "entra",
    expiresAt: new Date(now.getTime() - 1000).toISOString(),
  }
  const expiredHeaders = buildEnterpriseAuthHeaders(
    expiredSession,
    await createCodevalancheEnterpriseAuthSignature(expiredSession, secret),
  )
  const expired = await verifyCodevalancheEnterpriseAuthHeaders(expiredHeaders, { secret, now })
  assert.equal(expired.status, "blocked")
  assert.ok(expired.blockingReasons.some((reason) => /expired/i.test(reason)))

  const longSession: CodevalancheEnterpriseAuthSession = {
    ...expiredSession,
    expiresAt: new Date(now.getTime() + 48 * 60 * 60 * 1000).toISOString(),
  }
  const longHeaders = buildEnterpriseAuthHeaders(
    longSession,
    await createCodevalancheEnterpriseAuthSignature(longSession, secret),
  )
  const tooLong = await verifyCodevalancheEnterpriseAuthHeaders(longHeaders, { secret, now })
  assert.equal(tooLong.status, "blocked")
  assert.ok(tooLong.blockingReasons.some((reason) => /maximum/i.test(reason)))
})

test("enterprise auth requires explicit roles and provider instead of defaulting privileges", async () => {
  const secret = "codevalanche-enterprise-auth-secret"
  const now = new Date("2026-04-25T10:00:00.000Z")
  const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString()
  const headersWithoutRoles = new Headers({
    [CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER]: "bank-tenant",
    [CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER]: "bank-user",
    [CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER]: "forgerock",
    [CODEVALANCHE_ENTERPRISE_AUTH_EXPIRES_AT_HEADER]: expiresAt,
    [CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER]: "sha256=0".padEnd(71, "0"),
  })
  const missingRoles = await verifyCodevalancheEnterpriseAuthHeaders(headersWithoutRoles, { secret, now })
  assert.equal(missingRoles.status, "blocked")
  assert.equal(missingRoles.session, null)
  assert.ok(missingRoles.blockingReasons.some((reason) => /headers are incomplete/i.test(reason)))

  const headersWithoutProvider = new Headers({
    [CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER]: "bank-tenant",
    [CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER]: "bank-user",
    [CODEVALANCHE_ENTERPRISE_AUTH_ROLES_HEADER]: "tenant_operator",
    [CODEVALANCHE_ENTERPRISE_AUTH_EXPIRES_AT_HEADER]: expiresAt,
    [CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER]: "sha256=0".padEnd(71, "0"),
  })
  const missingProvider = await verifyCodevalancheEnterpriseAuthHeaders(headersWithoutProvider, { secret, now })
  assert.equal(missingProvider.status, "blocked")
  assert.equal(missingProvider.session, null)
  assert.ok(missingProvider.blockingReasons.some((reason) => /headers are incomplete/i.test(reason)))
})

test("tenant context requires middleware-verified enterprise session before local fallback", async () => {
  const previousRequired = process.env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH
  process.env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH = "1"

  try {
    assert.throws(
      () => getCurrentCodevalancheWorkspaceTenantContext(),
      /tenant context is missing/i,
    )
    assert.throws(
      () => resolveCodevalancheWorkspaceTenantContext(new Request("http://codevalanche.local", {
        headers: new Headers({
          [CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER]: "bank-tenant",
          [CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER]: "bank-user",
        }),
      })),
      /tenant session was not verified/i,
    )

    const session: CodevalancheEnterpriseAuthSession = {
      tenantId: "bank-tenant",
      userId: "bank-user",
      roles: ["tenant_operator"],
      provider: "forgerock",
      expiresAt: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
    }
    const headers = sanitizeCodevalancheEnterpriseAuthRequestHeaders(new Headers())
    writeVerifiedCodevalancheEnterpriseAuthHeaders(headers, session)
    const tenantContext = resolveCodevalancheWorkspaceTenantContext(
      new Request("http://codevalanche.local", { headers }),
    )

    assert.equal(tenantContext.tenantId, "bank-tenant")
    assert.equal(tenantContext.userId, "bank-user")
    assert.deepEqual(tenantContext.roles, ["tenant_operator"])
    assert.equal(tenantContext.authProvider, "forgerock")
  } finally {
    if (previousRequired === undefined) {
      delete process.env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH
    } else {
      process.env.CODEVALANCHE_REQUIRE_ENTERPRISE_AUTH = previousRequired
    }
  }
})

test("enterprise auth sanitization drops spoofed verified marker but preserves signature for route verification", async () => {
  const headers = new Headers({
    [CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER]: "1",
    [CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER]: "sha256=0".padEnd(71, "0"),
  })
  const sanitized = sanitizeCodevalancheEnterpriseAuthRequestHeaders(headers)

  assert.equal(sanitized.has(CODEVALANCHE_ENTERPRISE_AUTH_VERIFIED_HEADER), false)
  assert.equal(sanitized.get(CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER), "sha256=0".padEnd(71, "0"))
})

function buildEnterpriseAuthHeaders(
  session: CodevalancheEnterpriseAuthSession,
  signature: string,
) {
  const headers = new Headers({
    [CODEVALANCHE_ENTERPRISE_AUTH_TENANT_HEADER]: session.tenantId,
    [CODEVALANCHE_ENTERPRISE_AUTH_USER_HEADER]: session.userId,
    [CODEVALANCHE_ENTERPRISE_AUTH_ROLES_HEADER]: session.roles.join(","),
    [CODEVALANCHE_ENTERPRISE_AUTH_PROVIDER_HEADER]: session.provider,
    [CODEVALANCHE_ENTERPRISE_AUTH_EXPIRES_AT_HEADER]: session.expiresAt,
    [CODEVALANCHE_ENTERPRISE_AUTH_SIGNATURE_HEADER]: `sha256=${signature}`,
  })
  if (session.projectRoles) {
    headers.set(CODEVALANCHE_ENTERPRISE_AUTH_PROJECT_ROLES_HEADER, JSON.stringify(session.projectRoles))
  }
  return headers
}
