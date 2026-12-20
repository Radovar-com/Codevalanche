"use client"

import { codevalancheRouteFetch } from "../../../../lib/client-runtime/codevalancheRouteRequest.ts"
import { useCallback, useEffect, useState } from "react"
import { withoutCodevalancheStudioRemovedWorkspaces } from "../codevalancheStudioRemovedWorkspaces.ts"
import { codevalancheRoutePath } from "../../../../lib/generated/contracts/workspace-routes/index.ts"

/**
 * The Studio facts the walk needs, read WITHOUT being handed down the Studio's
 * component tree.
 *
 * WHY IT SELF-LOADS INSTEAD OF TAKING PROPS. The Studio shell is under
 * concurrent edit by three other lanes, so threading four props from it into
 * this feature would be a merge conflict rather than an integration. Every
 * value here has a canonical source that can be read directly:
 *
 *   - the project list from `GET /api/codevalanche/workspaces`, the same route the
 *     Studio's own list is built from;
 *   - the open project from the `workspaceId` search param, which is where the
 *     Studio itself reads it (`app/studio/page.tsx` takes it from searchParams);
 *   - the harness preference from the walk's own provider evidence, resolved
 *     inside the overlay.
 *
 * So the mount is one line in a layout, and nothing about it depends on the
 * shape of a component someone else is rewriting.
 *
 * A FAILED LIST IS AN EMPTY LIST, and that is safe here for one specific
 * reason: the project count is only ever used to make the first-run decision
 * MORE conservative or to say "no project open". It can never be the thing that
 * turns a step green — that requires `selectedPath`, which comes from a project
 * that was actually returned.
 */

type CodevalancheOnboardingStudioWorkspace = {
  readonly id: string
  readonly name?: string
  readonly rootDir?: string
  /**
   * Carried so the walk can tell Codevalanche's own task storage from the
   * user's projects (R3 F1): the reserved Tasks home is created at first paint
   * on every install and must neither veto the first run nor read as "a
   * project is open". See `codevalancheOnboardingWorkspaces.ts`.
   */
  readonly reservedRole?: string | null
  readonly gitManagement?: string
  readonly slug?: string
}

export type CodevalancheOnboardingStudioContext = {
  readonly workspaces: readonly CodevalancheOnboardingStudioWorkspace[]
  readonly selectedWorkspaceId: string | null
  readonly loaded: boolean
  /**
   * A project the walk just registered through the Studio's own workspace
   * door. It is added to the list and selected at once, because the walk does
   * not navigate the Studio to it until the first task starts — and a project
   * check that stayed on "no project" after the user had just chosen one
   * would be the walk contradicting its own button.
   */
  readonly adopt: (workspace: CodevalancheOnboardingStudioWorkspace) => void
}

export function useCodevalancheOnboardingStudioContext(
  fetchImpl: typeof fetch = codevalancheRouteFetch,
): CodevalancheOnboardingStudioContext {
  const [workspaces, setWorkspaces] = useState<readonly CodevalancheOnboardingStudioWorkspace[]>([])
  const [loaded, setLoaded] = useState(false)
  const [selectedWorkspaceId, setSelectedWorkspaceId] = useState<string | null>(null)

  const adopt = useCallback((workspace: CodevalancheOnboardingStudioWorkspace) => {
    setWorkspaces((current) => [
      workspace,
      ...current.filter((entry) => entry.id !== workspace.id),
    ])
    setSelectedWorkspaceId(workspace.id)
  }, [])

  useEffect(() => {
    setSelectedWorkspaceId(readCodevalancheOnboardingSelectedWorkspaceId(window.location.search))
    const onNavigate = () => {
      setSelectedWorkspaceId(readCodevalancheOnboardingSelectedWorkspaceId(window.location.search))
    }
    window.addEventListener("popstate", onNavigate)
    return () => window.removeEventListener("popstate", onNavigate)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    let active = true
    void (async () => {
      try {
        const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche/workspaces"), {
          cache: "no-store",
          signal: controller.signal,
        })
        const body = await response.json().catch(() => null) as
          { ok?: boolean; workspaces?: unknown } | null
        if (!active) return
        setWorkspaces(withoutCodevalancheStudioRemovedWorkspaces(readCodevalancheOnboardingWorkspaces(body)))
      } catch {
        if (active) setWorkspaces([])
      } finally {
        if (active) setLoaded(true)
      }
    })()
    return () => {
      active = false
      controller.abort()
    }
  }, [fetchImpl])

  return { workspaces, selectedWorkspaceId, loaded, adopt }
}

function readCodevalancheOnboardingSelectedWorkspaceId(search: string): string | null {
  try {
    const value = new URLSearchParams(search).get("workspaceId")?.trim()
    return value ? value : null
  } catch {
    return null
  }
}

/** Only rows carrying an id survive; a row without one cannot be a project. */
export function readCodevalancheOnboardingWorkspaces(
  payload: unknown,
): readonly CodevalancheOnboardingStudioWorkspace[] {
  if (!payload || typeof payload !== "object") return []
  const workspaces = (payload as { workspaces?: unknown }).workspaces
  if (!Array.isArray(workspaces)) return []
  return workspaces.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return []
    const row = entry as {
      id?: unknown
      name?: unknown
      rootDir?: unknown
      reservedRole?: unknown
      gitManagement?: unknown
      slug?: unknown
    }
    if (typeof row.id !== "string" || !row.id.trim()) return []
    return [{
      id: row.id,
      ...(typeof row.name === "string" ? { name: row.name } : {}),
      ...(typeof row.rootDir === "string" ? { rootDir: row.rootDir } : {}),
      ...(typeof row.reservedRole === "string" ? { reservedRole: row.reservedRole } : {}),
      ...(typeof row.gitManagement === "string" ? { gitManagement: row.gitManagement } : {}),
      ...(typeof row.slug === "string" ? { slug: row.slug } : {}),
    }]
  })
}
