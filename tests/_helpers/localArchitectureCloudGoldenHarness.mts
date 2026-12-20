type GoldenLib = {
  deriveCodevalancheProviderInstance: (input: never) => { providerInstanceId: string }
  createCodevalancheCodexLocalEngineHome: (input: any) => Promise<{ home: string }>
  deriveCodevalancheDesktopCodexRuntimeIdentity: (input: never) => unknown
}

export async function loadCloudGoldenLib(libRoot: URL): Promise<GoldenLib> {
  const load = (relative: string) => import(new URL(relative, libRoot).href)
  const [derivation, home, identity] = await Promise.all([
    load("ai/codevalancheProviderConnectionDerivation.ts"),
    load("desktop/local-models/codexCliLocalEngineHome.ts"), load("desktop/codevalancheDesktopCodexRuntimeIdentity.ts"),
  ])
  return {
    deriveCodevalancheProviderInstance: derivation.deriveCodevalancheProviderInstance,
    createCodevalancheCodexLocalEngineHome: home.createCodevalancheCodexLocalEngineHome,
    deriveCodevalancheDesktopCodexRuntimeIdentity: identity.deriveCodevalancheDesktopCodexRuntimeIdentity,
  }
}
