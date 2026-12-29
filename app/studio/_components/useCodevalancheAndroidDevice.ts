"use client"

import { androidEdit, androidMaxDimension, androidRead } from "../../../lib/generated/contracts/workspace-routes/preview-replies.ts"
import { readAndroidAction, readAndroidStatusResponse } from "../../../lib/generated/contracts/workspace-routes/android-status.ts"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  ANDROID_ERROR_CODES,
  type AndroidDeviceStatus,
  type AndroidErrorCode,
  type AndroidFrame,
  type AndroidImage,
} from "@/lib/android/codevalancheAndroidContracts.ts"
import type { z } from "zod"
import { codevalancheRunStreamSeats } from "@/lib/client-runtime/codevalancheRunStreamSeats.ts"
import { requestCodevalancheRoute } from "@/lib/client-runtime/codevalancheRouteRequest.ts"
import { beginCodevalancheAndroidStatusStream } from "./codevalancheStudioAndroidPresence.ts"
import { buildCodevalancheAndroidDeviceUrl } from "./useCodevalancheStudioAndroidPresence.ts"

const ANDROID_STREAM_REOPEN_FIRST_MS = 1_000
const ANDROID_STREAM_REOPEN_MAX_MS = 30_000

const dimension = androidRead.frame.shape.width.positive().max(androidMaxDimension)
const streamFrame = androidRead.frame.loose().extend({
  width: dimension,
  height: androidRead.frame.shape.height.positive().max(androidMaxDimension),
  dataBase64: androidRead.frame.shape.dataBase64.startsWith("iVBORw0KGgo").max(24 * 1024 ** 2),
  sequence: androidRead.frame.shape.sequence.default(0),
})

// The stream sends the short status: no project kind, SDK or images, which the last full read keeps.
const streamStatus = androidRead.status.shape.status.partial({ agentUsing: true, agentSeq: true, mobileProject: true })

type Status = AndroidDeviceStatus & { images?: AndroidImage[] }
type AndroidInstallReview = z.output<typeof androidEdit.plan>["plan"]
type Answer = {
  ok: boolean
  status?: Status
  plan?: AndroidInstallReview
  result?: Record<string, unknown>
  code?: AndroidErrorCode
}
export function useCodevalancheAndroidDevice(workspaceId: string, conversationId?: string | null) {
  const url = useMemo(() => buildCodevalancheAndroidDeviceUrl(workspaceId, conversationId), [workspaceId, conversationId])
  const [status, setStatus] = useState<Status>({ phase: "idle" }),
    [frame, setFrame] = useState<AndroidFrame | null>(null),
    [plan, setPlan] = useState<AndroidInstallReview | null>(null),
    [failure, setFailure] = useState<{ code: AndroidErrorCode; fromRead: boolean } | null>(null),
    [pending, setPending] = useState(0)
  const [knownImages, setKnownImages] = useState<AndroidImage[]>([])
  const generation = useRef(0),
    latestRead = useRef(0),
    mutation = useRef(0),
    requests = useRef(new Set<AbortController>())
  const setError = useCallback((code: AndroidErrorCode | null) => setFailure(code ? { code, fromRead: false } : null), [])
  // A status read that failed says so until one succeeds; what an action answered stays until the next action.
  const setReadError = useCallback((code: AndroidErrorCode | null) => setFailure((current) =>
    current && !current.fromRead ? current : code ? { code, fromRead: true } : null), [])
  const previousPhase = useRef<Status["phase"]>("idle")
  const request = useCallback(
    async (body?: Record<string, unknown>): Promise<Answer | null> => {
      const controller = new AbortController(),
        epoch = generation.current,
        read = body ? null : ++latestRead.current,
        actionEpoch = body ? ++mutation.current : mutation.current
      requests.current.add(controller)
      if (body) {
        setPending((count) => count + 1)
        setError(null)
      }
      try {
        const response = await requestCodevalancheRoute(url, {
          method: body ? "POST" : "GET",
          credentials: "same-origin",
          cache: "no-store",
          signal: controller.signal,
          ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
        })
        // GET cannot supply an action result or an installation plan.
        const statusRead = body ? null : await readAndroidStatusResponse(response)
        const answer: Answer = statusRead ?? readAndroidAction(response, await response.json(), body?.action)
        if (epoch !== generation.current || actionEpoch !== mutation.current || (read !== null && read !== latestRead.current)) return null
        if (statusRead?.ok) setKnownImages([])
        else if (statusRead?.knownImages.length) setKnownImages(statusRead.knownImages)
        if (!answer.ok) {
          (body ? setError : setReadError)(ANDROID_ERROR_CODES.includes(answer.code!) ? answer.code! : "unavailable")
          return null
        }
        if (!body) setReadError(null)
        if (answer.status) {
          if (previousPhase.current === "installing" && answer.status.phase !== "installing" && answer.status.sdkRoot)
            setPlan(null)
          previousPhase.current = answer.status.phase
          setStatus(answer.status)
        }
        if (answer.plan) setPlan(answer.plan)
        return answer
      } catch {
        if (!controller.signal.aborted && epoch === generation.current && actionEpoch === mutation.current &&
            (read === null || read === latestRead.current))
          (body ? setError : setReadError)("transport")
        return null
      } finally {
        requests.current.delete(controller)
        if (body && epoch === generation.current) setPending((count) => Math.max(0, count - 1))
      }
    },
    [url, setError, setReadError],
  )
  useEffect(() => {
    generation.current++
    mutation.current++
    previousPhase.current = "idle"
    setStatus({ phase: "idle" })
    setKnownImages([])
    setFrame(null)
    setPlan(null)
    setError(null)
    setPending(0)
    void request()
    const held = requests.current
    return () => {
      generation.current++
      held.forEach((controller) => controller.abort())
      held.clear()
    }
  }, [request, setError])
  useEffect(() => {
    // Running: the stream carries the status. Otherwise read again, faster while
    // something moves, so a device an agent starts (`android_device`) appears.
    if (status.phase === "running") return
    const every = status.phase === "installing" || status.phase === "starting" ? 2000 : 5000
    let timer: ReturnType<typeof setTimeout>,
      stopped = false
    const refresh = async () => {
      await request()
      if (!stopped) timer = setTimeout(() => void refresh(), every)
    }
    timer = setTimeout(() => void refresh(), every)
    return () => {
      stopped = true
      clearTimeout(timer)
    }
  }, [status.phase, request])
  useEffect(() => {
    if (status.phase !== "running") return
    const epoch = generation.current
    const presence = beginCodevalancheAndroidStatusStream(url)
    const releaseSeat = codevalancheRunStreamSeats.holdFixed()
    // Ș3: the browser re-opens a dropped stream by itself, except when the
    // engine closes it outright; then the stream re-opens after 1 s, 2 s, 4 s …
    // at most 30 s, and a frame that arrives resets the wait.
    let source: EventSource | null = null, reopen: ReturnType<typeof setTimeout> | null = null, waitMs = ANDROID_STREAM_REOPEN_FIRST_MS, closed = false
    const connect = () => {
      const own = new EventSource(`${url}&stream=1`)
      source = own
      const current = () => !closed && source === own && epoch === generation.current
      own.onmessage = (event) => {
        if (!current()) return
        waitMs = ANDROID_STREAM_REOPEN_FIRST_MS
        try {
          const next = streamFrame.safeParse(JSON.parse(event.data)).data
          if (next) {
            setFrame(next)
            setError(null)
          }
        } catch {
          setError("transport")
        }
      }
      own.addEventListener("status", (event) => {
        if (!current()) return
        try {
          const next = streamStatus.parse(JSON.parse((event as MessageEvent).data))
          setStatus((previous) => ({ ...previous, ...next }))
          if (own.readyState === EventSource.OPEN && next.agentSeq !== undefined) {
            presence.publish({ phase: next.phase, agentSeq: next.agentSeq })
          }
        } catch {
          setError("transport")
        }
      })
      own.onerror = () => {
        if (!current()) return
        presence.publish(null)
        setError("transport")
        if (own.readyState !== EventSource.CLOSED || reopen !== null) return
        reopen = setTimeout(() => { reopen = null; if (!closed) connect() }, waitMs)
        waitMs = Math.min(ANDROID_STREAM_REOPEN_MAX_MS, waitMs * 2)
      }
    }
    connect()
    return () => {
      closed = true
      if (reopen !== null) clearTimeout(reopen)
      source?.close()
      presence.close()
      releaseSeat()
      setFrame(null)
    }
  }, [status.phase, url, setError])
  const start = async (imageId?: string) => {
    setStatus((previous) => ({ ...previous, phase: "starting" }))
    return request({ action: "start", accepted: true, ...(imageId ? { imageId } : {}) })
  }
  const stop = async () => {
    const answer = await request({ action: "stop" })
    if (answer) {
      setPlan(null)
      setFrame(null)
    }
    return answer
  }
  return {
    status,
    frame,
    plan,
    error: failure?.code ?? status.error ?? null,
    readError: failure?.fromRead === true,
    knownImages: status.images ?? knownImages,
    pending: pending > 0,
    request,
    start,
    stop,
    clearPlan: () => setPlan(null),
    clearError: () => setError(null),
    input: (input: Record<string, unknown>) => request({ action: "input", input }),
  }
}
