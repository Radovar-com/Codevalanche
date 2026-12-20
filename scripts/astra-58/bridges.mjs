/** Deterministic shell boundary; xterm and its React lifecycle remain production code. */
export function installDesktopFixture() {
  let serial = 0
  const listeners = new Set(), sessions = new Map(), plans = new Map()
  const emit = event => { for (const listener of listeners) listener(event) }
  globalThis.__astra58Terminal = { stats: () => ({ listeners: listeners.size, sessions: sessions.size, plans: plans.size }) }
  globalThis.codevalancheDesktop = {
    enabled: true, source: 'local-sidecar', platform: 'linux', openExternal: async () => ({ ok: true }),
    pty: {
      async plan(request) { const sessionId = `terminal_${++serial}`; const plan = { ...request, cwd: request.workspaceRoot, shell: 'powershell', risk: 'allow', reason: null, owner: {kind:'user',seam:'user_terminal_ui',agentId:null,agentLabel:null,agentRunId:null} }; plans.set(sessionId, plan); return { ok: true, sessionId, plan } },
      async start({ sessionId }) { const plan = plans.get(sessionId); plans.delete(sessionId); sessions.set(sessionId, { sessionId, status: 'running', cwd: plan.cwd, shell: 'powershell', owner: plan.owner, offset:0, startedAt: new Date().toISOString() }); return { ok: true, sessionId, pid: 1, startedAt: new Date().toISOString(), owner: plan.owner } },
      async write(sessionId, data) { const session=sessions.get(sessionId), output=`fixture> ${data}`, fromOffset=session.offset; session.offset+=new TextEncoder().encode(output).length; emit({ type:'data',sessionId,data:output,fromOffset,toOffset:session.offset,drops:null }); return { ok: true } },
      async resize() { return { ok: true } }, async interrupt() { return { ok: true } },
      async close(sessionId) { sessions.delete(sessionId); plans.delete(sessionId); emit({ type: 'exit', sessionId, exitCode: 0, signal:null, endedAt:new Date().toISOString(), closedByUser:true }); return { ok: true, closed: true } },
      async list() { return { ok: true, sessions: [...sessions.values()], ended: [] } },
      async replay() { return { ok: true, replay: { status: 'exact', data: '', fromOffset: 0, toOffset: 0, truncated: false } } },
      subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    },
  }
}
