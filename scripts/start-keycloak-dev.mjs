// Codevalanche — local Keycloak starter for POSIX hosts, and the single entrypoint
// on every host.
//
// scripts/start-keycloak-dev.ps1 is PowerShell, so the local Accounts stack —
// the only way to exercise a real login — could not be started from macOS or
// Linux at all. This is that half.
//
// WINDOWS IS DELEGATED, NOT REIMPLEMENTED. The PowerShell starter puts the
// wrapper and every Keycloak descendant into a Job Object with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so a force-stopped wrapper takes its
// cmd/java descendants with it. Node's `spawn` has no equivalent: `detached` is
// a process-GROUP flag with no Windows meaning here, and a kc.bat spawned from
// here would leave an orphaned JVM holding port 8443 that the next start could
// not attribute to anything. An earlier revision of this file claimed the Job
// Object in a comment while doing exactly that — the claim was in the prose and
// nowhere in the code. So on Windows this script execs the PowerShell starter
// and that script remains the authority: one Windows policy, in one place.
//
// Everything below the delegation is therefore POSIX-only by construction.
//
// Like the PowerShell original, this starts an ALREADY-PROVISIONED stack and
// downloads nothing.

import { spawn, spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { fileURLToPath, pathToFileURL } from "node:url"

const repoRoot = fileURLToPath(new URL("..", import.meta.url))

/**
 * How this host starts Keycloak, as a value a test can read.
 *
 * The Windows branch is the point: it must resolve to the PowerShell starter,
 * never to a direct kc.bat launch, because the Job Object lives there. Keeping
 * the decision in a pure function is what lets a test prove the Windows path
 * cannot bypass it without standing up a Keycloak.
 */
export function resolveCodevalancheKeycloakLaunchPlan(input = {}) {
  const platform = input.platform ?? process.platform
  const root = input.repoRoot ?? repoRoot
  if (platform === "win32") {
    return Object.freeze({
      kind: "windows-powershell-delegate",
      command: "powershell.exe",
      args: Object.freeze([
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        path.join(root, "scripts", "start-keycloak-dev.ps1"),
      ]),
      // Stated so a reader does not have to infer it from the absence of code.
      containment: "job-object-in-powershell-starter",
      reason: "the Job Object with KILL_ON_JOB_CLOSE lives in the PowerShell starter",
    })
  }
  return Object.freeze({
    kind: "posix-process-group",
    launcher: path.join(String(input.keycloakHome ?? ""), "bin", "kc.sh"),
    containment: "detached-process-group",
    reason: "POSIX has no Job Object; the child leads a process group the wrapper kills",
  })
}

function blocked(message, hint) {
  console.log(`BLOCKED: ${message}`)
  if (hint) console.log(hint)
  process.exit(1)
}

function startCodevalancheKeycloakDev() {
  // --- Windows: hand over before any check below, so there is exactly one
  // Windows policy and it is the one that owns the Job Object. Duplicating the
  // guards here would create a second place for them to drift.
  if (process.platform === "win32") {
    const plan = resolveCodevalancheKeycloakLaunchPlan({ platform: "win32", repoRoot })
    console.log(`Windows: delegating to ${path.basename(plan.args[plan.args.length - 1])} (${plan.reason}).`)
    const delegated = spawnSync(plan.command, [...plan.args], {
      cwd: repoRoot,
      env: process.env,
      stdio: "inherit",
    })
    if (delegated.error) blocked(`could not start the PowerShell starter: ${delegated.error.message}`)
    process.exit(delegated.status ?? 1)
  }

  // --- Java ----------------------------------------------------------------
  // Keycloak 26.7 requires Java 21 or newer.
  const javaProbe = spawnSync("java", ["--version"], { encoding: "utf8" })
  if (javaProbe.error || javaProbe.status !== 0) {
    blocked("Java was not found on PATH.", "Install a Java 21+ runtime, or point JAVA_HOME/PATH at one.")
  }
  const javaVersionLine = String(javaProbe.stdout || javaProbe.stderr || "").split(/\r?\n/u)[0]
  const javaMajor = javaVersionLine.match(/(?:openjdk|java)\s+(\d+)/iu)
  if (!javaMajor) blocked(`could not determine the Java version: ${javaVersionLine}`)
  if (Number(javaMajor[1]) < 21) blocked("Keycloak 26.7 requires Java 21 or newer.")

  // --- Keycloak home -------------------------------------------------------
  const keycloakHome = String(process.env.KEYCLOAK_HOME || "").trim()
  const plan = resolveCodevalancheKeycloakLaunchPlan({ platform: process.platform, keycloakHome, repoRoot })
  if (!keycloakHome || !fs.existsSync(plan.launcher)) {
    blocked("KEYCLOAK_HOME is unset or bin/kc.sh is missing.", "Provision the Keycloak distribution first.")
  }

  // --- TLS -----------------------------------------------------------------
  const tlsCert = String(process.env.CODEVALANCHE_DEV_TLS_CERT_FILE || "")
  const tlsKey = String(process.env.CODEVALANCHE_DEV_TLS_KEY_FILE || "")
  if (!tlsCert || !fs.existsSync(tlsCert)) {
    blocked("CODEVALANCHE_DEV_TLS_CERT_FILE does not name a certificate PEM file.")
  }
  if (!tlsKey || !fs.existsSync(tlsKey)) {
    blocked("CODEVALANCHE_DEV_TLS_KEY_FILE does not name a private-key PEM file.")
  }
  // Keycloak's picocli layer treats backslashes as escapes, so forward slashes
  // are what it is given. On POSIX this is already the separator.
  const tlsCertCli = path.resolve(tlsCert).split(path.sep).join("/")
  const tlsKeyCli = path.resolve(tlsKey).split(path.sep).join("/")

  // --- Base URL ------------------------------------------------------------
  const keycloakBaseUrl = String(
    process.env.CODEVALANCHE_DEV_KEYCLOAK_BASE_URL || "https://localhost:8443",
  ).replace(/\/+$/u, "")
  let keycloakUri
  try {
    keycloakUri = new URL(keycloakBaseUrl)
  } catch {
    blocked("CODEVALANCHE_DEV_KEYCLOAK_BASE_URL is not a valid absolute URI.")
  }
  if (keycloakUri.protocol !== "https:") blocked("the Keycloak base URL must use HTTPS.")
  if (keycloakUri.pathname !== "/") blocked("the Keycloak base URL must be an origin without a path.")

  // --- Database ------------------------------------------------------------
  // Keycloak is deliberately not allowed to fall back to its dev-file database:
  // a login proven against an ephemeral store proves nothing about persistence.
  for (const name of ["KC_DB_URL", "KC_DB_USERNAME", "KC_DB_PASSWORD"]) {
    if (!String(process.env[name] || "").trim()) {
      blocked(
        `${name} is required for persistent Keycloak storage.`,
        "Keycloak is intentionally not allowed to fall back to its dev-file database.",
      )
    }
  }
  if (/codevalanche_accounts/u.test(String(process.env.KC_DB_URL))) {
    blocked("Keycloak must use its own PostgreSQL cluster/database.")
  }

  const bootstrapUser = String(process.env.KC_BOOTSTRAP_ADMIN_USERNAME || "").trim()
  const bootstrapPass = String(process.env.KC_BOOTSTRAP_ADMIN_PASSWORD || "").trim()
  if (Boolean(bootstrapUser) !== Boolean(bootstrapPass)) {
    blocked("bootstrap-admin username and password must be supplied together.")
  }

  // --- Stage the repository's realm, theme, blacklists and providers --------
  const stageFile = (source, destination) => {
    fs.mkdirSync(path.dirname(destination), { recursive: true })
    fs.copyFileSync(source, destination)
  }

  const realmSource = path.join(repoRoot, "infra", "keycloak", "codevalanche-realm.json")
  if (!fs.existsSync(realmSource)) blocked(`realm file not found at ${realmSource}`)
  stageFile(realmSource, path.join(keycloakHome, "data", "import", "codevalanche-realm.json"))

  // The theme is copied from the checkout every start so the deployed login page
  // cannot drift from the repository.
  const themeSource = path.join(repoRoot, "infra", "keycloak", "themes", "codevalanche")
  if (!fs.existsSync(themeSource)) blocked(`Codevalanche login theme not found at ${themeSource}`)
  const themeDestination = path.join(keycloakHome, "themes", "codevalanche")
  fs.rmSync(themeDestination, { recursive: true, force: true })
  fs.cpSync(themeSource, themeDestination, { recursive: true })

  // Keycloak keys gzip variants of theme resources by a version segment that is
  // stable across restarts, so a stale cache would keep serving the OLD css/js
  // to every gzip-capable client even after the theme above was restaged.
  fs.rmSync(path.join(keycloakHome, "data", "tmp", "kc-gzip-cache"), { recursive: true, force: true })
  console.log("Codevalanche login theme staged into KEYCLOAK_HOME/themes.")

  const blacklistSource = path.join(repoRoot, "infra", "keycloak", "password-blacklists")
  if (fs.existsSync(blacklistSource)) {
    const files = fs.readdirSync(blacklistSource).filter((f) => f.endsWith(".txt"))
    for (const file of files) {
      stageFile(path.join(blacklistSource, file), path.join(keycloakHome, "data", "password-blacklists", file))
    }
    if (files.length > 0) console.log(`Staged ${files.length} password blacklist file(s).`)
  }

  // Only jars the operator committed or placed here are staged; nothing is fetched.
  const providerSource = path.join(repoRoot, "infra", "keycloak", "providers")
  if (fs.existsSync(providerSource)) {
    const jars = fs.readdirSync(providerSource).filter((f) => f.endsWith(".jar"))
    for (const jar of jars) {
      stageFile(path.join(providerSource, jar), path.join(keycloakHome, "providers", jar))
    }
    if (jars.length > 0) console.log(`Staged ${jars.length} provider SPI jar(s).`)
  }

  // --- Environment the realm template reads --------------------------------
  const childEnv = { ...process.env }
  childEnv.KC_DB = "postgres"
  childEnv.CODEVALANCHE_DEV_SMTP_HOST = childEnv.CODEVALANCHE_DEV_SMTP_HOST || "127.0.0.1"
  childEnv.CODEVALANCHE_DEV_SMTP_PORT = childEnv.CODEVALANCHE_DEV_SMTP_PORT || "1025"
  childEnv.KC_HEALTH_ENABLED = "true"
  childEnv.KC_HTTP_ENABLED = "false"

  for (const broker of ["GOOGLE", "GITHUB"]) {
    const id = childEnv[`CODEVALANCHE_DEV_${broker}_IDP_CLIENT_ID`]
    const secret = childEnv[`CODEVALANCHE_DEV_${broker}_IDP_CLIENT_SECRET`]
    const enabled = Boolean(id && secret)
    childEnv[`CODEVALANCHE_DEV_${broker}_IDP_ENABLED`] = enabled ? "true" : "false"
    if (!enabled) {
      childEnv[`CODEVALANCHE_DEV_${broker}_IDP_CLIENT_ID`] = ""
      childEnv[`CODEVALANCHE_DEV_${broker}_IDP_CLIENT_SECRET`] = ""
    }
    console.log(
      `${broker[0]}${broker.slice(1).toLowerCase()} brokering: `
        + `${enabled ? "enabled" : "disabled (credentials are not configured)"}.`,
    )
  }

  if (!/-DCoreEnvironmentBean\.socketProcessIdPort=\d+/u.test(String(childEnv.JAVA_OPTS_APPEND || ""))) {
    blocked("Narayana process-id must use a pinned loopback listener.")
  }

  // --- Start ---------------------------------------------------------------
  const issuer = `${keycloakBaseUrl}/realms/creator`
  console.log("Realm staged as codevalanche-realm.json.")
  console.log(`Starting Keycloak at ${keycloakBaseUrl} (issuer: ${issuer})...`)
  console.log("Existing realms are not overwritten by --import-realm.")

  const child = spawn(plan.launcher, [
    "start",
    "--import-realm",
    "--cache=local",
    "--http-enabled=false",
    "--http-host=127.0.0.1",
    "--http-management-host=127.0.0.1",
    `--https-port=${keycloakUri.port}`,
    `--https-certificate-file=${tlsCertCli}`,
    `--https-certificate-key-file=${tlsKeyCli}`,
    `--hostname=${keycloakBaseUrl}`,
  ], {
    cwd: keycloakHome,
    env: childEnv,
    stdio: "inherit",
    // The POSIX half of containment: the child leads its own process group and
    // the handlers below kill the GROUP. Windows never reaches this line.
    detached: true,
  })

  if (typeof child.pid === "number") {
    const killGroup = (signal) => {
      try {
        process.kill(-child.pid, signal)
      } catch {
        // Already gone: the group died with the child, which is the desired end state.
      }
    }
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
      process.on(signal, () => {
        killGroup(signal)
        process.exit(signal === "SIGINT" ? 130 : 143)
      })
    }
    process.on("exit", () => killGroup("SIGTERM"))
  }

  child.on("exit", (code, signal) => {
    if (signal) process.exit(signal === "SIGINT" ? 130 : 143)
    process.exit(code ?? 0)
  })
}

const isMain = typeof process.argv[1] === "string"
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url
if (isMain) startCodevalancheKeycloakDev()
