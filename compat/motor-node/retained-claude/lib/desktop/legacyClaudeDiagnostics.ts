import { debuglog } from 'node:util'

// The archive can diagnose recoverable failures without emitting credential or input data.
// Callers supply only a fixed operation name. Output is opt-in via NODE_DEBUG.
export const reportLegacyClaudeFailure = debuglog('codevalanche-legacy-claude')
