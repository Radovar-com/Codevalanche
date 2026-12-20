// Node oracle for GET /agent/runs/[runId]/steps: the route's own three folds
// (`foldCodevalancheAgentRunSteps`, `foldCodevalancheAgentSubagentSummaries`,
// `foldCodevalancheAgentSubagentTranscript`) over synthetic journals that
// exercise every harness reader, the bounds and the thrown errors. The route
// envelope below is the route body after authorization, verbatim.
import fs from 'node:fs'
const steps = await import('../../lib/agent/codevalancheAgentRunSteps.ts')
const subagents = await import('../../lib/agent/codevalancheAgentSubagentTranscripts.ts')

type Ev = { v: 1; runId: string; seq: number; ts: string; kind: string; payloadV: 1; payload: unknown }
const ROOT = 'C:\\Users\\Ana\\proj'
const ROOT_POSIX = '/home/ana/proj'
function journal(runId: string, start = Date.parse('2026-10-29T09:00:00.000Z')) {
  const events: Ev[] = []
  let t = start
  const add = (kind: string, payload: unknown, stepMs = 750) => { t += stepMs; events.push({ v: 1, runId, seq: events.length + 1, ts: new Date(t).toISOString(), kind, payloadV: 1, payload }) }
  return { events, add, now: () => t }
}
const semantic = (harnessId: string, eventType: string, raw: unknown) => JSON.stringify({ schema: 'codevalanche.harness_semantic_event.v1', harnessId, eventType, raw })
const evidence = (content: string, extra: Record<string, unknown> = {}) => ({ kind: 'stream_json', content, ...extra })
const started = (root: string, harnessId: string) => ({ correlationId: 'c1', parentRunId: null, actor: { id: 'u', kind: 'local_user' }, workspace: { id: 'w', rootRef: `local:${root}`, conversationId: 'conv' }, goal: 'Build it', permissionMode: 'ask', permissionSnapshot: [], engine: { modelChoice: { harnessId, modelId: 'm' } } })
const harnessTurn = (j: ReturnType<typeof journal>) => j.add('tool.requested', { toolCallId: 'turn', capabilityId: 'external_agent.run', providerId: 'p', input: { prompt: 'Build it' } })

function longOutput(lines: number, prefix = 'line') { return Array.from({ length: lines }, (_, i) => `${prefix} ${i + 1}`).join('\n') }

// ── Claude Code ───────────────────────────────────────────────────────────
function claude() {
  const j = journal('run_claude')
  j.add('run.started', started(ROOT, 'claude-cli')); harnessTurn(j)
  const a = (id: string, content: unknown[], parent: string | null = null, extra: Record<string, unknown> = {}) => j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { id, model: 'claude-sonnet-4', content, usage: { input_tokens: 1200, cache_read_input_tokens: 300, output_tokens: 80 } }, parent_tool_use_id: parent, ...extra })))
  const u = (content: unknown[], parent: string | null = null, extra: Record<string, unknown> = {}) => j.add('evidence.added', evidence(JSON.stringify({ type: 'user', message: { content }, parent_tool_use_id: parent, ...extra })))
  a('msg1', [{ type: 'text', text: "I'll look at the project first.\r\n\u001b[1mBold\u001b[0m" }, { type: 'tool_use', id: 'tu_bash', name: 'Bash', input: { command: `cd ${ROOT} && npm install`, description: 'Install dependencies' } }])
  u([{ type: 'tool_result', tool_use_id: 'tu_bash', content: `added 120 packages\r\nprogress 10%\rprogress 100%\n\u001b[32mdone\u001b[0m in ${ROOT}\\node_modules\nOPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwx\n` }])
  a('msg2', [{ type: 'tool_use', id: 'tu_read', name: 'Read', input: { file_path: `${ROOT}\\src\\index.ts` } }, { type: 'tool_use', id: 'tu_env', name: 'Read', input: { file_path: `${ROOT}\\.env.local` } }])
  u([{ type: 'tool_result', tool_use_id: 'tu_read', content: [{ type: 'text', text: longOutput(55, 'src') }] }, { type: 'tool_result', tool_use_id: 'tu_env', content: 'SECRET=1' }])
  a('msg3', [{ type: 'tool_use', id: 'tu_write', name: 'Write', input: { file_path: `${ROOT}/src/new.ts`, content: 'x' } }, { type: 'tool_use', id: 'tu_edit', name: 'Edit', input: { file_path: `${ROOT}/src/index.ts` } }, { type: 'tool_use', id: 'tu_todo', name: 'TodoWrite', input: { todos: [] } }])
  u([{ type: 'tool_result', tool_use_id: 'tu_write', content: `File created successfully at: ${ROOT}/src/new.ts` }, { type: 'tool_result', tool_use_id: 'tu_edit', is_error: true, content: "The user doesn't want to proceed with this tool use. The tool use was rejected." }])
  a('msg4', [{ type: 'tool_use', id: 'tu_grep', name: 'Grep', input: { pattern: 'API_KEY=', path: `${ROOT}/src` } }, { type: 'tool_use', id: 'tu_glob', name: 'Glob', input: { pattern: '**/*.ts' } }, { type: 'tool_use', id: 'tu_fetch', name: 'WebFetch', input: { url: 'https://example.com/docs?token=ghp_abcdefghijklmnopqrstuvwxyz1234' } }, { type: 'tool_use', id: 'tu_mcp', name: 'mcp__browser__browser_navigate', input: { url: 'http://localhost:5173' } }, { type: 'tool_use', id: 'tu_mcp2', name: 'mcp__github__create_issue', input: { title: 'x' } }, { type: 'tool_use', id: 'tu_other', name: 'NotebookRead', input: { notebook_path: '/tmp/n.ipynb' } }, { type: 'tool_use', id: 'tu_custom', name: 'CustomThing', input: { command: 'bash -lc "echo hi"' } }])
  u([{ type: 'tool_result', tool_use_id: 'tu_grep', content: 'src/a.ts:1: grep "API_KEY=" x' }, { type: 'tool_result', tool_use_id: 'tu_mcp', content: [{ type: 'text', text: 'navigated' }] }])
  a('msg5', [{ type: 'tool_use', id: 'tu_bg', name: 'Bash', input: { command: 'npm run dev', run_in_background: true, description: 'Start dev server' } }])
  u([{ type: 'tool_result', tool_use_id: 'tu_bg', content: 'Command running in background with ID: bash_1' }])
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'bash_1', tool_use_id: 'tu_bg' })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'task_updated', task_id: 'bash_1', patch: { status: 'completed' } })))
  // A subagent.
  a('msg6', [{ type: 'text', text: 'Delegating the review.' }, { type: 'tool_use', id: 'tu_agent', name: 'Agent', input: { description: 'Review code', subagent_type: 'code-reviewer', prompt: `Review ${ROOT}\\src carefully\nand report.` } }])
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'task_started', task_id: 'task_a', tool_use_id: 'tu_agent', subagent_type: 'code-reviewer' })))
  a('sub1', [{ type: 'text', text: 'Reviewing now.' }, { type: 'tool_use', id: 'sub_read', name: 'Read', input: { file_path: `${ROOT}/src/index.ts` } }], 'tu_agent')
  u([{ type: 'tool_result', tool_use_id: 'sub_read', content: 'export const x = 1' }], 'tu_agent')
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'task_progress', task_id: 'task_a', summary: 'Reading index.ts', description: 'Review code', usage: { total_tokens: 4100, tool_uses: 1, duration_ms: 2100 } })))
  a('sub2', [{ type: 'text', text: 'All good.' }, { type: 'tool_use', id: 'sub_hb', name: 'SubagentHandback', input: { message: 'The code is **fine**.\nNo issues.' } }], 'tu_agent')
  u([{ type: 'tool_result', tool_use_id: 'tu_agent', content: [{ type: 'text', text: "This agent's report was delivered to you.\nagentId: a1b2\n<usage>total_tokens: 5230\ntool_uses: 2\nduration_ms: 3456</usage>" }] }], null, { tool_use_result: { status: 'completed', agentType: 'code-reviewer', resolvedModel: 'claude-haiku-4' } })
  // A background agent and an agent whose result is its report.
  a('msg7', [{ type: 'tool_use', id: 'tu_agent2', name: 'Task', input: { description: 'Scan deps', prompt: 'scan', run_in_background: true } }, { type: 'tool_use', id: 'tu_agent3', name: 'Agent', input: { subagent_type: 'explorer', prompt: 'explore' } }])
  u([{ type: 'tool_result', tool_use_id: 'tu_agent2', content: 'Async agent launched successfully.' }])
  u([{ type: 'tool_result', tool_use_id: 'tu_agent3', content: 'Found 3 modules.\nagentId: zz\n<usage>total_tokens: 900</usage>' }], null, { tool_use_result: { totalTokens: 1000, totalDurationMs: 4000.6, totalToolUseCount: 3 } })
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 154000, post_tokens: 10091 } })))
  a('msg8', [{ type: 'text', text: 'Everything is installed and reviewed.' }, { type: 'text', text: 'Everything is installed and reviewed.' }])
  j.add('evidence.added', evidence(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Everything is installed and reviewed.' })))
  j.add('tool.resolved', { toolCallId: 'turn', capabilityId: 'external_agent.run', providerId: 'p', output: { assistantMessage: "I'll look at the project first.\n\nDelegating the review.\n\nEverything is installed and reviewed." } })
  j.add('run.finished', { summary: 'ok' })
  return { name: 'claude', events: j.events, subagents: ['tu_agent', 'tu_agent2', 'tu_agent3', ' tu_agent '] }
}

// ── Codex ─────────────────────────────────────────────────────────────────
function codex() {
  const j = journal('run_codex')
  j.add('run.started', started(ROOT_POSIX, 'codex')); harnessTurn(j)
  const ev = (eventType: string, raw: unknown, extra: Record<string, unknown> = {}) => j.add('evidence.added', evidence(semantic('codex', eventType, raw), extra))
  ev('item/completed', { item: { type: 'userMessage', id: 'u0', content: [{ type: 'text', text: 'Build it' }] } })
  ev('configWarning', { summary: 'Codex is ignoring 1 unrecognized   configuration setting.', details: '' })
  ev('warning', { message: 'Codex is ignoring 1 unrecognized configuration setting.' })
  ev('guardianWarning', { message: 'Automatic approval review approved the command.' })
  ev('guardianWarning', { message: 'Automatic approval review could not run.' })
  ev('item/completed', { item: { type: 'agentMessage', id: 'm1', text: "I'll scaffold the Vite app." } })
  ev('item/started', { item: { type: 'commandExecution', id: 'c1', command: '"C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe" -NoProfile -Command "npm create vite@latest app"', status: 'inProgress' }, startedAtMs: Date.parse('2026-10-29T09:00:10.000Z') })
  ev('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'Scaffolding project in /home/ana/proj/app...\n' })
  ev('item/commandExecution/outputDelta', { itemId: 'c1', delta: 'Done.' })
  ev('item/completed', { item: { type: 'commandExecution', id: 'c1', command: 'x', commandActions: [{ type: 'unknown', command: 'npm create vite@latest app' }], status: 'completed', exitCode: 0, durationMs: 4321, aggregatedOutput: 'Scaffolding project in /home/ana/proj/app...\nDone. Now run:\n  cd app\n' }, completedAtMs: Date.parse('2026-10-29T09:00:15.000Z') })
  ev('item/completed', { item: { type: 'commandExecution', id: 'c2', command: ['bash', '-lc', 'cat /home/ana/proj/app/package.json'], commandActions: [{ type: 'read', command: 'cat package.json', name: 'package.json', path: '/home/ana/proj/app/package.json' }], status: 'completed', exitCode: 0, aggregatedOutput: '{"name":"app"}' } })
  ev('item/completed', { item: { type: 'commandExecution', id: 'c3', command: 'rg -n TODO', commandActions: [{ type: 'search', command: 'rg -n TODO' }], status: 'failed', exitCode: 1, aggregatedOutput: '' } })
  ev('item/completed', { item: { type: 'commandExecution', id: 'c4', command: 'printenv', status: 'completed', exitCode: 0, aggregatedOutput: 'HOME=/home/ana\nOPENAI_API_KEY=sk-live' } })
  ev('item/completed', { item: { type: 'fileChange', id: 'f1', status: 'completed', changes: [{ path: '/home/ana/proj/app/src/App.tsx', kind: { type: 'add' }, diff: '+export default 1\n' }, { path: '/home/ana/proj/app/src/main.tsx', kind: 'add', diff: '+import App\n' }] } })
  ev('item/completed', { item: { type: 'fileChange', id: 'f2', status: 'completed', changes: [{ path: 'src/old.ts', kind: 'delete' }] } })
  ev('item/completed', { item: { type: 'mcpToolCall', id: 'mc1', server: 'github', tool: 'search_issues', arguments: {}, status: 'completed', result: { content: [{ type: 'text', text: '3 issues' }] } } })
  ev('item/completed', { item: { type: 'dynamicToolCall', id: 'd1', tool: 'browser_navigate', arguments: { url: 'http://localhost:5173/' }, status: 'completed', contentItems: [{ type: 'text', text: 'Page loaded' }] } })
  ev('item/completed', { item: { type: 'dynamicToolCall', id: 'd2', tool: 'computer_click', arguments: { application: 'Notepad', text: 'secret' }, status: 'failed', success: false } })
  ev('item/completed', { item: { type: 'webSearch', id: 'w1', query: '', action: { type: 'search', queries: ['vite react template'] } } })
  ev('item/completed', { item: { type: 'imageView', id: 'i1', path: '/home/ana/proj/shot.png' } })
  ev('item/completed', { item: { type: 'imageGeneration', id: 'g1', status: 'completed', revisedPrompt: 'A logo '.repeat(40) } })
  ev('item/autoApprovalReview/completed', { targetItemId: 'c9', review: { status: 'denied', rationale: 'Deleting files outside /home/ana/proj is not allowed.' }, action: { type: 'command', command: 'rm -rf /tmp/x' } })
  ev('item/started', { item: { type: 'commandExecution', id: 'c9', command: 'rm -rf /tmp/x', status: 'inProgress' } })
  ev('item/autoApprovalReview/completed', { targetItemId: 'c10', review: { status: 'denied' }, action: { type: 'mcp' } })
  ev('item/autoApprovalReview/completed', { targetItemId: 'c10', review: { status: 'approved' } })
  ev('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 258000 } } })
  ev('item/started', { item: { type: 'contextCompaction', id: 'cc1' } })
  ev('thread/tokenUsage/updated', { tokenUsage: { last: { totalTokens: 31000 } } })
  ev('item/completed', { item: { type: 'contextCompaction', id: 'cc1' } })
  // Steering: the delivery record, then the echo with its client id; an echo without one.
  j.add('tool.stdout', { toolCallId: 'turn', capabilityId: 'external_agent.run', chunk: JSON.stringify({ format: 'codevalanche.harness_steer_delivered.v1', messageId: 'steer_1', harnessId: 'codex' }) })
  ev('item/completed', { item: { type: 'userMessage', id: 'u1', clientId: 'steer_1', content: [{ type: 'text', text: 'Use TypeScript please' }] } })
  ev('item/completed', { item: { type: 'userMessage', id: 'u2', content: [{ type: 'text', text: 'And add tests' }] } })
  j.add('tool.stdout', { toolCallId: 'turn', capabilityId: 'external_agent.run', chunk: JSON.stringify({ format: 'codevalanche.harness_steer_delivered.v1', messageId: 'steer_2' }) })
  // Subagents.
  ev('item/started', { item: { type: 'collabAgentToolCall', id: 'sp1', tool: 'spawnAgent', prompt: 'Inspect the src files\nthoroughly', model: 'gpt-5-codex', receiverThreadIds: [] } })
  ev('item/completed', { item: { type: 'collabAgentToolCall', id: 'sp1', tool: 'spawnAgent', receiverThreadIds: ['th_a'] } })
  ev('item/started', { item: { type: 'subAgentActivity', id: 'sa1', kind: 'started', agentThreadId: 'th_a', agentPath: '/root/src_files' } })
  ev('item/started', { item: { type: 'subAgentActivity', id: 'sa0', kind: 'started', agentThreadId: 'th_root', agentPath: '/root' } })
  const own = (method: string, extra: Record<string, unknown>) => j.add('evidence.added', evidence(JSON.stringify({ format: 'codevalanche.codex_subagent_thread_event.v1', threadId: 'th_a', method, ...extra })))
  own('thread/started', { thread: { parentThreadId: 'root_thread', agentNickname: 'Scout', agentRole: 'explorer' } })
  own('turn/started', { turn: { id: 't1', status: 'inProgress', durationMs: null } })
  own('item/completed', { turnId: 't1', item: { type: 'commandExecution', id: 'sc1', command: 'ls src', status: 'completed', exitCode: 0, aggregatedOutput: 'App.tsx\nmain.tsx' }, completedAtMs: null })
  own('item/completed', { turnId: 't1', item: { type: 'agentMessage', id: 'sm1', text: 'src has two files.' } })
  own('turn/completed', { turn: { id: 't1', status: 'completed', durationMs: 5200 }, error: null })
  own('thread/tokenUsage/updated', { turnId: 't1', tokenUsage: { total: { totalTokens: 18000 } } })
  ev('item/completed', { item: { type: 'collabAgentToolCall', id: 'wt1', tool: 'wait', receiverThreadIds: ['th_a', 'th_b'], agentsStates: { th_a: { status: 'completed', message: 'src has two files: App.tsx and main.tsx.' }, th_b: { status: 'errored', message: 'crashed' }, ' ': { status: 'running' } } } })
  ev('item/completed', { item: { type: 'collabAgentToolCall', id: 'si1', tool: 'sendInput', receiverThreadIds: ['th_b'] } })
  ev('item/completed', { item: { type: 'agentMessage', id: 'm2', text: 'Scaffolded and inspected.' } })
  j.add('tool.failed', { toolCallId: 'turn', capabilityId: 'external_agent.run', providerId: 'p', error: { code: 'x', message: 'quota' }, output: { assistantMessage: 'Scaffolded and inspected.' } })
  j.add('run.failed', { reason: 'quota' })
  return { name: 'codex', events: j.events, subagents: ['th_a', 'th_b', 'th_root'] }
}

// ── Codevalanche's own tools, approvals, questions, budget, interruption ──
function kernel() {
  const j = journal('run_kernel')
  j.add('run.started', started('D:/work/site/', 'native'))
  j.add('tool.requested', { toolCallId: 't1', capabilityId: 'terminal.exec', providerId: 'local', input: { command: 'cmd /c "npm test"' } })
  j.add('tool.started', { toolCallId: 't1', capabilityId: 'terminal.exec', startedAt: '2026-10-29T09:00:02.000Z' })
  j.add('tool.stdout', { toolCallId: 't1', capabilityId: 'terminal.exec', chunk: 'PASS a.test.ts\r\n' })
  j.add('tool.stderr', { toolCallId: 't1', capabilityId: 'terminal.exec', chunk: 'FAIL D:\\work\\site\\b.test.ts\n' })
  j.add('tool.exited', { toolCallId: 't1', capabilityId: 'terminal.exec', exitCode: 1 })
  j.add('tool.resolved', { toolCallId: 't1', capabilityId: 'terminal.exec', providerId: 'local', output: {} })
  j.add('tool.requested', { toolCallId: 't2', capabilityId: 'fs.read_file', providerId: 'local', input: { path: 'D:\\work\\site\\README.md' } })
  j.add('tool.failed', { toolCallId: 't2', capabilityId: 'fs.read_file', providerId: 'local', error: { code: 'ENOENT', message: 'File not found: D:\\work\\site\\README.md' } })
  for (const [id, cap, input] of [['t3', 'fs.write_file', { path: 'D:/work/site/.env' }], ['t4', 'fs.search', { query: 'TODO', path: 'D:/work/site' }], ['t5', 'web.fetch', { url: 'https://x.dev' }], ['t6', 'browser', { action: 'screenshot' }], ['t7', 'mcp.call', { toolName: 'preview_open', serverId: 'srv', arguments: { url: 'http://127.0.0.1:3000' } }], ['t8', 'git.status', {}], ['t9', 'custom.cap', {}], ['t10', 'planner.propose', {}]] as const) {
    j.add('tool.requested', { toolCallId: id, capabilityId: cap, providerId: 'local', input })
  }
  j.add('tool.stdout', { toolCallId: 't3', capabilityId: 'fs.write_file', chunk: 'SECRET=1' })
  j.add('approval.requested', { approvalId: 'ap1', toolCallId: 't1', scope: 'terminal.exec', nativeRequest: { commandPreview: 'pwsh -NoProfile -Command "Remove-Item dist -Recurse"' } })
  j.add('approval.granted', { approvalId: 'ap1' })
  j.add('approval.requested', { approvalId: 'ap2', nativeRequest: { computerUse: { application: 'Calculator' } } })
  j.add('approval.rejected', { approvalId: 'ap2' })
  j.add('approval.requested', { approvalId: 'ap3' })
  j.add('user_question.requested', { requestId: 'q1', questions: [{ id: 'framework', prompt: 'Which framework?', options: [{ id: 'react', label: 'React' }, { id: 'vue', label: 'Vue' }, { id: 'x', label: '' }] }, { header: 'Styling', options: [{ id: 'tw', label: 'Tailwind' }] }, 'junk'] })
  j.add('user_question.resume_started', { requestId: 'q1' })
  j.add('user_question.answered', { requestId: 'q1', answers: { framework: { selectedOptionIds: ['vue'], freeText: '  with TS ' }, 1: { selectedOptionIds: [] } } })
  j.add('user_question.requested', { requestId: 'q2', questions: [{ prompt: 'Deploy now?' }] })
  j.add('user_question.timed_out', { requestId: 'q2' })
  j.add('budget.updated', { budgetId: 'run.steps', severity: 'warning', current: 80, limit: 100, message: '  Run is at 80% of its step limit.  ' })
  j.add('budget.updated', { budgetId: 'workspace.tokens', severity: 'blocked', current: 1000000, limit: 1000000, message: 'Workspace token budget reached.' })
  j.add('budget.updated', { budgetId: 'run.tokens', severity: 'ok', current: 1, limit: 2, message: 'fine' })
  j.add('tool.failed', { toolCallId: 'turn', capabilityId: 'external_agent.run', error: { code: 'external_agent_interrupted_by_runtime_restart', message: 'restart' } })
  j.add('run.recovery.decision', { decision: 'continue' })
  j.add('tool.requested', { toolCallId: 't11', capabilityId: 'terminal.exec', providerId: 'local', input: { command: ['powershell', '-ExecutionPolicy', 'Bypass', '-File', 'build.ps1'] } })
  j.add('run.cancelled', { reason: 'user' })
  j.add('tool.requested', { toolCallId: 't12', capabilityId: 'terminal.exec', providerId: 'local', input: { command: 'echo late' } })
  return { name: 'kernel', events: j.events, subagents: [] }
}

// ── Gemini CLI, ZCode, DeepSeek ───────────────────────────────────────────
function gemini() {
  const j = journal('run_gemini')
  j.add('run.started', started('/srv/app', 'gemini-cli')); harnessTurn(j)
  const lines = [
    { type: 'init', session_id: 's' },
    { type: 'tool_use', tool_name: 'run_shell_command', tool_id: 'g1', parameters: { command: 'npm run build', description: 'Build the app', is_background: false }, timestamp: '2026-10-29T09:01:00.000Z' },
    { type: 'tool_result', tool_id: 'g1', status: 'success', output: 'built in 2s', timestamp: '2026-10-29T09:01:02.500Z' },
    { type: 'tool_use', tool_name: 'read_file', tool_id: 'g2', parameters: { file_path: '/srv/app/src/a.ts' } },
    { type: 'tool_result', tool_id: 'g2', status: 'error', error: { type: 'x', message: 'no such file' } },
    { type: 'tool_use', tool_name: 'web_fetch', tool_id: 'g3', parameters: { prompt: 'Summarize https://vitejs.dev/guide/ and (https://x.y)' } },
    { type: 'tool_use', tool_name: 'invoke_agent', tool_id: 'g4', parameters: { agent_name: 'codebase_investigator', prompt: '  Find the router  ' } },
    { type: 'tool_result', tool_id: 'g4', status: 'success', output: '  The router lives in src/router.ts  ' },
    { type: 'tool_use', tool_name: 'read_many_files', tool_id: 'g5', parameters: { include: ['a.ts', 3, 'b.ts'] } },
    { type: 'tool_use', tool_name: 'my_mcp_tool', tool_id: 'g6', parameters: { query: 'weather' } },
    { type: 'tool_use', tool_name: 'grep_search', tool_id: 'g7', parameters: { pattern: 'useState', dir_path: '/srv/app/src' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n'
  const cut = Math.floor(lines.length / 3)
  for (const chunk of [lines.slice(0, cut), lines.slice(cut, cut * 2), lines.slice(cut * 2)]) j.add('tool.stdout', { toolCallId: 'turn', capabilityId: 'external_agent.run', chunk })
  j.add('run.finished', {})
  return { name: 'gemini', events: j.events, subagents: ['g4'] }
}
function zcode() {
  const j = journal('run_zcode')
  j.add('run.started', started('/srv/z', 'zcode')); harnessTurn(j)
  const z = (type: string, payload: unknown, timestamp?: number) => j.add('evidence.added', evidence(JSON.stringify({ harnessId: 'zcode', type, payload, ...(timestamp !== undefined ? { timestamp } : {}) })))
  z('tool.updated', { kind: 'scheduled', toolCallId: 'z1', toolName: 'Bash', input: { command: 'ls -la /srv/z', description: 'List files' } })
  z('tool.updated', { kind: 'result', toolCallId: 'z1', result: { success: true, content: [{ type: 'text', text: 'total 0' }, 'tail'] } })
  z('tool.updated', { kind: 'scheduled', toolCallId: 'z2', toolName: 'Edit', inputOmitted: true })
  z('model.streaming', { kind: 'tool_call', toolCallId: 'z2', toolName: 'Edit', input: { file_path: '/srv/z/a.ts' } })
  z('tool.updated', { kind: 'error', toolCallId: 'z2', error: { type: 'UserCancelled', message: 'cancelled by user' } })
  z('model.streaming', { kind: 'tool_call', toolCallId: 'za', toolName: 'Agent', input: { description: 'Explore repo', subagent_type: 'explorer', prompt: 'Look around' } }, Date.parse('2026-10-29T09:02:00.000Z'))
  z('tool.updated', { kind: 'scheduled', toolCallId: 'za', toolName: 'Agent', input: {} })
  z('tool.updated', { kind: 'scheduled', source: 'subagent', parentToolCallId: 'za', childToolCallId: 'zc1', toolCallId: 'x', agentType: 'explorer', toolName: 'Grep', input: { pattern: 'main', path: '/srv/z' } })
  z('tool.updated', { kind: 'result', source: 'subagent', parentToolCallId: 'za', childToolCallId: 'zc1', toolCallId: 'x', result: { success: true, content: 'main.ts:1' } })
  z('tool.updated', { kind: 'scheduled', source: 'subagent', parentToolCallId: 'za', childToolCallId: 'zc2', toolName: 'Read', input: { file_path: '/srv/z/main.ts' } })
  z('tool.updated', { kind: 'error', source: 'subagent', parentToolCallId: 'za', childToolCallId: 'zc2', error: { message: 'denied' } })
  z('tool.updated', { kind: 'result', toolCallId: 'za', duration: 12345.4, result: { success: true, content: 'Repo explored: entry is main.ts' } }, Date.parse('2026-10-29T09:02:30.000Z'))
  z('tool.updated', { kind: 'scheduled', toolCallId: 'zb', toolName: 'Agent', input: { description: 'Background job', run_in_background: true } })
  z('tool.updated', { kind: 'result', toolCallId: 'zb', result: { success: true, content: 'launched' } })
  j.add('run.finished', {})
  return { name: 'zcode', events: j.events, subagents: ['za', 'zb'] }
}
function deepseek() {
  const j = journal('run_deepseek')
  j.add('run.started', started('/srv/d', 'deepseek-harness')); harnessTurn(j)
  const u = (update: unknown) => j.add('evidence.added', evidence(semantic('deepseek-harness', 'session/update', { type: 'session/update', sessionId: 's', update })))
  u({ sessionUpdate: 'tool_call', toolCallId: 'a1', title: 'Run tests', kind: 'execute', status: 'pending', rawInput: { command: 'pytest -q' } })
  u({ sessionUpdate: 'tool_call_update', toolCallId: 'a1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: '3 passed' } }] })
  u({ sessionUpdate: 'tool_call', toolCallId: 'a2', kind: 'read', locations: [{ path: '/srv/d/x.py' }] })
  u({ sessionUpdate: 'tool_call_update', toolCallId: 'a2', title: 'Read x.py', status: 'failed', rawOutput: 'permission denied' })
  u({ sessionUpdate: 'tool_call', toolCallId: 'a3', kind: 'search', rawInput: { query: 'def main' } })
  u({ sessionUpdate: 'tool_call', toolCallId: 'a4', kind: 'think', title: 'Thinking', rawInput: { note: 'n' } })
  u({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hi' } })
  j.add('run.finished', {})
  return { name: 'deepseek', events: j.events, subagents: [] }
}

// ── bounds ─────────────────────────────────────────────────────────────────
function large() {
  const j = journal('run_large')
  j.add('run.started', started(ROOT_POSIX, 'codex')); harnessTurn(j)
  const big = 'x'.repeat(1200)
  for (let i = 0; i < 330; i += 1) {
    const out = i % 7 === 0 ? `${longOutput(80)}\n${big}` : i % 11 === 0 ? `emoji ${'😀'.repeat(200)}` : `ok ${i}`
    j.add('evidence.added', evidence(semantic('codex', 'item/completed', { item: { type: 'commandExecution', id: `c${i}`, command: `echo ${i} ${'arg '.repeat(i % 5 === 0 ? 150 : 1)}`, status: 'completed', exitCode: 0, aggregatedOutput: out } })), 5)
    if (i % 2 === 0) j.add('evidence.added', evidence(semantic('codex', 'item/completed', { item: { type: 'agentMessage', id: `m${i}`, text: `Step ${i} notes ${'word '.repeat(i % 9 === 0 ? 1200 : 20)}` } })), 5)
  }
  // One huge streamed chunk in tail mode, one long line, one open row.
  j.add('tool.requested', { toolCallId: 'huge', capabilityId: 'terminal.exec', providerId: 'local', input: { command: 'npm install' } })
  j.add('tool.stdout', { toolCallId: 'huge', capabilityId: 'terminal.exec', chunk: longOutput(3000, 'npm http fetch GET 200') + '\npartial' })
  j.add('tool.stdout', { toolCallId: 'huge', capabilityId: 'terminal.exec', chunk: '\r' })
  j.add('tool.stdout', { toolCallId: 'huge', capabilityId: 'terminal.exec', chunk: 'redrawn ' + 'y'.repeat(700) })
  j.add('evidence.added', evidence(semantic('codex', 'item/started', { item: { type: 'commandExecution', id: 'open', command: 'sleep 100', status: 'inProgress' } })), 5)
  return { name: 'large', events: j.events, subagents: [] }
}
function errors() {
  const j = journal('run_errors')
  j.add('run.started', started('/e', 'codex')); harnessTurn(j)
  j.add('evidence.added', evidence(semantic('codex', 'item/started', { item: { type: 'commandExecution', id: 'bad', command: 'ls' }, startedAtMs: 1e17 })))
  j.add('evidence.added', evidence(JSON.stringify({ format: 'codevalanche.codex_subagent_thread_event.v1', threadId: 'th_x', method: 'thread/tokenUsage/updated', tokenUsage: { last: 1 } })))
  return { name: 'errors', events: j.events, subagents: ['th_x'] }
}
function zcodeTime() {
  const j = journal('run_ztime')
  j.add('run.started', started('/srv/z', 'zcode')); harnessTurn(j)
  j.add('evidence.added', evidence(JSON.stringify({ harnessId: 'zcode', type: 'model.streaming', timestamp: 9e15, payload: { kind: 'tool_call', toolCallId: 'za', toolName: 'agent', input: {} } })))
  return { name: 'zcode-time', events: j.events, subagents: ['za'] }
}
function legacy() {
  // Old `exec --json` spelling, unmarked stdout evidence, a payloadV 0 resolution, a second run's event and a lone surrogate.
  const j = journal('run_legacy')
  j.add('run.started', started('', 'codex'))
  j.add('evidence.added', evidence(semantic('creator', 'item.started', {})))
  j.add('evidence.added', evidence(semantic('codex', 'item.started', { item: { type: 'command_execution', id: 'o1', command: 'ls', status: 'in_progress' } })))
  j.add('evidence.added', evidence(semantic('codex', 'item.completed', { item: { type: 'command_execution', id: 'o1', command: 'ls', status: 'completed', exit_code: 2, aggregated_output: 'a\nb', duration_ms: 12 } })))
  j.add('evidence.added', { kind: 'stdout', content: semantic('codex', 'item/completed', { item: { type: 'agentMessage', id: 'mm', text: 'unmarked' } }), stdoutLine: true })
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { id: 'q', content: [{ type: 'text', text: 'cut \ud83d here' }] }, parent_tool_use_id: null })))
  j.events.push({ v: 1, runId: 'other_run', seq: j.events.length + 1, ts: '2026-10-29T10:00:00.000Z', kind: 'tool.requested', payloadV: 1, payload: { toolCallId: 'o', capabilityId: 'terminal.exec', input: { command: 'nope' } } })
  j.add('tool.resolved', { toolCallId: 'turn', capabilityId: 'external_agent.run', result: { assistantMessage: 'old' } })
  j.add('run.finished', {})
  return { name: 'legacy', events: j.events, subagents: [] }
}


// ── text policies: shells, environment values, roots, secrets, units, dates ──
function variety() {
  const j = journal('run_variety')
  j.add('run.started', started('C:/Users/Ana/My Proj/', 'claude-cli')); harnessTurn(j)
  const commands = [
    'cmd /k "dir C:\\Users\\Ana\\My Proj\\src"', 'cmd /q /c echo hi', 'cmd dir', 'powershell -EncodedCommand ZQBjAGgAbwA=', 'pwsh -ep Bypass -wd C:\\x -c "Get-ChildItem env:"',
    'bash -lc "powershell -Command \\"npm ci\\""', 'sh -o pipefail -c "make all"', 'zsh script.sh', 'bash -- -c x', 'bash -c "unterminated', 'fish --login -c \'echo $HOME\'',
    'echo %OPENAI_API_KEY%', 'python -c "import os; print(os.environ)"', 'grep -rn process.env src', 'type .env.production', 'cat config/.env', 'cat .envrc', 'printenv PATH', 'export -p', 'declare -x', 'gci -Path env:', '[Environment]::GetEnvironmentVariables()', 'node -e "console.log(process.env.X)"', 'echo $env:HOME && ls', 'git grep getenv(', 'getenv ( "X" )',
    'curl -H "Authorization: Bearer abc.def-ghi" https://api.x', 'export GITHUB_TOKEN=ghp_123456789012345678901234567890', '$env:OPENAI_API_KEY = "sk-123456789012345678901234"', 'set MY_SECRET=hunter2 && run', 'node app.js --key AIzaSyA1234567890123456789012345678901234',
    'grep "API_KEY=" .', 'echo FOO="API_KEY="', 'ls "C:\\Users\\ANA\\my proj\\src" C:/Users/Ana/My Proj', 'cat C:/Users/Ana/My Projector/x', 'cd "C:/Users/Ana/My Proj"', 'echo ' + '😀'.repeat(250), 'echo \u001b[31mred\u001b[0m\ttab\u000bvt',
  ]
  const blocks = commands.map((command, i) => ({ type: 'tool_use', id: `b${i}`, name: 'Bash', input: { command, description: i % 3 === 0 ? `Step ${i}\nwith   spaces` : undefined } }))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { content: blocks }, parent_tool_use_id: null })))
  const outputs = [
    '{"api_key":"sk-abcdef123456","name":"x"}', 'Authorization: Bearer xyz.abc', 'token = "abcdefghijklmnop"', 'C:\\Users\\Ana\\My Proj\\src\\a.ts:1:1 error', '\n\n\nlast\n\n', 'a\r\nb\r\n', 'progress 1\rprogress 2\rprogress 3', '😀'.repeat(400), 'x'.repeat(299) + '😀tail', '\u001b]0;title\u0007visible', '',
  ]
  j.add('evidence.added', evidence(JSON.stringify({ type: 'user', message: { content: commands.map((_, i) => ({ type: 'tool_result', tool_use_id: `b${i}`, content: outputs[i % outputs.length], is_error: i % 5 === 4 })) }, parent_tool_use_id: null })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'anonymous one' }] }, parent_tool_use_id: null })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'anonymous two ' + 'é😀'.repeat(2100) }] }, parent_tool_use_id: null })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'result', is_error: true, result: 'boom' })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual', post_tokens: 31000 } })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'compact_boundary' })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: '1e3', post_tokens: 0x10 } })))
  // Harness timestamps in other spellings (Gemini's own clock).
  for (const [i, timestamp] of ['2026-10-29T09:01:00Z', '2026-10-29T11:01:00.5+02:00', '2026-10-29', 'Thu, 29 Oct 2026 09:01:00 GMT', 'yesterday', '+002026-10-29T09:01:00.123456Z', '2026-02-30T00:00:00Z'].entries()) {
    j.add('tool.stdout', { toolCallId: 'turn', capabilityId: 'external_agent.run', chunk: JSON.stringify({ type: 'tool_use', tool_name: 'list_directory', tool_id: `ts${i}`, parameters: { dir_path: 'C:/Users/Ana/My Proj/src' }, timestamp }) + '\n' })
    j.add('tool.stdout', { toolCallId: 'turn', capabilityId: 'external_agent.run', chunk: JSON.stringify({ type: 'tool_result', tool_id: `ts${i}`, status: 'success', output: 'ok', timestamp: '2026-10-29T09:05:00.000Z' }) + '\n' })
  }
  j.add('tool.failed', { toolCallId: 'turn', capabilityId: 'external_agent.run', error: { code: 'external_agent_interrupted_by_runtime_restart' } })
  j.add('tool.failed', { toolCallId: 'turn', capabilityId: 'external_agent.run', error: { code: 'external_agent_interrupted_by_runtime_restart' } })
  j.add('run.recovery.decision', { decision: 'repeat', handoffRunId: 'run_next' })
  j.add('run.recovery.decision', { decision: 'repeat' })
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { id: 'after', content: [{ type: 'tool_use', id: 'late', name: 'LS', input: { path: 'C:/Users/Ana/My Proj' } }] }, parent_tool_use_id: null })))
  j.add('run.finished', {})
  j.add('run.failed', {})
  return { name: 'variety', events: j.events, subagents: [] }
}
function outputBudget() {
  const j = journal('run_budget')
  j.add('run.started', started('/b', 'codex')); harnessTurn(j)
  const line = (i: number) => `${i}:` + 'z'.repeat(306)
  for (let i = 0; i < 36; i += 1) j.add('evidence.added', evidence(semantic('codex', 'item/completed', { item: { type: 'fileChange', id: `f${i}`, status: 'completed', changes: [{ path: `/b/f${i}.ts`, kind: { type: 'update' }, diff: Array.from({ length: 44 }, (_, k) => line(k)).join('\n') }] } })), 3)
  j.add('evidence.added', evidence(semantic('codex', 'item/started', { item: { type: 'commandExecution', id: 'r1', command: 'tail -f log', status: 'inProgress' } })), 3)
  j.add('evidence.added', evidence(semantic('codex', 'item.updated', { item: { type: 'commandExecution', id: 'r1', status: 'inProgress', aggregatedOutput: 'tick 1' } })), 3)
  j.add('evidence.added', evidence(semantic('codex', 'item/autoApprovalReview/completed', { targetItemId: 'r1', review: { status: 'inProgress' } })), 3)
  j.add('evidence.added', evidence(semantic('codex', 'item/completed', { item: { type: 'commandExecution', id: 'r2', command: 'x', status: 'success', exitCode: 3 } })), 3)
  return { name: 'output-budget', events: j.events, subagents: [] }
}
function manyAgents() {
  const j = journal('run_agents')
  j.add('run.started', started('/m', 'claude-cli')); harnessTurn(j)
  for (let i = 0; i < 70; i += 1) j.add('evidence.added', evidence(semantic('codex', 'item/completed', { item: { type: 'collabAgentToolCall', id: `s${i}`, tool: 'spawnAgent', prompt: `task ${i}`, receiverThreadIds: [`t${i}`] } })), 2)
  const blocks = Array.from({ length: 40 }, (_, i) => ({ type: 'tool_use', id: `ag${i}`, name: i % 2 ? 'Agent' : 'Task', input: { description: `Agent ${i}`, prompt: `Do ${i}` } }))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { id: 'p', content: blocks }, parent_tool_use_id: null })))
  for (let i = 0; i < 40; i += 3) j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: `k${i}`, tool_use_id: `ag${i}`, status: ['failed', 'stopped', 'killed', 'completed'][i % 4], usage: { total_tokens: 100 + i } })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { id: 'n1', model: '<synthetic>', content: [{ type: 'tool_use', id: 'nested', name: 'Task', input: { description: 'Nested', subagent_type: 'helper' } }] }, parent_tool_use_id: 'ag39' })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { id: 'n2', model: 'claude-opus-4', usage: { output_tokens: 5 }, content: [{ type: 'text', text: 'nested words' }] }, parent_tool_use_id: 'nested' })))
  j.add('evidence.added', evidence(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'nested', content: 'Nested result' }, { type: 'tool_result', tool_use_id: 'ag38', content: [{ type: 'text', text: 'Report delivered to the parent.' }] }] }, parent_tool_use_id: null, tool_use_result: { totalTokens: 1 } })))
  j.add('run.cancelled', {})
  return { name: 'many-agents', events: j.events, subagents: ['ag0', 'ag38', 'ag39', 'nested', 'ag12', 't63', 't64'] }
}


// ── a valid journal for the runs service's store (rootRef `local:/fixture`) ──
function storeScenario() {
  const j = journal('run_store')
  j.add('run.started', { ...started('/fixture', 'claude-cli'), engine: undefined })
  harnessTurn(j)
  const turn = { toolCallId: 'turn', capabilityId: 'external_agent.run', providerId: 'p' }
  const e = (frame: unknown) => j.add('evidence.added', { ...turn, ...evidence(JSON.stringify(frame)) })
  e({ type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: 'Checking the tests.' }, { type: 'tool_use', id: 'b1', name: 'Bash', input: { command: 'cd /fixture && npm test', description: 'Run tests' } }] }, parent_tool_use_id: null })
  e({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b1', content: 'PASS /fixture/src/a.test.ts\n1 passed' }] }, parent_tool_use_id: null })
  e({ type: 'assistant', message: { id: 'm2', content: [{ type: 'tool_use', id: 'ag', name: 'Agent', input: { description: 'Audit', subagent_type: 'auditor', prompt: 'Audit the tests' } }] }, parent_tool_use_id: null })
  e({ type: 'assistant', message: { id: 's1', model: 'claude-haiku-4', content: [{ type: 'tool_use', id: 'sr', name: 'Read', input: { file_path: '/fixture/src/a.test.ts' } }] }, parent_tool_use_id: 'ag' })
  e({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'sr', content: 'test("a")' }] }, parent_tool_use_id: 'ag' })
  e({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'ag', content: 'Tests look complete.\n<usage>total_tokens: 777\nduration_ms: 1500</usage>' }] }, parent_tool_use_id: null })
  e({ type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: 'All tests pass.' }] }, parent_tool_use_id: null })
  j.add('tool.resolved', { ...turn, output: { assistantMessage: 'All tests pass.' } })
  j.add('run.finished', {})
  return { name: 'store', events: j.events, subagents: ['ag'] }
}


// ── seeded differential journals: every reader, tricky strings, random order ──
function fuzz(seed: number) {
  let state = seed >>> 0
  const rnd = () => { state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x9e3779b9) >>> 0; state = (state ^ (state >>> 13)) >>> 0; return state / 4294967296 }
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rnd() * list.length)]!
  const root = pick(['C:/Work/App', '/home/u/app', 'D:\\Repo\\Site\\', '/srv/ſpace/K'])
  const strings = ['', ' ', 'ſecret word', 'Kelvin K', 'API_KEY=abc123', "export SECRET_TOKEN='a b'", 'Authorization: bearer abc.def', 'sk-' + 'a'.repeat(24), `${root}/src/main.ts`, `${root.toUpperCase()}\\SRC\\x.ts`, `"${root}"`, 'line\u2028sep', '\ufeff padded \ufeff', 'nel\u0085x', 'é😀ü', '😀'.repeat(3), '\u001b[2Kclear', 'ctl\u0001\u0002x', '"quoted"', "'single'", 'back\\slash', '.env', 'echo $env:X', 'x'.repeat(450), '{"password":"hunter2","ok":1}', 'token: abcdefghijklmnopqrstuvwxyz', 'cmd /c "dir"', 'bash -lc "ls -la"', 'Get-ChildItem env:', 'a\r\nb\rc\n', 'ID: task_9 started']
  const str = () => pick(strings) + (rnd() < 0.3 ? pick(strings) : '')
  const j = journal(`run_fuzz_${seed}`)
  j.add('run.started', started(root, pick(['claude-cli', 'codex', 'gemini-cli', 'zcode', 'deepseek-harness', ''])))
  harnessTurn(j)
  const ids = ['a', 'b', 'c', 'd', 'e']
  const id = () => pick(ids)
  const claudeTools = ['Bash', 'Read', 'Edit', 'Write', 'MultiEdit', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'Agent', 'Task', 'TodoWrite', 'mcp__srv__browser_click', 'mcp__srv__approval_prompt', 'mcp__x__do', 'SubagentHandback', 'Other']
  const input = () => ({ command: str(), description: str(), file_path: str(), path: str(), pattern: str(), url: str(), query: str(), prompt: str(), subagent_type: str(), run_in_background: rnd() < 0.3, message: str() })
  const parent = () => rnd() < 0.25 ? `tu_${id()}` : null
  const gens: Array<() => void> = [
    () => j.add('evidence.added', evidence(JSON.stringify({ type: 'assistant', message: { id: rnd() < 0.2 ? undefined : `m_${id()}`, model: pick(['claude-x', '<synthetic>', undefined]), usage: rnd() < 0.5 ? { input_tokens: Math.floor(rnd() * 900), output_tokens: 7 } : undefined, content: [{ type: 'text', text: str() }, { type: 'tool_use', id: `tu_${id()}`, name: pick(claudeTools), input: input() }] }, parent_tool_use_id: parent() }))),
    () => j.add('evidence.added', evidence(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `tu_${id()}`, content: rnd() < 0.5 ? str() : [{ type: 'text', text: str() }], is_error: rnd() < 0.3 }] }, parent_tool_use_id: parent(), tool_use_result: rnd() < 0.3 ? { totalTokens: 12, status: pick(['completed', 'async_launched']) } : undefined }))),
    () => j.add('evidence.added', evidence(JSON.stringify({ type: 'system', subtype: pick(['task_started', 'task_progress', 'task_notification', 'task_updated', 'compact_boundary']), task_id: `k_${id()}`, tool_use_id: rnd() < 0.5 ? `tu_${id()}` : undefined, summary: str(), status: pick(['completed', 'failed', 'stopped']), patch: { status: 'killed' }, usage: { total_tokens: 5 }, compact_metadata: { trigger: 'auto', pre_tokens: 9 } }))),
    () => j.add('evidence.added', evidence(JSON.stringify({ type: 'result', is_error: rnd() < 0.2, result: str() }))),
    () => j.add('evidence.added', evidence(semantic('codex', pick(['item/started', 'item/completed', 'item.updated']), { item: { type: pick(['commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageView', 'agentMessage', 'userMessage', 'contextCompaction', 'subAgentActivity', 'collabAgentToolCall', 'reasoning']), id: `ci_${id()}`, command: rnd() < 0.5 ? str() : [str(), str()], commandActions: rnd() < 0.3 ? [{ type: pick(['read', 'search', 'unknown']), command: str(), path: str() }] : undefined, aggregatedOutput: str(), exitCode: pick([0, 1, undefined]), status: pick(['completed', 'inProgress', 'failed', 'declined']), changes: [{ path: str(), kind: pick(['add', 'delete', 'update']), diff: str() }], text: str(), clientId: rnd() < 0.3 ? `s_${id()}` : undefined, content: [{ type: 'text', text: str() }], tool: pick(['spawnAgent', 'wait', 'browser_open', 'sendInput', 'closeAgent']), arguments: { url: str() }, agentThreadId: `th_${id()}`, agentPath: pick(['/root', '/root/x', '']), kind: pick(['started', 'completed', 'interrupted']), receiverThreadIds: [`th_${id()}`], prompt: str(), agentsStates: { [`th_${id()}`]: { status: pick(['completed', 'errored', 'running', 'notFound']), message: str() } } } }))),
    () => j.add('evidence.added', evidence(semantic('codex', pick(['item/commandExecution/outputDelta', 'item/autoApprovalReview/completed', 'guardianWarning', 'warning', 'thread/tokenUsage/updated']), { itemId: `ci_${id()}`, delta: str(), targetItemId: `ci_${id()}`, review: { status: pick(['denied', 'approved', 'timedOut']), rationale: str() }, action: { type: 'command', command: str() }, message: str(), tokenUsage: { last: { totalTokens: Math.floor(rnd() * 1e5) } } }))),
    () => j.add('evidence.added', evidence(JSON.stringify({ format: 'codevalanche.codex_subagent_thread_event.v1', threadId: `th_${id()}`, method: pick(['thread/started', 'turn/started', 'turn/completed', 'item/completed', 'thread/tokenUsage/updated']), turnId: 't', item: { type: 'commandExecution', id: `x_${id()}`, command: str(), status: 'completed', aggregatedOutput: str() }, turn: { id: `t${id()}`, durationMs: Math.floor(rnd() * 900) }, thread: { agentNickname: str(), parentThreadId: `th_${id()}` }, tokenUsage: { total: { totalTokens: Math.floor(rnd() * 900) } } }))),
    () => j.add('tool.requested', { toolCallId: `n_${id()}`, capabilityId: pick(['terminal.exec', 'fs.read_file', 'fs.edit_file', 'web.search', 'preview', 'git.diff', 'x.y']), providerId: 'l', input: { command: str(), path: str(), query: str(), url: str() } }),
    () => j.add(pick(['tool.started', 'tool.stdout', 'tool.stderr', 'tool.exited', 'tool.resolved', 'tool.failed']), { toolCallId: `n_${id()}`, capabilityId: 'terminal.exec', chunk: str(), exitCode: pick([0, 2, 1.5]), error: rnd() < 0.5 ? { message: str() } : str(), startedAt: pick(['', '2026-10-29T09:00:00Z', 'bad']) }),
    () => j.add(pick(['approval.requested', 'approval.granted', 'approval.rejected']), { approvalId: `ap_${id()}`, nativeRequest: { commandPreview: str() } }),
    () => j.add(pick(['user_question.requested', 'user_question.answered', 'user_question.cancelled']), { requestId: `q_${id()}`, questions: [{ id: 'q', prompt: str(), options: [{ id: 'o', label: str() }] }], answers: { q: { selectedOptionIds: ['o'], freeText: str() } } }),
    () => j.add('tool.stdout', { toolCallId: 'turn', capabilityId: 'external_agent.run', chunk: rnd() < 0.3 ? JSON.stringify({ format: 'codevalanche.harness_steer_delivered.v1', messageId: `s_${id()}` }) : JSON.stringify({ type: pick(['tool_use', 'tool_result']), tool_name: pick(['run_shell_command', 'invoke_agent', 'replace', 'google_web_search']), tool_id: `g_${id()}`, parameters: { command: str(), agent_name: str(), prompt: str(), query: str() }, status: pick(['success', 'error']), output: str() }) + (rnd() < 0.7 ? '\n' : '') }),
    () => j.add('evidence.added', evidence(JSON.stringify({ harnessId: 'zcode', type: pick(['tool.updated', 'model.streaming']), payload: { kind: pick(['scheduled', 'result', 'error', 'tool_call']), toolCallId: `z_${id()}`, toolName: pick(['Bash', 'Agent', 'Read']), input: input(), source: rnd() < 0.3 ? 'subagent' : undefined, parentToolCallId: `z_${id()}`, childToolCallId: `zc_${id()}`, agentType: str(), result: { success: rnd() < 0.7, content: str() }, error: { message: str() } } }))),
    () => j.add('evidence.added', evidence(semantic('deepseek-harness', 'session/update', { update: { sessionUpdate: pick(['tool_call', 'tool_call_update']), toolCallId: `acp_${id()}`, title: str(), kind: pick(['execute', 'read', 'edit', 'search', 'fetch', 'other']), status: pick(['pending', 'completed', 'failed']), rawInput: { command: str(), path: str() }, content: [{ type: 'content', content: { type: 'text', text: str() } }] } }))),
    () => j.add('budget.updated', { budgetId: pick(['run.steps', 'run.tokens', 'workspace.tokens']), severity: pick(['warning', 'blocked', 'ok']), current: 5, limit: 10, message: str() }),
  ]
  const count = 25 + Math.floor(rnd() * 30)
  for (let i = 0; i < count; i += 1) pick(gens)()
  if (rnd() < 0.7) j.add(pick(['run.finished', 'run.failed', 'run.cancelled']), {})
  const subs = [...new Set(['tu_a', 'tu_b', 'th_a', 'th_c', 'z_a', 'g_b', ' tu_c '])]
  return { name: `fuzz-${seed}`, events: j.events, subagents: subs }
}

const scenarios = [claude(), codex(), kernel(), gemini(), zcode(), deepseek(), large(), errors(), zcodeTime(), legacy(), variety(), outputBudget(), manyAgents(), storeScenario(), ...Array.from({ length: 40 }, (_, i) => fuzz(i + 1))]
function route(events: Ev[], runId: string, search: string) {
  const input: Record<string, string> = {}
  for (const [key, value] of new URL(`http://127.0.0.1/api${search}`).searchParams) if (!Object.prototype.hasOwnProperty.call(input, key)) input[key] = value
  try {
    if (events.length === 0) return { status: 404, body: { ok: false, error: 'run_not_found' } }
    const subagentId = input.subagent?.trim().slice(0, 200) ?? ''
    if (subagentId) {
      const transcript = subagents.foldCodevalancheAgentSubagentTranscript(events as never, subagentId)
      if (!transcript) return { status: 404, body: { ok: false, error: 'subagent_not_found' } }
      return { status: 200, body: { ok: true, runId, transcript } }
    }
    if (input.subagents === 'summary') return { status: 200, body: { ok: true, runId, subagents: subagents.foldCodevalancheAgentSubagentSummaries(events as never) } }
    return { status: 200, body: { ok: true, runId, steps: steps.foldCodevalancheAgentRunSteps(events as never) } }
  } catch (error) {
    return { status: 500, body: { ok: false, error: error instanceof Error ? error.message : 'unknown_error' } }
  }
}
const out = scenarios.map((scenario) => {
  const runId = scenario.events[0]!.runId
  const searches = ['', '?subagents=summary', '?subagent=missing', '?subagents=summary&subagent=', ...scenario.subagents.map((id) => `?subagent=${encodeURIComponent(id)}`)]
  return {
    name: scenario.name,
    runId,
    events: scenario.events,
    cases: searches.map((search) => {
      const answer = route(scenario.events, runId, search)
      return { query: [...new URL(`http://127.0.0.1/api${search}`).searchParams], status: answer.status, raw: JSON.stringify(answer.body) }
    }),
  }
})
fs.writeFileSync('tests/fixtures/fn3-agent-runtime/steps-node.json', JSON.stringify({ format: 'fn3.steps-oracle.v1', scenarios: out }) + '\n')
console.log(out.map((s) => `${s.name}: ${s.events.length} events, ${s.cases.map((c) => c.status).join(',')}`).join('\n'))
