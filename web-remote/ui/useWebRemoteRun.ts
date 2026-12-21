import { useCallback, useEffect, useRef, useState } from 'react'
import type { RemoteConversation, RemoteOptions, WebRemoteRuntime } from './types'

export function newWebActionId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  return 'cmd_' + Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
}

type State = { identity: string; phase: 'active' | 'stopping' | 'unknown'; canStop: boolean }
type Pending = { commandId: string; phase: 'stopping' | 'unknown' }

function turnKey(row?: RemoteConversation) {
  return JSON.stringify([row?.workspaceId, row?.id, row?.lastRunId])
}

function matches(body: unknown, run: string, conversation: string, project: string) {
  const data = body as { ok?: unknown; runs?: unknown } | null
  if (data?.ok !== true || !Array.isArray(data.runs)) throw Error('web_remote_runs_invalid')
  const rows = data.runs.filter(row => row?.runId === run)
  return rows.length === 1 && rows[0].conversationId === conversation && rows[0].workspaceId === project
    && ['running', 'running_external_agent', 'waiting_user_input', 'waiting_remote_approval'].includes(rows[0].status)
}

// Look up only the selected turn. Stop polling once the host no longer reports it live.
export function useWebRemoteRun(runtime: WebRemoteRuntime | null, options: RemoteOptions | null, selectedId: string | null) {
  const [state, setState] = useState<State | null>(null)
  // A dropped link temporarily clears the catalog. Keep the command until the
  // PC retires that turn or this pairing ends, including while viewing another turn.
  const pending = useRef(new Map<string, Pending>())
  const resetStops = useCallback(() => { pending.current.clear(); setState(null) }, [])
  useEffect(() => {
    if (!options || !pending.current.size) return
    const present = new Set(options.conversations.map(turnKey))
    for (const key of pending.current.keys()) if (!present.has(key)) pending.current.delete(key)
  }, [options])
  const selected = options?.conversations.find(row => row.id === selectedId)
  const run = selected?.lastRunId, conversation = selected?.id, project = selected?.workspaceId
  const identity = turnKey(selected)
  const session = useRef<AbortController | null>(null)
  useEffect(() => {
    setState(null)
    if (!runtime || !project || !conversation || !run || runtime.client.state.status !== 'connected') return
    const controller = new AbortController()
    session.current = controller
    let timer: ReturnType<typeof setTimeout>
    const poll = async () => {
      try {
        const response = await runtime.client.request({ method: 'GET', path: '/mirror/runs', signal: controller.signal })
        if (controller.signal.aborted) return
        if (response.status !== 200) throw Error('web_remote_runs_unavailable')
        if (!matches(response.body, run, conversation, project)) {
          pending.current.delete(identity)
          setState(null)
          return
        }
        const phase = pending.current.get(identity)?.phase ?? 'active'
        setState({ identity, phase, canStop: phase !== 'stopping' })
      } catch {
        if (controller.signal.aborted) return
        // A missing status is different from a missing reply to a known Stop.
        setState({ identity, phase: 'unknown', canStop: false })
      }
      timer = setTimeout(() => void poll(), 5000)
    }
    void poll()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [runtime, identity, run, conversation, project])

  async function stop() {
    const controller = session.current
    if (!runtime || !run || !controller || controller.signal.aborted || runtime.client.state.status !== 'connected') return
    const prior = pending.current.get(identity)
    if (prior?.phase === 'stopping') return
    const action: Pending = { commandId: prior?.commandId ?? newWebActionId(), phase: 'stopping' }
    pending.current.set(identity, action)
    setState({ identity, phase: action.phase, canStop: false })
    try {
      const response = await runtime.client.request({ method: 'POST', path: '/companion/runs/' + run + '/cancel',
        body: { commandId: action.commandId, autoCancelIfSafe: false }, signal: controller.signal })
      if (response.status < 200 || response.status >= 300 || (response.body as { ok?: unknown } | null)?.ok !== true) throw Error('web_remote_stop_unknown')
      // The reply only acknowledges the request. The next status read decides when it ended.
    } catch {
      if (pending.current.get(identity) === action) {
        action.phase = 'unknown'
        if (!controller.signal.aborted) setState(current => current?.identity === identity && current.phase === 'stopping'
          ? { identity, phase: 'unknown', canStop: true } : current)
      }
    }
  }
  const activeRun = runtime && run && state?.identity === identity ? { phase: state.phase, stop: state.canStop ? stop : null } : null
  return { activeRun, resetStops }
}
