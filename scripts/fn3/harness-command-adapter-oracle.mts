// The incumbent command-adapter selection
// (lib/desktop/codevalancheDesktopHarnessCommandCatalog.ts,
// resolveCodevalancheHarnessCommandAdapter) for every registered harness
// against every driver id any harness binds, plus unknown ids, for the
// native table to compare with.
// Usage: node --experimental-strip-types harness-command-adapter-oracle.mts
const { CODEVALANCHE_HARNESS_REGISTRY } = await import('../../lib/ai/codevalancheHarnessRegistry.ts')
const { resolveCodevalancheHarnessCommandAdapter } = await import('../../lib/desktop/codevalancheDesktopHarnessCommandCatalog.ts')
const harnesses = [...CODEVALANCHE_HARNESS_REGISTRY.map(descriptor => descriptor.id), 'unknown-harness-id', '']
const drivers = new Set<string>(['', 'unknown-driver', 'creator-local', 'lmstudio'])
for (const descriptor of CODEVALANCHE_HARNESS_REGISTRY) {
  const bindings = descriptor.bindings
  for (const id of [...bindings.compatibleCloudDriverIds, ...bindings.localDispatchDriverIds, ...bindings.dispatchProviderIds]) drivers.add(id)
}
const rows = harnesses.flatMap(harnessId => [...drivers].sort().map(driverId => ({ harnessId, driverId, ...resolveCodevalancheHarnessCommandAdapter(harnessId, driverId) })))
process.stdout.write(JSON.stringify(rows))
