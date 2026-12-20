import { z } from 'zod/v4'

// Zod's optional JIT capability probe uses Function(). The static document's
// hash CSP forbids eval, so use Zod's supported interpreter for this renderer.
// This module is the mini application's exact `zod` alias: configuration runs
// before any shared schema construction and does not affect the web build.
z.config({ jitless: true })

export * from 'zod/v4'
export { default } from 'zod/v4'
