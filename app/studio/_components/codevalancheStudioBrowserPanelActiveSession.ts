import type { CodevalancheWorkspacePreviewSession } from "../../../lib/codevalanche/workspace/workspaceSchemas.ts"

export type CodevalancheStudioBrowserPanelActiveSessionModel = {
  activeLocalBrowserUrl: string
  browserSession: CodevalancheWorkspacePreviewSession | null
}

export function buildCodevalancheStudioBrowserPanelActiveSession(input: {
  normalizedSelectedUrl: string
  now?: string
  previewSession?: CodevalancheWorkspacePreviewSession | null
}): CodevalancheStudioBrowserPanelActiveSessionModel {
  const activeLocalBrowserUrl = input.normalizedSelectedUrl
  if (!activeLocalBrowserUrl) {
    return {
      activeLocalBrowserUrl,
      browserSession: null,
    }
  }

  const verifiedPreviewSession = resolveVerifiedPreviewSessionForActiveUrl({
    activeUrl: activeLocalBrowserUrl,
    previewSession: input.previewSession,
  })
  if (verifiedPreviewSession) {
    return {
      activeLocalBrowserUrl,
      browserSession: verifiedPreviewSession,
    }
  }

  const now = input.now ?? new Date().toISOString()
  return {
    activeLocalBrowserUrl,
    browserSession: {
      workspaceId: "local-browser",
      status: "running",
      url: activeLocalBrowserUrl,
      port: resolveCodevalancheStudioBrowserPanelActiveSessionPort(activeLocalBrowserUrl),
      pid: null,
      logPath: "local-browser",
      startedAt: now,
      updatedAt: now,
      error: null,
    },
  }
}

function resolveVerifiedPreviewSessionForActiveUrl(input: {
  activeUrl: string
  previewSession?: CodevalancheWorkspacePreviewSession | null
}) {
  const previewSession = input.previewSession
  if (previewSession?.status !== "running" || !previewSession.url) return null
  if (input.activeUrl === previewSession.url) return previewSession
  try {
    if (new URL(input.activeUrl).origin !== new URL(previewSession.url).origin) return null
  } catch {
    return null
  }
  return {
    ...previewSession,
    url: input.activeUrl,
  }
}

function resolveCodevalancheStudioBrowserPanelActiveSessionPort(value: string): number | null {
  try {
    const url = new URL(value)
    const parsedPort = Number(url.port)
    return Number.isInteger(parsedPort) && parsedPort > 0 ? parsedPort : null
  } catch {
    return null
  }
}
