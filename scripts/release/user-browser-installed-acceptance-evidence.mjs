import { createHash } from "node:crypto"
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs"
import path from "node:path"

export const CODEVALANCHE_USER_BROWSER_INSTALLED_ACCEPTANCE_SCHEMA =
  "codevalanche.desktop.user-browser-installed-acceptance@2"

const SHA256 = /^[a-f0-9]{64}$/u
const SHA512_BASE64 = /^[A-Za-z0-9+/]{86}==$/u
const COMMIT = /^[a-f0-9]{40}$/u
const BRIDGE_METHODS = Object.freeze([
  "createTab",
  "navigateTab",
  "setTabBounds",
  "setTabVisibility",
  "closeTab",
  "onUserBrowserEvent",
])

export function readStableContainedFile(repoRoot, candidate, input = {}) {
  const deps = {
    closeSync,
    fstatSync,
    lstatSync,
    openSync,
    readFileSync,
    realpathSync: realpathSync.native,
    ...input,
  }
  let descriptor = null
  try {
    if (typeof candidate !== "string" || !path.isAbsolute(candidate)) {
      return stableReadError("evidence_path_invalid")
    }
    const lexicalRoot = path.resolve(repoRoot)
    const lexicalPath = path.resolve(candidate)
    if (!insideOrEqual(lexicalRoot, lexicalPath)) return stableReadError("evidence_path_outside_repository")
    if (!hasOnlyPhysicalAncestors(lexicalRoot, lexicalPath, deps.lstatSync)) {
      return stableReadError("evidence_link_or_reparse_forbidden")
    }
    const beforePath = deps.lstatSync(lexicalPath)
    if (beforePath.isSymbolicLink() || !beforePath.isFile()) {
      return stableReadError("evidence_link_or_reparse_forbidden")
    }
    const physicalRoot = deps.realpathSync(lexicalRoot)
    const physicalPath = deps.realpathSync(lexicalPath)
    if (!insideOrEqual(physicalRoot, physicalPath)) {
      return stableReadError("evidence_physical_path_outside_repository")
    }
    descriptor = deps.openSync(lexicalPath, "r")
    const before = deps.fstatSync(descriptor)
    if (!before.isFile()) return stableReadError("evidence_descriptor_not_file")
    if (!sameFileIdentity(beforePath, before)) {
      return stableReadError("evidence_path_descriptor_identity_mismatch")
    }
    const bytes = deps.readFileSync(descriptor)
    const after = deps.fstatSync(descriptor)
    if (!sameFileIdentity(before, after) || before.size !== bytes.length) {
      return stableReadError("evidence_file_changed_during_read")
    }
    const afterPath = deps.lstatSync(lexicalPath)
    if (afterPath.isSymbolicLink() || !afterPath.isFile()) {
      return stableReadError("evidence_link_or_reparse_forbidden")
    }
    if (!hasOnlyPhysicalAncestors(lexicalRoot, lexicalPath, deps.lstatSync)) {
      return stableReadError("evidence_link_or_reparse_forbidden")
    }
    if (!sameFileIdentity(beforePath, afterPath) || deps.realpathSync(lexicalPath) !== physicalPath) {
      return stableReadError("evidence_path_changed_during_read")
    }
    return { ok: true, path: lexicalPath, physicalPath, bytes, error: null }
  } catch (error) {
    return stableReadError(`evidence_read_failed:${String(error?.code || "unknown")}`)
  } finally {
    if (descriptor !== null) {
      try { deps.closeSync(descriptor) } catch { /* descriptor cleanup cannot make unsafe bytes valid */ }
    }
  }
}

export function verifyCodevalancheUserBrowserInstalledAcceptance(receipt, input = {}) {
  const errors = []
  const repoRoot = path.resolve(String(input.repoRoot || "."))
  const expectedSourceCommit = String(input.expectedSourceCommit || "")
  const deps = { readFileSync, ...input.deps }
  const fail = (code) => errors.push(code)
  const validatedPaths = {}

  if (!isRecord(receipt) || !exactKeys(receipt, [
    "artifact",
    "cleanup",
    "containment",
    "controller",
    "generatedAt",
    "integrity",
    "isolation",
    "lifecycleEvents",
    "navigation",
    "ok",
    "platform",
    "processCensus",
    "protectedProcessMonitor",
    "schema",
    "server",
    "sourceCommit",
  ])) {
    fail("user_browser_receipt_closed_schema_invalid")
    return result(errors)
  }
  if (receipt.schema !== CODEVALANCHE_USER_BROWSER_INSTALLED_ACCEPTANCE_SCHEMA) {
    fail("user_browser_receipt_closed_schema_invalid")
  }
  if (receipt.platform !== "win32" || receipt.ok !== true) {
    fail("user_browser_installed_acceptance_not_green")
  }
  if (!COMMIT.test(receipt.sourceCommit) || receipt.sourceCommit !== expectedSourceCommit) {
    fail("user_browser_commit_mismatch")
  }

  const integrity = receipt.integrity
  if (!isRecord(integrity) || !exactKeys(integrity, [
    "artifactReceiptSha256",
    "artifactSha256",
    "buildReceiptSha256",
    "cleanupCompletedAt",
    "evidenceWrittenAt",
    "installedBuildInfoSha256",
    "observationStartedAt",
    "producer",
    "runtimeCompletedAt",
    "schema",
  ])) {
    fail("user_browser_integrity_invalid")
  } else {
    if (
      integrity.schema !== "codevalanche.desktop.user-browser-installed-integrity@1"
      || integrity.producer !== "tests/updates/codevalanche-user-browser-installed-acceptance.test.mts"
      || ![integrity.artifactReceiptSha256, integrity.artifactSha256,
        integrity.buildReceiptSha256, integrity.installedBuildInfoSha256].every((value) => SHA256.test(value))
    ) fail("user_browser_integrity_invalid")
    const times = [
      integrity.observationStartedAt,
      integrity.runtimeCompletedAt,
      integrity.cleanupCompletedAt,
      integrity.evidenceWrittenAt,
    ].map(canonicalTime)
    if (
      times.some((value) => value === null)
      || times.some((value, index) => index > 0 && value < times[index - 1])
      || receipt.generatedAt !== integrity.evidenceWrittenAt
    ) fail("user_browser_evidence_order_invalid")
  }

  const artifact = receipt.artifact
  let artifactCurrent = false
  let buildReceipt = null
  let artifactReceipt = null
  if (!isRecord(artifact) || !exactKeys(artifact, [
    "artifactReceipt",
    "buildReceipt",
    "fileName",
    "installedBuildInfo",
    "installedMain",
    "path",
    "sha256",
    "sha512",
    "sizeBytes",
  ])) {
    fail("user_browser_artifact_binding_invalid")
  } else {
    const installerRead = readStableContainedFile(repoRoot, artifact.path, deps)
    const installerPath = installerRead.path
    if (!installerRead.ok) {
      fail(`user_browser_artifact_descriptor_invalid:${installerRead.error}`)
    } else if (artifact.fileName !== path.basename(installerPath)) {
      fail("user_browser_installer_artifact_unavailable")
    } else {
      validatedPaths.artifactPath = installerPath
      const bytes = installerRead.bytes
      const sizeMatches = artifact.sizeBytes === bytes.length
      const sha256Matches = SHA256.test(artifact.sha256) && digest(bytes, "sha256", "hex") === artifact.sha256
      const sha512Matches = SHA512_BASE64.test(artifact.sha512)
        && digest(bytes, "sha512", "base64") === artifact.sha512
      if (!sizeMatches) fail("user_browser_installer_size_mismatch")
      if (!sha256Matches) fail("user_browser_installer_hash_mismatch")
      if (!sha512Matches) fail("user_browser_installer_sha512_mismatch")
      artifactCurrent = sizeMatches && sha256Matches && sha512Matches
    }
    if (
      !isRecord(integrity)
      || integrity.artifactSha256 !== artifact.sha256
      || !verifyEvidenceReference(artifact.buildReceipt, integrity?.buildReceiptSha256)
      || !verifyEvidenceReference(artifact.artifactReceipt, integrity?.artifactReceiptSha256)
    ) fail("user_browser_integrity_cross_binding_invalid")

    buildReceipt = readBoundJson(
      repoRoot,
      artifact.buildReceipt,
      deps,
      fail,
      "user_browser_build_receipt",
      (filePath) => { validatedPaths.buildReceiptPath = filePath },
    )
    artifactReceipt = readBoundJson(
      repoRoot,
      artifact.artifactReceipt,
      deps,
      fail,
      "user_browser_artifact_receipt",
      (filePath) => { validatedPaths.artifactReceiptPath = filePath },
    )
    validateBuildReceipt(buildReceipt, artifact, receipt.sourceCommit, fail)
    validateArtifactReceipt(artifactReceipt, artifact, fail)
    validateInstalledBuildInfo(artifact.installedBuildInfo, artifact, buildReceipt, receipt.sourceCommit, integrity, fail)
    validateInstalledMain(artifact.installedMain, artifact, fail)
  }

  const containment = receipt.containment
  if (!validateContainment(containment, fail)) {
    // validateContainment reports exact codes.
  }
  const controller = receipt.controller
  const navigation = receipt.navigation
  const isolation = receipt.isolation
  const processCensus = receipt.processCensus
  const protectedProcessMonitor = receipt.protectedProcessMonitor
  const server = receipt.server
  const cleanup = receipt.cleanup
  const lifecycleEvents = receipt.lifecycleEvents

  const controllerValid = validateController(controller, fail)
  const navigationValid = validateNavigation(navigation, server, fail)
  const isolationValid = validateIsolation(isolation, containment, fail)
  const processValid = validateProcessCensus(processCensus, containment, isolation, cleanup, fail)
  const serverValid = validateServer(server, fail)
  const lifecycleValid = validateLifecycle(lifecycleEvents, controller, navigation, isolation, fail)
  const cleanupValid = validateCleanup(cleanup, containment, processCensus, fail)
  const monitorValid = validateProtectedProcessMonitor(
    protectedProcessMonitor,
    containment,
    processCensus,
    fail,
  )
  const chronologyValid = validateChronology(receipt, fail)

  const available = errors.length === 0
    && artifactCurrent
    && controllerValid
    && navigationValid
    && isolationValid
    && processValid
    && serverValid
    && lifecycleValid
    && cleanupValid
    && monitorValid
    && chronologyValid
  return result(errors, available, validatedPaths)
}

function validateBuildReceipt(value, artifact, sourceCommit, fail) {
  if (!isRecord(value) || !exactKeys(value, [
    "buildLabel", "channel", "commit", "generatedAt", "installIdentity", "installer",
    "installerHooks", "installerSources", "nsisExtraction", "nsisTemplate", "omittedPayload", "payloadProfile",
    "productionIdentityInRehearsal", "rehearsal", "releaseBindable", "schema", "shell",
    "tauriCli", "tools", "unpackedBytes", "unpackedFileCount", "unpackedRoot", "version",
  ])) {
    fail("user_browser_build_receipt_schema_invalid")
    return
  }
  if (
    value.schema !== "codevalanche.desktop.tauri-build-receipt@1"
    || value.shell !== "tauri"
    || value.payloadProfile !== "full"
    || !Array.isArray(value.omittedPayload)
    || value.omittedPayload.length !== 0
    || value.installIdentity !== "rehearsal"
    || value.productionIdentityInRehearsal !== false
    || value.rehearsal !== true
    || value.releaseBindable !== false
    || value.commit !== null
  ) fail("user_browser_build_receipt_identity_invalid")
  if (!isRecord(value.installer) || !exactKeys(value.installer, ["fileName", "path", "sha512", "sizeBytes"])) {
    fail("user_browser_build_receipt_installer_invalid")
  } else if (
    !pathsEqual(value.installer.path, artifact.path)
    || value.installer.fileName !== artifact.fileName
    || value.installer.sizeBytes !== artifact.sizeBytes
    || value.installer.sha512 !== artifact.sha512
  ) fail("user_browser_build_receipt_installer_invalid")
  if (!COMMIT.test(sourceCommit)) fail("user_browser_commit_mismatch")
}

function validateArtifactReceipt(value, artifact, fail) {
  if (!isRecord(value)) {
    fail("user_browser_artifact_receipt_schema_invalid")
    return
  }
  const installer = value.size?.installer
  if (
    value.schema !== "codevalanche.desktop.tauri-artifact-receipt@1"
    || value.ok !== true
    || value.mode !== "verify"
    || value.payloadProfile !== "full"
    || !Array.isArray(value.omittedPayload)
    || value.omittedPayload.length !== 0
    || value.releaseBindable !== false
    || value.buildInfo?.present !== true
    || value.scan?.truncated !== false
    || value.residue?.count !== 0
    || value.forbidden?.count !== 0
    || !isRecord(installer)
    || !pathsEqual(installer.path, artifact.path)
    || installer.fileName !== artifact.fileName
    || installer.sizeBytes !== artifact.sizeBytes
    || installer.sha256 !== artifact.sha256
    || installer.sha512 !== artifact.sha512
  ) fail("user_browser_artifact_receipt_binding_invalid")
}

function validateInstalledBuildInfo(value, artifact, buildReceipt, sourceCommit, integrity, fail) {
  if (!isRecord(value) || !exactKeys(value, [
    "artifactVersion", "buildLabel", "channel", "commit", "relativePath", "sha256",
    "source", "version",
  ])) {
    fail("user_browser_installed_build_info_invalid")
    return
  }
  if (
    value.relativePath !== "resources/build-info/creator-desktop-build-info.json"
    || !SHA256.test(value.sha256)
    || value.sha256 !== integrity?.installedBuildInfoSha256
    || value.commit !== sourceCommit
    || value.version !== buildReceipt?.version
    || value.buildLabel !== buildReceipt?.buildLabel
    || value.artifactVersion !== `${value.version}-${value.buildLabel}`
    || value.channel !== buildReceipt?.channel
    || value.source !== "local-build"
  ) fail("user_browser_installed_build_info_invalid")
}

function validateInstalledMain(value, artifact, fail) {
  if (!isRecord(value) || !exactKeys(value, ["relativePath", "sha256", "sizeBytes"])) {
    fail("user_browser_installed_main_invalid")
    return
  }
  if (
    value.relativePath !== "Codevalanche.exe"
    || !Number.isSafeInteger(value.sizeBytes)
    || value.sizeBytes <= 0
    || !SHA256.test(value.sha256)
    || value.sizeBytes >= artifact.sizeBytes
  ) fail("user_browser_installed_main_invalid")
}

function validateContainment(value, fail) {
  if (!isRecord(value) || !exactKeys(value, [
    "appDataRoot", "fixtureReferencesRealRoots", "installRoot", "installRootRemoved",
    "ownerRoot", "ownerRootRemoved", "productionInstallSnapshotAfter",
    "productionInstallSnapshotBefore", "productionProfileSnapshotAfter",
    "productionProfileSnapshotBefore", "productionUninstallDigestAfter",
    "productionUninstallDigestBefore", "profileRoot", "profileRootRemoved",
    "realInstallRoot", "realUserDataRoot", "rehearsalEntryAbsentAfter",
    "rehearsalEntryAbsentBefore", "scenarioRoot", "userDataRoot",
  ])) {
    fail("user_browser_containment_invalid")
    return false
  }
  const roots = [value.ownerRoot, value.scenarioRoot, value.installRoot, value.profileRoot,
    value.appDataRoot, value.userDataRoot, value.realInstallRoot, value.realUserDataRoot]
  if (!roots.every((candidate) => typeof candidate === "string" && path.isAbsolute(candidate))) {
    fail("user_browser_containment_invalid")
    return false
  }
  const owned = path.basename(value.ownerRoot).startsWith("cv-ub-")
    && strictlyInside(value.ownerRoot, value.scenarioRoot)
    && strictlyInside(value.scenarioRoot, value.installRoot)
    && strictlyInside(value.scenarioRoot, value.profileRoot)
    && strictlyInside(value.profileRoot, value.appDataRoot)
    && strictlyInside(value.appDataRoot, value.userDataRoot)
    && !pathsOverlap(value.ownerRoot, value.realInstallRoot)
    && !pathsOverlap(value.ownerRoot, value.realUserDataRoot)
  if (!owned) fail("user_browser_containment_invalid")
  if (
    value.rehearsalEntryAbsentBefore !== true
    || value.rehearsalEntryAbsentAfter !== true
    || value.ownerRootRemoved !== true
    || value.installRootRemoved !== true
    || value.profileRootRemoved !== true
    || value.fixtureReferencesRealRoots !== false
  ) fail("user_browser_cleanup_containment_invalid")
  if (
    !SHA256.test(value.productionUninstallDigestBefore)
    || value.productionUninstallDigestAfter !== value.productionUninstallDigestBefore
    || !validSnapshot(value.productionInstallSnapshotBefore)
    || !validSnapshot(value.productionInstallSnapshotAfter)
    || !validSnapshot(value.productionProfileSnapshotBefore)
    || !validSnapshot(value.productionProfileSnapshotAfter)
    || canonical(value.productionInstallSnapshotBefore) !== canonical(value.productionInstallSnapshotAfter)
    || canonical(value.productionProfileSnapshotBefore) !== canonical(value.productionProfileSnapshotAfter)
  ) fail("user_browser_production_state_changed")
  return owned
}

function validateController(value, fail) {
  const valid = isRecord(value) && exactKeys(value, [
    "bridgeMethods", "closeResult", "createResult", "duplicateCloseResult", "navigateResult",
    "tabA", "tabB",
  ])
    && canonical(value.bridgeMethods) === canonical(BRIDGE_METHODS)
    && value.createResult?.ok === true && exactKeys(value.createResult, ["ok"])
    && value.navigateResult?.ok === true && exactKeys(value.navigateResult, ["ok"])
    && value.closeResult?.ok === true && exactKeys(value.closeResult, ["ok"])
    && value.duplicateCloseResult?.ok === false
    && value.duplicateCloseResult?.error === "user_browser_tab_not_found"
    && exactKeys(value.duplicateCloseResult, ["error", "ok"])
    && validId(value.tabA) && validId(value.tabB) && value.tabA !== value.tabB
  if (!valid) fail("user_browser_controller_unverified")
  return valid
}

function validateNavigation(value, server, fail) {
  const valid = isRecord(value) && exactKeys(value, ["initialUrl", "navigatedUrl", "popupUrl", "unsafeUrl"])
    && [value.initialUrl, value.navigatedUrl, value.popupUrl].every((candidate) => httpUrl(candidate))
    && value.initialUrl.startsWith(`${server?.origin}/`)
    && value.navigatedUrl.startsWith(`${server?.origin}/`)
    && value.popupUrl.startsWith(`${server?.origin}/`)
    && typeof value.unsafeUrl === "string" && value.unsafeUrl.startsWith("mailto:")
  if (!valid) fail("user_browser_navigation_unverified")
  return valid
}

function validateIsolation(value, containment, fail) {
  const workspaces = value?.workspaces
  const valid = isRecord(value) && exactKeys(value, ["distinct", "workspaces"])
    && value.distinct === true
    && Array.isArray(workspaces) && workspaces.length === 2
    && workspaces.every((workspace) => isRecord(workspace) && exactKeys(workspace, [
      "dataDirectory", "digest", "hostPid", "processes", "tabId", "workspaceId",
    ]) && validId(workspace.workspaceId) && validId(workspace.tabId)
      && /^[a-f0-9]{16}$/u.test(workspace.digest)
      && positiveInteger(workspace.hostPid)
      && Array.isArray(workspace.processes) && workspace.processes.length > 0
      && workspace.processes.every((record) => validProcessRecord(record)
        && record.name.toLowerCase() === "msedgewebview2.exe"
        && record.role === "webview2"
        && String(record.commandLine || "").toLowerCase().includes(String(workspace.dataDirectory).toLowerCase())
        && hasAncestor(record, workspace.processes, workspace.hostPid))
      && strictlyInside(containment?.userDataRoot || "", workspace.dataDirectory)
      && path.basename(workspace.dataDirectory) === "EBWebView")
    && workspaces[0].digest !== workspaces[1].digest
    && !pathsEqual(workspaces[0].dataDirectory, workspaces[1].dataDirectory)
  if (!valid) {
    fail("user_browser_isolation_unverified")
    fail("user_browser_workspace_process_invalid")
  }
  return valid
}

function validateProcessCensus(value, containment, isolation, cleanup, fail) {
  if (!isRecord(value) || !exactKeys(value, ["after", "afterForceClose", "beforeForceClose", "initial", "preInstall"])) {
    fail("user_browser_process_census_invalid")
    return false
  }
  const endpointValid = [value.initial, value.preInstall, value.after].every((snapshot) => isRecord(snapshot)
    && exactKeys(snapshot, ["capturedAt", "globalWebView2Pids", "protectedCodevalanchePids"])
    && canonicalTime(snapshot.capturedAt) !== null
    && Array.isArray(snapshot.globalWebView2Pids) && snapshot.globalWebView2Pids.every(positiveInteger)
    && Array.isArray(snapshot.protectedCodevalanchePids) && snapshot.protectedCodevalanchePids.length === 0)
  const beforeForce = value.beforeForceClose
  const afterForce = value.afterForceClose
  const records = beforeForce?.attributable
  let valid = endpointValid
    && isRecord(beforeForce) && exactKeys(beforeForce, ["attributable", "capturedAt", "rootPid"])
    && canonicalTime(beforeForce.capturedAt) !== null && positiveInteger(beforeForce.rootPid)
    && Array.isArray(records) && records.length > 0
    && isRecord(afterForce) && exactKeys(afterForce, ["attributable", "capturedAt"])
    && canonicalTime(afterForce.capturedAt) !== null
    && Array.isArray(afterForce.attributable) && afterForce.attributable.length === 0
  const pids = new Set()
  if (Array.isArray(records)) {
    for (const record of records) {
      if (!validProcessRecord(record) || pids.has(record.pid)) valid = false
      else pids.add(record.pid)
    }
    const root = records.find((record) => record.pid === beforeForce.rootPid)
    if (!root || root.role !== "app" || !strictlyInside(containment?.installRoot || "", root.executablePath || "")) {
      valid = false
    }
    for (const record of records) {
      if (record.pid === beforeForce.rootPid) continue
      if (!hasAncestor(record, records, beforeForce.rootPid)
        && !String(record.commandLine || "").toLowerCase().includes(String(containment?.userDataRoot || "").toLowerCase())) {
        valid = false
      }
    }
    const forbidden = [containment?.realInstallRoot, containment?.realUserDataRoot]
      .filter(Boolean).map((rootPath) => String(rootPath).toLowerCase())
    if (records.some((record) => forbidden.some((rootPath) =>
      `${record.executablePath || ""}\n${record.commandLine || ""}`.toLowerCase().includes(rootPath)))) valid = false
    const forbiddenWorkspaceRoots = [containment?.realInstallRoot, containment?.realUserDataRoot]
      .filter(Boolean).map((rootPath) => String(rootPath).toLowerCase())
    for (const workspace of isolation?.workspaces || []) {
      if (workspace.processes?.some((record) => forbiddenWorkspaceRoots.some((rootPath) =>
        `${record.executablePath || ""}\n${record.commandLine || ""}`.toLowerCase().includes(rootPath)))) valid = false
    }
    if (canonical([...pids].sort((a, b) => a - b))
      !== canonical([...(cleanup?.forceClose?.targetedPids || [])].sort((a, b) => a - b))) valid = false
  }
  if (!valid) fail("user_browser_process_census_invalid")
  return valid
}

function validateServer(value, fail) {
  const reports = value?.reports
  const valid = isRecord(value) && exactKeys(value, [
    "origin", "permissionOutcome", "popupRequestCount", "reports", "requestPaths",
    "unsafeNavigationAttempted",
  ])
    && httpOrigin(value.origin)
    && value.permissionOutcome === "denied"
    && value.popupRequestCount === 0
    && value.unsafeNavigationAttempted === true
    && Array.isArray(value.requestPaths)
    && value.requestPaths.some((entry) => String(entry).startsWith("/child?"))
    && value.requestPaths.some((entry) => String(entry).startsWith("/navigated?"))
    && value.requestPaths.some((entry) => String(entry).startsWith("/force-close?"))
    && value.requestPaths.filter((entry) => entry === "/report").length >= 2
    && !value.requestPaths.includes("/popup")
    && isRecord(reports) && exactKeys(reports, ["iframe", "navigated", "top"])
    && validIpcContext(reports.top) && validIpcContext(reports.iframe)
    && validIpcContext(reports.navigated)
  if (!valid) fail("user_browser_server_observations_invalid")
  return valid
}

function validateLifecycle(events, controller, navigation, isolation, fail) {
  let valid = Array.isArray(events) && events.length >= 12 && events.every((entry) => (
    isRecord(entry)
    && exactKeys(entry, ["event", "observedAt"])
    && canonicalTime(entry.observedAt) !== null
    && validLifecycleEvent(entry.event)
  ))
  const rawEvents = Array.isArray(events) ? events.map((entry) => entry.event) : []
  const workspaceA = isolation?.workspaces?.[0]
  const workspaceB = isolation?.workspaces?.[1]
  const required = [
    (event) => event.type === "created" && event.tabId === controller?.tabA && event.workspaceDigest === workspaceA?.digest,
    (event) => event.type === "loadStarted" && event.tabId === controller?.tabA && event.url === navigation?.initialUrl,
    (event) => event.type === "permissionDenied" && event.tabId === controller?.tabA,
    (event) => event.type === "loadFinished" && event.tabId === controller?.tabA && event.url === navigation?.initialUrl,
    (event) => event.type === "popupDenied" && event.tabId === controller?.tabA && event.url === navigation?.popupUrl,
    (event) => event.type === "openUrlRequested" && event.tabId === controller?.tabA && event.url === navigation?.popupUrl,
    (event) => event.type === "navigationDenied" && event.tabId === controller?.tabA && event.url === navigation?.unsafeUrl,
    (event) => event.type === "loadStarted" && event.tabId === controller?.tabA && event.url === navigation?.navigatedUrl,
    (event) => event.type === "loadFinished" && event.tabId === controller?.tabA && event.url === navigation?.navigatedUrl,
    (event) => event.type === "closed" && event.tabId === controller?.tabA,
    (event) => event.type === "created" && event.tabId === controller?.tabB && event.workspaceDigest === workspaceB?.digest,
  ]
  let cursor = 0
  for (const predicate of required) {
    const index = rawEvents.findIndex((event, candidateIndex) => candidateIndex >= cursor && predicate(event))
    if (index < 0) valid = false
    else cursor = index + 1
  }
  if (!valid) fail("user_browser_lifecycle_causality_invalid")
  return valid
}

function validateCleanup(value, containment, processCensus, fail) {
  const forceClose = value?.forceClose
  const uninstall = value?.uninstall
  const valid = isRecord(value) && exactKeys(value, ["cleanupErrors", "forceClose", "uninstall"])
    && Array.isArray(value.cleanupErrors) && value.cleanupErrors.length === 0
    && isRecord(forceClose) && exactKeys(forceClose, ["remainingPids", "rootPid", "targetedPids"])
    && forceClose.rootPid === processCensus?.beforeForceClose?.rootPid
    && Array.isArray(forceClose.targetedPids) && forceClose.targetedPids.length > 0
    && forceClose.targetedPids.every(positiveInteger)
    && Array.isArray(forceClose.remainingPids) && forceClose.remainingPids.length === 0
    && isRecord(uninstall) && exactKeys(uninstall, [
      "exitCode", "mainRemoved", "rehearsalEntryRemoved", "resourcesRemoved",
    ])
    && uninstall.exitCode === 0 && uninstall.mainRemoved === true
    && uninstall.resourcesRemoved === true && uninstall.rehearsalEntryRemoved === true
    && containment?.ownerRootRemoved === true
  if (!valid) fail("user_browser_cleanup_unverified")
  return valid
}

function validateProtectedProcessMonitor(value, containment, processCensus, fail) {
  let valid = isRecord(value) && exactKeys(value, [
    "events", "firstSampleAt", "lastSampleAt", "logSha256", "maxGapMs", "mechanism",
    "readyAt", "sampleCount", "sampleIntervalMs", "samples", "startedAt", "stoppedAt",
  ])
    && value.mechanism === "Process.GetProcessesByName@25ms"
    && SHA256.test(value.logSha256)
    && canonicalTime(value.startedAt) !== null
    && canonicalTime(value.readyAt) !== null
    && canonicalTime(value.firstSampleAt) !== null
    && canonicalTime(value.lastSampleAt) !== null
    && canonicalTime(value.stoppedAt) !== null
    && value.sampleIntervalMs === 25
    && Number.isSafeInteger(value.sampleCount) && value.sampleCount >= 2
    && Number.isFinite(value.maxGapMs) && value.maxGapMs >= 0 && value.maxGapMs <= 300
    && Array.isArray(value.samples)
    && Array.isArray(value.events)
  const sampleTimes = Array.isArray(value?.samples)
    ? value.samples.map((sample) => canonicalTime(sample))
    : []
  const sampleGaps = sampleTimes.slice(1).map((sample, index) => sample - sampleTimes[index])
  const recomputedMaxGapMs = sampleGaps.length > 0 ? Math.max(...sampleGaps) : Number.POSITIVE_INFINITY
  const samplesValid = sampleTimes.length >= 2
    && sampleTimes.every((sample) => sample !== null)
    && sampleGaps.every((gap) => Number.isFinite(gap) && gap > 0 && gap <= 300)
    && value.sampleCount === sampleTimes.length
    && canonicalTime(value.firstSampleAt) === sampleTimes[0]
    && canonicalTime(value.lastSampleAt) === sampleTimes.at(-1)
    && value.maxGapMs === recomputedMaxGapMs
  if (!samplesValid) valid = false
  let observedOwnedRoot = false
  if (Array.isArray(value?.events)) {
    for (const event of value.events) {
      const eventValid = isRecord(event) && exactKeys(event, [
        "commandLine", "executablePath", "inspectionError", "inspectionStatus", "observedAt",
        "processId", "processName",
      ]) && canonicalTime(event.observedAt) !== null && positiveInteger(event.processId)
        && event.processName === "Codevalanche.exe"
        && ["ok", "unavailable"].includes(event.inspectionStatus)
        && (event.inspectionError === null || typeof event.inspectionError === "string")
        && (event.executablePath === null || typeof event.executablePath === "string")
        && (event.commandLine === null || typeof event.commandLine === "string")
      if (!eventValid) valid = false
      if (event.processName === "Codevalanche.exe") {
        const inspectable = event.inspectionStatus === "ok"
          && event.inspectionError === null
          && typeof event.executablePath === "string" && event.executablePath.length > 0
          && typeof event.commandLine === "string" && event.commandLine.length > 0
        if (!inspectable) {
          valid = false
          fail("protected_codevalanche_uninspectable_during_acceptance")
        }
        const owned = insideOrEqual(containment?.installRoot || "", event.executablePath || "")
          && String(event.commandLine || "").toLowerCase()
            .includes(String(containment?.installRoot || "").toLowerCase())
          && event.processId === processCensus?.beforeForceClose?.rootPid
        if (owned && inspectable) observedOwnedRoot = true
        else {
          valid = false
          fail("protected_codevalanche_started_during_acceptance")
        }
      }
    }
  }
  if (isRecord(value) && Array.isArray(value.samples) && Array.isArray(value.events)) {
    const canonicalLog = [
      ...value.samples.map((observedAt) => canonical({ kind: "sample", observedAt })),
      ...value.events.map((event) => canonical({ kind: "event", ...event })),
    ].join("\n") + "\n"
    if (digest(Buffer.from(canonicalLog, "utf8"), "sha256", "hex") !== value.logSha256) valid = false
  }
  if (!observedOwnedRoot) valid = false
  if (!valid) fail("user_browser_protected_process_monitor_invalid")
  return valid
}

function validateChronology(receipt, fail) {
  const time = (value) => canonicalTime(value)
  const start = time(receipt.integrity?.observationStartedAt)
  const initial = time(receipt.processCensus?.initial?.capturedAt)
  const monitorStarted = time(receipt.protectedProcessMonitor?.startedAt)
  const monitorReady = time(receipt.protectedProcessMonitor?.readyAt)
  const firstSample = time(receipt.protectedProcessMonitor?.firstSampleAt)
  const preInstall = time(receipt.processCensus?.preInstall?.capturedAt)
  const beforeForce = time(receipt.processCensus?.beforeForceClose?.capturedAt)
  const afterForce = time(receipt.processCensus?.afterForceClose?.capturedAt)
  const runtimeCompleted = time(receipt.integrity?.runtimeCompletedAt)
  const after = time(receipt.processCensus?.after?.capturedAt)
  const lastSample = time(receipt.protectedProcessMonitor?.lastSampleAt)
  const monitorStopped = time(receipt.protectedProcessMonitor?.stoppedAt)
  const cleanupCompleted = time(receipt.integrity?.cleanupCompletedAt)
  const evidenceWritten = time(receipt.integrity?.evidenceWrittenAt)
  const fixed = [start, initial, monitorStarted, monitorReady, firstSample, preInstall,
    beforeForce, afterForce, runtimeCompleted, after, lastSample, monitorStopped,
    cleanupCompleted, evidenceWritten]
  let valid = fixed.every((value) => value !== null)
    && fixed.every((value, index) => index === 0 || value >= fixed[index - 1])

  const workspaceTimes = (receipt.isolation?.workspaces || [])
    .flatMap((workspace) => (workspace.processes || []).map((record) => time(record.observedAt)))
  const lifecycleTimes = (receipt.lifecycleEvents || []).map((entry) => time(entry.observedAt))
  const monitorEventTimes = (receipt.protectedProcessMonitor?.events || []).map((event) => time(event.observedAt))
  for (const times of [workspaceTimes, lifecycleTimes, monitorEventTimes]) {
    if (times.some((value) => value === null)) valid = false
    if (times.some((value, index) => index > 0 && value < times[index - 1])) valid = false
  }
  for (const observed of [...workspaceTimes, ...lifecycleTimes]) {
    if (observed < preInstall || observed > beforeForce) valid = false
  }
  for (const observed of monitorEventTimes) {
    if (observed < monitorReady || observed > monitorStopped) valid = false
  }
  if ([...fixed, ...workspaceTimes, ...lifecycleTimes, ...monitorEventTimes]
    .some((observed) => observed > evidenceWritten)) valid = false
  if (!valid) fail("user_browser_chronology_invalid")
  return valid
}

function validLifecycleEvent(event) {
  if (!isRecord(event) || typeof event.type !== "string" || !validId(event.tabId)) return false
  if (event.type === "created") return exactKeys(event, ["tabId", "type", "workspaceDigest"])
    && /^[a-f0-9]{16}$/u.test(event.workspaceDigest)
  if (["loadStarted", "loadFinished", "navigationDenied", "popupDenied", "openUrlRequested"].includes(event.type)) {
    return exactKeys(event, ["tabId", "type", "url"]) && typeof event.url === "string" && event.url.length > 0
  }
  if (event.type === "permissionDenied") return exactKeys(event, ["permissionKind", "tabId", "type"])
    && Number.isInteger(event.permissionKind)
  if (event.type === "closed") return exactKeys(event, ["tabId", "type"])
  return false
}

function validIpcContext(value) {
  return isRecord(value) && exactKeys(value, [
    "codevalancheDesktop", "opener", "tauri", "tauriInternals",
  ]) && value.codevalancheDesktop === "undefined" && value.tauri === "undefined"
    && value.tauriInternals === "undefined" && value.opener === false
}

function validProcessRecord(record) {
  return isRecord(record) && exactKeys(record, [
    "commandLine", "executablePath", "name", "observedAt", "parentPid", "pid", "role",
  ]) && positiveInteger(record.pid) && Number.isInteger(record.parentPid) && record.parentPid >= 0
    && typeof record.name === "string" && record.name.length > 0
    && (record.executablePath === null || typeof record.executablePath === "string")
    && (record.commandLine === null || typeof record.commandLine === "string")
    && canonicalTime(record.observedAt) !== null
    && ["app", "sidecar", "webview2", "native", "console"].includes(record.role)
}

function hasAncestor(record, records, rootPid) {
  let parent = record.parentPid
  const seen = new Set()
  while (positiveInteger(parent) && !seen.has(parent)) {
    if (parent === rootPid) return true
    seen.add(parent)
    parent = records.find((candidate) => candidate.pid === parent)?.parentPid
  }
  return false
}

function readBoundJson(repoRoot, reference, deps, fail, code, onValidPath) {
  if (!verifyEvidenceReference(reference, reference?.sha256)) {
    fail(`${code}_reference_invalid`)
    return null
  }
  const stable = readStableContainedFile(repoRoot, reference.path, deps)
  if (!stable.ok) {
    fail(`${code}_descriptor_invalid:${stable.error}`)
    return null
  }
  const bytes = stable.bytes
  if (digest(bytes, "sha256", "hex") !== reference.sha256) {
    fail(`${code}_hash_mismatch`)
    return null
  }
  try {
    const value = JSON.parse(bytes.toString("utf8"))
    onValidPath(stable.path)
    return value
  } catch {
    fail(`${code}_schema_invalid`)
    return null
  }
}

function verifyEvidenceReference(value, expectedSha256) {
  return isRecord(value) && exactKeys(value, ["path", "sha256"])
    && typeof value.path === "string" && path.isAbsolute(value.path)
    && SHA256.test(value.sha256) && value.sha256 === expectedSha256
}

function validSnapshot(value) {
  return isRecord(value) && exactKeys(value, ["digest", "entries", "present", "truncated"])
    && typeof value.present === "boolean" && Number.isSafeInteger(value.entries) && value.entries >= 0
    && value.truncated === false && ((value.present && SHA256.test(value.digest)) || (!value.present && value.digest === null))
}

function canonicalTime(value) {
  if (typeof value !== "string") return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value ? parsed : null
}

function httpUrl(value) {
  try {
    const url = new URL(value)
    return ["http:", "https:"].includes(url.protocol) && url.hostname.length > 0
  } catch {
    return false
  }
}

function httpOrigin(value) {
  try {
    const url = new URL(value)
    return url.origin === value && url.protocol === "http:" && url.hostname === "127.0.0.1"
  } catch {
    return false
  }
}

function validId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/u.test(value)
}

function exactKeys(value, keys) {
  if (!isRecord(value)) return false
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function positiveInteger(value) {
  return Number.isSafeInteger(value) && value > 0
}

function strictlyInside(parent, candidate) {
  if (!path.isAbsolute(String(parent || "")) || !path.isAbsolute(String(candidate || ""))) return false
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative !== "" && !relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative)
}

function insideOrEqual(parent, candidate) {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate))
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
}

function pathsOverlap(left, right) {
  return insideOrEqual(left, right) || insideOrEqual(right, left)
}

function pathsEqual(left, right) {
  if (typeof left !== "string" || typeof right !== "string") return false
  return path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase()
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`
  if (isRecord(value)) return `{${Object.keys(value).sort().map((key) =>
    `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`
  return JSON.stringify(value)
}

function digest(bytes, algorithm, encoding) {
  return createHash(algorithm).update(bytes).digest(encoding)
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
}

function hasOnlyPhysicalAncestors(root, candidate, inspect) {
  const rootStats = inspect(root)
  if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return false
  const relative = path.relative(root, candidate)
  const parts = relative.split(path.sep).filter(Boolean)
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = path.join(current, part)
    const stats = inspect(current)
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false
  }
  return true
}

function stableReadError(error) {
  return { ok: false, path: null, physicalPath: null, bytes: null, error }
}

function result(errors, available = false, paths = {}) {
  return Object.freeze({ ok: errors.length === 0, available, errors: Object.freeze([...new Set(errors)]), paths })
}
