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
 * A FAILED LIST IS NOT AN EMPTY LIST: "no projects" opens the first-run walk
 * over an install that has them. `loaded` stays false and `failed` says why;
 * the list is read again when the window is next focused.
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
  /** The list was read at least once. */
  readonly loaded: boolean
  /** The latest read failed, and no list has been read yet. */
  readonly failed: boolean
  /** Reads a list that failed once more; a list already read stays. */
  readonly readAgain: () => void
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
  /** One answer about the list: not read yet, refused, or read. */
  const [list, setList] = useState<"unread" | "failed" | "read">("unread")
  const loaded = list === "read", failed = list === "failed"
  const [attempt, setAttempt] = useState(0)
  const readAgain = useCallback(() => setAttempt((count) => count + 1), [])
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
    if (loaded) return
    const controller = new AbortController()
    let reading = false
    const read = async () => {
      if (reading) return
      reading = true
      try {
        const response = await fetchImpl(codevalancheRoutePath("/api/codevalanche/workspaces"), {
          cache: "no-store",
          signal: controller.signal,
        })
        const body = await response.json() as { ok?: boolean; workspaces?: unknown } | null
        if (controller.signal.aborted) return
        if (!response.ok || !Array.isArray(body?.workspaces)) {
          setList("failed")
          return
        }
        const read = withoutCodevalancheStudioRemovedWorkspaces(readCodevalancheOnboardingWorkspaces(body))
        // A project adopted while the list was unread stays first.
        setWorkspaces((adopted) => [...adopted, ...read.filter((entry) => !adopted.some((own) => own.id === entry.id))])
        setList("read")
      } catch {
        if (!controller.signal.aborted) setList("failed")
      } finally {
        reading = false
      }
    }
    const again = () => { void read() }
    again()
    window.addEventListener("focus", again)
    return () => {
      window.removeEventListener("focus", again)
      controller.abort()
    }
  }, [fetchImpl, loaded, attempt])

  return { workspaces, selectedWorkspaceId, loaded, failed, readAgain, adopt }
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
