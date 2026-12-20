import { isDeepStrictEqual } from 'node:util'

/** Normal sends bind the policy in the admitted tool input; queue sends also retain queueRequest. */
export function admittedPolicy(run) {
  const policies = []
  const queued = run.state?.workspace?.queueRequest
  if (queued && Object.hasOwn(queued, 'nativePermission')) policies.push(queued.nativePermission)
  for (const event of run.events ?? []) {
    const input = event.kind === 'tool.requested' ? event.payload?.input : undefined
    if (input && Object.hasOwn(input, 'nativePermission')) policies.push(input.nativePermission)
  }
  if (policies.some(policy => !isDeepStrictEqual(policy, policies[0]))) throw Error('Politica admisă diferă între cerere și invocările conservate.')
  return policies[0]
}
