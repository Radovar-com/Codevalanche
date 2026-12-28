# Harta codului

Un modul are un proprietar, un strat și un port public. Harta separă situația livrată de ținta de organizare: nu presupune că toate folderele propuse există deja. Pentru un fișier anume, căutați numele în inventarul de mai jos; prima coloană este calea de la baza main, iar a doua este locul livrat în acest lot.

## Straturile, de jos în sus

| Strat | Rol și loc | Poate importa |
| --- | --- | --- |
| 0 — contracte și tipuri | `lib/generated`, `lib/desktop/host-contract`, modulele `*Contract`, `*Types`, schemele Rust protocol/contract | Alte contracte; fără logică de produs, rute sau React |
| 1 — utilitare de bază | `lib/utils.ts`, `lib/jsonText.ts`, `lib/security`, primitive Rust text/hash/disc | Contracte și alte utilitare |
| 2 — adaptoare | `desktop/bridge`, `lib/desktop/*/server`, CLI-uri, disc, rețea, crate-uri host | Contracte și utilitare; fără componente React sau rute HTTP de produs |
| 3 — logica unei zone | `lib/desktop/<zonă>`, `lib/codevalanche/<zonă>`, `lib/agent`, `lib/ai` în rolurile descrise mai jos | Straturi inferioare și portul public al altei zone |
| 4 — rute API | `app/api` | Logica de produs și contractele; nu componente React |
| 5 — interfață | `app/studio`, `components`, `hooks`, `lib/ui` | Porturi browser, contracte și clienți API; nu implementări server |

O rută este transport HTTP, nu serviciu reutilizabil. O funcție server comună se extrage sub rută, iar interfața o cheamă prin clientul API. Importurile numai de tip nu execută cod, dar respectă în continuare proprietarul tipului. Importurile dinamice literale intră în graf; numele calculate și codul ascuns în șiruri sunt limite ale analizei statice.

## Zone și porturi publice

| Zonă | Folder / țintă | Ce conține | Intrare publică și consumatori |
| --- | --- | --- | --- |
| Chat | `lib/codevalanche/conversation`, **`lib/desktop/chat`**, `lib/desktop/conversation-import` | Conversații, atașamente, importuri și istoricul lor | `chat/index.ts` și `chat/server/index.ts`; chat UI prin browser, agenți și API prin server |
| Agenți | `lib/agent`; CLI-uri în `lib/desktop/agents` (țintă; autorități încă rezervate) | Execuție, pași, jurnal, reluare și control de tură | `agents/index.ts` și `agents/server/index.ts` (țintă); API și automatizări |
| Modele locale | **`lib/desktop/local-models`**; autorități mari rezervate la rădăcină | Modele, descoperire, procese, încărcare, compatibilitate și măsurători | `local-models/index.ts` pentru calcule browser; `local-models/server/index.ts` pentru API/adaptoare |
| Voce | **`lib/desktop/voice`**, `lib/codevalanche/voice` | Preferințe, captură, transcriere, sinteză și rezidența motorului | `voice/index.ts` pentru preferințe/client; `voice/server/index.ts` pentru beat/API |
| Limite | **`lib/desktop/limits`**, contracte comune rezervate în `lib/ai` | Cote, prospețimea semnalelor și bugete de rulare | `limits/index.ts` pentru afișare; `limits/server/index.ts` pentru citiri și probe |
| Setări | `lib/desktop/settings` și modulele rădăcină rezervate; țintă unică `settings` | Persistența și validarea preferințelor, migrarea lor | `settings/index.ts` browser și `settings/server/index.ts`; fiecare zonă își deține schema |
| Actualizări | **`lib/desktop/updates`**, `lib/desktop/whats-new` | Feed, descărcare, verificare și instalare | `updates/index.ts` și `updates/server/index.ts`; UI primește doar starea |
| Pluginuri | **`lib/desktop/plugins`**, module MCP existente | Instalare, manifest, transport MCP și secrete | `plugins/index.ts` și `plugins/server/index.ts`; agenți/API |
| Automatizări | **`lib/desktop/automations`** | Ceas, programare, beat și livrare | `automations/index.ts` și `automations/server/index.ts`; API și scheduler |
| Git | `lib/codevalanche/workspace/git`, **`lib/desktop/git`** | Operații Git și rezultate structurate pentru diff | `git/index.ts` browser și `git/server/index.ts`; workspace/agenți/API |
| Localizare | `lib/localization`, `lib/desktop/localization` | Mesaje, cataloage, limbă și formatare | `localization/index.ts` (țintă); orice zonă, fără dependență inversă spre produs |
| Adaptoare / diagnostic | `desktop/bridge`, `lib/observability`, directoarele existente `diagnostics`, `diagnosticPack`, `diskCleanup` | I/O și observații; fără politică de interfață | Porturi specifice browser/server; nu un index global care încarcă toți adaptorii |

Porturile livrate sunt înguste: nu reexportă întreg arborele și nu unesc codul browser cu cel server. Importurile vechi au fost actualizate direct, ca mutările să nu adauge evaluarea altor module printr-un barrel. Noile dependențe externe folosesc portul public; excepțiile vechi se sting gradual.

## Cine deține suprapunerea agent / ai / codevalanche

`lib/ai` deține vocabularul modelelor, selecția furnizorului și protocolul adaptorului; `lib/agent` deține execuția și starea unui agent; `lib/codevalanche` deține domeniile aplicației, inclusiv workspace, conturi, voce și run-os. Nu unim aceste directoare în acest lot: separarea contractelor este rezervată pentru Astra 107, iar desfacerea fișierelor mari pentru Astra 104. O dependență în ambele sensuri nu dovedește singură cod duplicat.

| Din | Spre | Muchii inițiale, inclusiv tipuri |
| --- | --- | --- |
| `lib/agent/` | `lib/ai/` | 27 |
| `lib/agent/` | `lib/codevalanche/` | 33 |
| `lib/ai/` | `lib/agent/` | 2 |
| `lib/codevalanche/` | `lib/agent/` | 51 |
| `lib/codevalanche/` | `lib/ai/` | 37 |

## Componente Studio

Cele 459 de intrări inițiale includ deja `containers` și alte grupuri. Ținta este separarea pe zonele de mai sus, cu componente de prezentare locale și containere care consumă clienții API. În acest lot se actualizează numai importurile necesare mutărilor; desfacerea containerelor și contractelor comune se coordonează cu 104/107. Projects și Conexiunile AI rămân identice.

## Verificarea regulilor

`npm run ci:local` rulează typecheck, lint, testele verificatorului și verificarea arhitecturii; pe această bază nu există încă runnerul complet Astra 59 din PR #82. Nu este un înlocuitor pentru suita npm sau pentru runnerul complet după integrarea lui. `npm run verifica:schimbarea -- --suita architecture:check -- --full` regenerează graful tuturor surselor TS și crate-urilor în `test-results/astra108`. `npm run verifica:schimbarea -- --suita architecture:check -- --prune` doar elimină excepții rezolvate și înscrie identificatorii în `retired-exceptions.json`, pentru a semnala readăugarea lor; dacă graful este incomplet nu elimină nimic. Plafonul inițial vine din graful bazei cu aceleași redenumiri, nu din acceptarea constatărilor noi. Auditul de conservare `npm run test:library-preservation` este separat de CI: dovedește doar acest lot și nu îngheață sursele pentru funcțiile viitoare. Configurația este `.dependency-cruiser.cjs`, iar straturile Rust sunt în `scripts/architecture/rust-policy.json`.

Regulile pornesc cu AVERTISMENT. Porturi publice sunt exact `<zonă>/index.ts` și `<zonă>/server/index.ts`; un `private/index.ts` nu este port public. Numai proprietarul decide trecerea la blocare. Nu există reguli în produs, restricții pentru modele sau limitări ale funcțiilor aplicației. `cargo metadata --no-deps --offline` citește dependențele declarate (inclusiv condiționale/build); dependențele de test sunt separate de graful de execuție.

## Inventarul complet lib/desktop

Clasificarea fișierelor plate rămase este o propunere de proprietar (**BĂNUIALĂ** unde numele nu stabilește singur responsabilitatea); nu autorizează modificarea lor. „Lot ulterior” înseamnă porturi și autorități încă amestecate, nu lipsa funcției în aplicație. JSON-ul verificabil este `audit/astra108/desktop-inventory.json`.

### adapters (28 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/codevalancheDesktopBrowserConsent.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBrowserConsentWatch.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBrowserDataClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBrowserDataStore.ts` | Projects/Conexiuni AI: lib/codevalanche/workspace/workspaceProjectDeletion.ts, tests/codevalanche-workspace-project-deletion.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBrowserHistoryOrigin.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBrowserTools.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopHostContract.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopLegacyChangedFilesSection.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopProcessLaunchAuthority.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtyClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtyDelivery.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtyInput.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtyOutputBuffer.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtySessionModel.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtyTabsModel.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtyTypes.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopTerminalRedaction.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopTerminalShellCatalog.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopTerminalTypes.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopUsageStorePath.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheEngineControlPath.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheKernelHostPath.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheNativeKernelHostPool.ts` | Projects/Conexiuni AI: tests/codevalanche-automation-cancel-projection-supervision.test.mts, tests/codevalanche-automation-retry-list-projection.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheNativeStdioTransport.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheUnixProcessGroupGuard.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheWindowsExecutablePaths.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingImport.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingModelPath.ts` | folder existent; 104: peste 1.000 linii; lot ulterior: dependențe între zone și porturi amestecate |

### agents (28 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/claudeCliInvocationIdentity.ts` | Projects/Conexiuni AI: lib/desktop/settings/providerSettings.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopClaudeCliLiveModels.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopClaudeCliModels.ts` | Projects/Conexiuni AI: lib/desktop/codevalancheDesktopModelCapabilityProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexCliAppServerContract.ts` | `tools/codex-pack/codevalancheDesktopCodexCliAppServerContract.ts`: numai pentru calificarea pachetului Codex |
| `lib/desktop/codevalancheDesktopCodexCliAppServerProcess.ts` | `tools/codex-pack/codevalancheDesktopCodexCliAppServerProcess.ts`: numai pentru calificarea pachetului Codex |
| `lib/desktop/codevalancheDesktopCodexCliApplyPatchShim.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexCliCliPin.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexCliIdentity.ts` | `tools/codex-pack/codevalancheDesktopCodexCliIdentity.ts`: numai pentru calificarea pachetului Codex |
| `lib/desktop/codevalancheDesktopCodexCliNativeIdentity.ts` | `tools/codex-pack/codevalancheDesktopCodexCliNativeIdentity.ts`: numai pentru calificarea pachetului Codex |
| `lib/desktop/codevalancheDesktopCodexCliProcessTree.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexCliSanitizedAuth.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexHarnessModelNames.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexRuntimeCanary.ts` | `tools/codex-pack/codevalancheDesktopCodexRuntimeCanary.ts`: numai pentru calificarea pachetului Codex |
| `lib/desktop/codevalancheDesktopCodexRuntimeErrors.ts` | `tools/codex-pack/codevalancheDesktopCodexRuntimeErrors.ts`: numai pentru calificarea pachetului Codex |
| `lib/desktop/codevalancheDesktopFirstRunPath.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopHarnessCommandsClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopHarnessManifest.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopHarnessManifestStore.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopHarnessSemanticEvent.ts` | Projects/Conexiuni AI: lib/desktop/codexCliRunNotificationProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopNativeRunTransport.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRunTrace.ts` | Projects/Conexiuni AI: lib/desktop/claudeCliUsageClaimProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRunWriteOutcome.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRuntimeCredentialAuthority.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRuntimeInventory.ts` | Projects/Conexiuni AI: app/studio/settings/_components/AiProviderFamiliesSection.tsx, lib/desktop/codevalancheDesktopRuntimeInventoryProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRuntimeInventoryClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheHarnessEnvironmentPolicy.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheHarnessSignedJson.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codexCliWindowsElevatedSandbox.ts` | lot ulterior: dependențe între zone și porturi amestecate |

### automations (6 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/automations/codevalancheDesktopArchiveAutomation.ts` | `lib/desktop/automations/codevalancheDesktopArchiveAutomation.ts` |
| `lib/desktop/codevalancheDesktopAutomationEvidenceDiagnostics.ts` | Projects/Conexiuni AI: tests/codevalanche-automation-retry-list-projection.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/automations/codevalancheDesktopAutomationPermission.ts` | `lib/desktop/automations/codevalancheDesktopAutomationPermission.ts` |
| `lib/desktop/codevalancheDesktopAutomationSchedule.ts` | Projects/Conexiuni AI: tests/codevalanche-automation-retry-list-projection.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopAutomationTypes.ts` | 107: contract/tip comun; Projects/Conexiuni AI: app/api/codevalanche-desktop/automations/_retryChainProjection.ts, lib/desktop/codevalancheDesktopAutomationNativeProjection.ts, tests/codevalanche-automation-retry-list-projection.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/automations/codevalancheDesktopAutomationVisibility.ts` | `lib/desktop/automations/codevalancheDesktopAutomationVisibility.ts` |

### chat (2 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/chat/codevalancheDesktopAttachmentPickerClient.ts` | `lib/desktop/chat/codevalancheDesktopAttachmentPickerClient.ts` |
| `lib/desktop/chat/codevalancheDesktopPtyChatSelection.ts` | `lib/desktop/chat/codevalancheDesktopPtyChatSelection.ts` |

### contracts (16 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/host-contract/codevalancheDesktopHostAccountAuthSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostAppShellSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostAttachmentSelectionSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostCliUpdateSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostMobileBridgeSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostPlatformSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostPowerSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostPtySchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostSecurityStateSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostUpdateSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostUserBrowserSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/codevalancheDesktopHostVoiceSynthesisSchemas.ts` | folder existent; 107: contract/tip comun |
| `lib/desktop/host-contract/codevalancheDesktopHostWorkspaceSelectionSchemas.ts` | folder existent; 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/host-contract/readExactSerializableRecord.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/runtime-shared/creator-desktop-auth-config.json` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/runtime-shared/legacy-env-bridge.cjs` | resursă/contract existent; rămâne lângă cititorul său |

### diagnostics (1 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/diagnostics/codevalancheDiagnosticsRedaction.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |

### git (1 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/git/codevalancheDesktopDiffWhitespace.ts` | `lib/desktop/git/codevalancheDesktopDiffWhitespace.ts` |

### limits (1 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/limits/codevalancheDesktopRateLimitFreshness.ts` | `lib/desktop/limits/codevalancheDesktopRateLimitFreshness.ts` |

### local-models (60 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/codevalancheDesktopLlamaChatTemplateLaunch.ts` | clasificare revizuită: adaptor/protocol de agent sau motor; păstrat pentru 104/107 |
| `lib/desktop/local-models/codevalancheDesktopLocalAiAdmission.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiAdmission.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiBrowse.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiBrowse.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiBrowseInstalls.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiBrowseInstalls.ts` |
| `lib/desktop/codevalancheDesktopLocalAiCatalog.ts` | Projects/Conexiuni AI: lib/desktop/codevalancheDesktopLocalEngineContextWindowProjection.ts, tests/local-models/codevalanche-engine-control-catalog-projection.test.mts |
| `lib/desktop/codevalancheDesktopLocalAiCatalogKvHeaderContract.ts` | 107: contract/tip comun |
| `lib/desktop/local-models/codevalancheDesktopLocalAiCatalogSelfDescription.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiCatalogSelfDescription.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiCatalogUpstreamPointers.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiCatalogUpstreamPointers.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiChatTemplateOverride.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiChatTemplateOverride.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiCompatibility.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiCompatibility.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiDiagnostics.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiDiagnostics.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiDiskFull.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiDiskFull.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiEngineClient.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiEngineClient.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiFit.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiFit.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiInferenceRuntime.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiInferenceRuntime.ts` |
| `lib/desktop/codevalancheDesktopLocalAiInferenceRuntimeContract.ts` | 107: contract/tip comun |
| `lib/desktop/local-models/codevalancheDesktopLocalAiInvocation.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiInvocation.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiJobs.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiJobs.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiLaunchQualification.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiLaunchQualification.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiModelRuntimeSettings.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiModelRuntimeSettings.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRecovery.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRecovery.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRegistryReader.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRegistryReader.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRouteAction.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRouteAction.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRouteRuntimeLifecycle.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRouteRuntimeLifecycle.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRuntime.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRuntime.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLifecycleClient.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLimits.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeLimits.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeSettings.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiRuntimeSettings.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiStatusReadCache.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiStatusReadCache.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiStatusResource.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiStatusResource.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiStoreUsage.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiStoreUsage.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts` | `lib/desktop/local-models/codevalancheDesktopLocalAiStreaming.ts` |
| `lib/desktop/codevalancheDesktopLocalEngineContextWindowContract.ts` | 107: contract/tip comun; Projects/Conexiuni AI: lib/agent/codevalancheModelWindowProjection.ts, lib/desktop/codevalancheDesktopLocalEngineContextWindowProjection.ts |
| `lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts` | `lib/desktop/local-models/codevalancheDesktopLocalEngineStartupPolicy.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalEngineWireDialect.ts` | `lib/desktop/local-models/codevalancheDesktopLocalEngineWireDialect.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalModelDiscovery.ts` | `lib/desktop/local-models/codevalancheDesktopLocalModelDiscovery.ts` |
| `lib/desktop/local-models/codevalancheDesktopLocalModelDiscoveryClient.ts` | `lib/desktop/local-models/codevalancheDesktopLocalModelDiscoveryClient.ts` |
| `lib/desktop/codevalancheDesktopLocalRuntimeModelResolution.ts` | Projects/Conexiuni AI: lib/desktop/codevalancheDesktopLocalEngineContextWindowProjection.ts |
| `lib/desktop/codevalancheDesktopManagedLocalEngine.ts` | Projects/Conexiuni AI: lib/desktop/codevalancheDesktopLocalEngineContextWindowProjection.ts |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineArchitecture.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineArchitecture.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineConfig.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineEndpointTrust.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineEndpointTrust.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineHttp.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerLaunch.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLlamaServerLaunch.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLoadPlan.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLoadPlan.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLoader.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineLoader.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineModelStore.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineModelStore.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineRemoteInfo.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineRemoteInfo.ts` |
| `lib/desktop/codevalancheDesktopManagedLocalEngineSidecar.ts` | Projects/Conexiuni AI: lib/desktop/codevalancheDesktopLocalEngineContextWindowProjection.ts |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineState.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineState.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineSupportedArchitectures.ts` |
| `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineTrust.ts` | `lib/desktop/local-models/codevalancheDesktopManagedLocalEngineTrust.ts` |
| `lib/desktop/codevalancheDesktopManagedLocalEngineTypes.ts` | 107: contract/tip comun |
| `lib/desktop/local-models/codevalancheLocalAiUnitFormat.ts` | `lib/desktop/local-models/codevalancheLocalAiUnitFormat.ts` |
| `lib/desktop/local-models/codevalancheLocalModelDisplayName.ts` | `lib/desktop/local-models/codevalancheLocalModelDisplayName.ts` |
| `lib/desktop/local-models/codevalancheLocalPerformanceCandidates.ts` | `lib/desktop/local-models/codevalancheLocalPerformanceCandidates.ts` |
| `lib/desktop/local-models/codevalancheLocalPerformanceMeasurements.ts` | `lib/desktop/local-models/codevalancheLocalPerformanceMeasurements.ts` |
| `lib/desktop/local-models/codevalancheLocalResponseCap.ts` | `lib/desktop/local-models/codevalancheLocalResponseCap.ts` |
| `lib/desktop/local-models/localEngineExecutionReceipt.ts` | `lib/desktop/local-models/localEngineExecutionReceipt.ts` |
| `lib/desktop/local-models/localModelThinking.ts` | `lib/desktop/local-models/localModelThinking.ts` |

### localization (1 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/localization/codevalancheDesktopLocalizationSettings.ts` | folder existent; Projects/Conexiuni AI: tests/codevalanche-localization-runtime-projection.test.mts; lot ulterior: dependențe între zone și porturi amestecate |

### plugins (5 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/plugins/codevalancheDesktopPluginCatalog.ts` | `lib/desktop/plugins/codevalancheDesktopPluginCatalog.ts` |
| `lib/desktop/codevalancheDesktopPluginContracts.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPluginRegistry.ts` | 104: peste 1.000 linii; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/plugins/codevalancheDesktopPluginRegistryMutation.ts` | `lib/desktop/plugins/codevalancheDesktopPluginRegistryMutation.ts` |
| `lib/desktop/plugins/codevalancheDesktopPluginSecrets.ts` | `lib/desktop/plugins/codevalancheDesktopPluginSecrets.ts` |

### settings (24 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/settings/claudeCliOwnerSettingsEnv.ts` | `lib/desktop/settings/claudeCliOwnerSettingsEnv.ts` |
| `lib/desktop/settings/codevalancheDesktopArchiveSettings.ts` | `lib/desktop/settings/codevalancheDesktopArchiveSettings.ts` |
| `lib/desktop/settings/codevalancheDesktopCompanionSettings.ts` | `lib/desktop/settings/codevalancheDesktopCompanionSettings.ts` |
| `lib/desktop/codevalancheDesktopSettings.ts` | Projects/Conexiuni AI: app/studio/settings/_components/AiProviderApiKeyConnectionRow.tsx, app/studio/settings/_components/AiProviderFamiliesSection.tsx, app/studio/settings/_components/CodexConnectionRow.tsx; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/codevalancheDesktopSettingsChanges.ts` | `lib/desktop/settings/codevalancheDesktopSettingsChanges.ts` |
| `lib/desktop/settings/codevalancheDesktopSettingsClient.ts` | `lib/desktop/settings/codevalancheDesktopSettingsClient.ts` |
| `lib/desktop/codevalancheDesktopSettingsLoader.ts` | Projects/Conexiuni AI: lib/desktop/codevalancheDesktopRuntimeInventoryProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts` | `lib/desktop/settings/codevalancheDesktopSettingsReadOrder.ts` |
| `lib/desktop/codevalancheDesktopSettingsReadiness.ts` | protecție extinsă Conexiuni AI / consumator protejat |
| `lib/desktop/codevalancheDesktopSettingsRestoreDefaults.ts` | 104: peste 1.000 linii; Projects/Conexiuni AI: tests/codevalanche-projectless-task-binding.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot.ts` | `lib/desktop/settings/codevalancheDesktopSettingsValidatedSnapshot.ts` |
| `lib/desktop/onboarding/codevalancheOnboardingSettings.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/browserSettings.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/localAiRoleSettings.ts` | folder existent |
| `lib/desktop/settings/modelFavoritesRestoreKey.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/modelFavoritesSettings.ts` | folder existent; Projects/Conexiuni AI: app/studio/settings/_components/AiProviderModelFavoritesSection.tsx; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/notificationAndComposerSettings.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/powerAndComputerUseSettings.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/profileSettings.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/providerIdentityProvenance.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/providerReadiness.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/providerSettings.ts` | folder existent; Projects/Conexiuni AI: ; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/settingsValidation.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/settings/terminalAndSourceControlSettings.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |

### shared (118 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/acpProtocolValidation.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheCliLiveInputObserver.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopAppIconClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopAuthenticodeIdentity.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopAuthenticodeIdentity.d.cts` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopBackendLifecycleClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBackgroundActivityPolicy.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopBackgroundActivityPolicy.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBootMilestoneClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBootRequestTiming.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopBridgeTlsContract.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopBuildInfoClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCliQualification.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCliVersionPolicy.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexHome.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopCodexModelContract.ts` | 107: contract/tip comun; Projects/Conexiuni AI: lib/desktop/codevalancheDesktopModelCapabilityProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopComputerUseProtocol.ts` | 107: contract/tip comun; Projects/Conexiuni AI: lib/desktop/computerUseProjection.ts, tests/codevalanche-computer-use-projection.test.mts, tests/codevalanche-desktop-computer-use-grant-projection.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopConnectorStore.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopHardwareFingerprint.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopInstalledSmokeEvidence.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopJournalWorker.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopLearnedModelWindowStore.ts` | Projects/Conexiuni AI: lib/agent/codevalancheModelWindowProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopLiveVisualFrame.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopLlamaServerBinaryResolution.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopLlamaServerDistribution.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopLlamaServerPackageVerification.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopManagedLlamaServerConfig.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopMenuKeymapClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopMobileBridge.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModeClient.ts` | Projects/Conexiuni AI: app/studio/_components/useCodevalancheComposerProjectContext.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelAuthoritySignature.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelDiscoveryRevalidation.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelPackageV2.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelPickerBridge.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelPickerClient.ts` | Projects/Conexiuni AI: app/studio/settings/_components/SettingsProviderCatalogState.tsx; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelPickerMapping.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelPickerUiBridge.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelSource.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelVisibility.ts` | Projects/Conexiuni AI: app/studio/settings/_components/CodexConnectionRow.tsx; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelsAnswerSelection.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelsAuthoritySnapshot.ts` | Projects/Conexiuni AI: app/studio/settings/_components/AiProviderFamiliesSection.tsx, app/studio/settings/_components/CodexConnectionRow.tsx, app/studio/settings/_components/SettingsProviderCatalogState.tsx; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopModelsRouteCache.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopMvpReadiness.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopNativeChildEnv.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopNativeSettlementRequest.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopNotifications.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopNotificationsClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPackagedCodexExecutable.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPowerActivity.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopPowerActivity.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPowerClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPowerSources.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPrivateDirectory.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopProcessSupervisorReceipt.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopProductStrategyReadiness.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopProviderCatalog.ts` | Projects/Conexiuni AI: lib/desktop/settings/providerSettings.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopProviderCatalogResource.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopProviderCredentialProvenance.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopProviderEndpointPolicy.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopPtyOwner.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopPtyOwner.d.cts` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopPtyReplayCursor.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopPtyReplayCursor.d.cts` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopPtyViewport.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopPtyViewport.d.cts` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopQuickAsk.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRemoteKillSwitch.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRustDownloadRelay.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRustDownloaderClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopRustHardwareClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopSafeExecutionEnv.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopSecretAtRest.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopSecretsClient.ts` | Projects/Conexiuni AI: app/studio/settings/_components/AiProviderApiKeyConnectionRow.tsx, app/studio/settings/_components/AiProviderFamiliesSection.tsx, app/studio/settings/_components/CodexConnectionRow.tsx; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopSidecarLaunchEnvironment.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopStageTimers.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopStagedInstallClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopStudioInteractiveClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopStudioWorkspace.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopSubscriptionActivation.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopTomlData.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopTrustAnchors.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopUpdaterVerificationGate.cjs` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheDesktopUsageStore.ts` | Projects/Conexiuni AI: lib/desktop/claudeCliStreamUsageProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopUserDataRoot.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopWhatsNew.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopWindowMaterialClient.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopWindowsPowerContract.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheDesktopWindowsSigningIdentity.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheFeatureFlagDefaults.json` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/codevalancheFeatureFlags.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheNativeCompactionCapability.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheNativeKernelBulkAck.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheNativeKernelClient.ts` | 104: peste 1.000 linii; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheNativeKernelOwnedContracts.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheRemoteFeatureRegistry.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codevalancheTemporaryDirectories.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codexAppServerAdapter.ts` | lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/codexCliLocalEngineFallbackMetadata.generated.json` | resursă/contract existent; rămâne lângă cititorul său |
| `lib/desktop/computerUseObservationAdapter.ts` | Projects/Conexiuni AI: lib/desktop/computerUseProjection.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/computerUseProjection.ts` | Projects/Conexiuni AI: tests/codevalanche-computer-use-projection.test.mts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingChecklist.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingChecks.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingEvidence.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingEvidenceLine.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingFirstTask.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingLaunch.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingMachine.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingPresentation.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingProgress.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingRecordStatus.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingSampleProjectContract.ts` | folder existent; 107: contract/tip comun; Projects/Conexiuni AI: lib/desktop/onboarding/codevalancheOnboardingSampleProject.ts; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingSources.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingSpaceClient.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingSteps.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingTargets.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingWorkspaces.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/onboarding/codevalancheOnboardingWriteQueue.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/providerWireJson.ts` | lot ulterior: dependențe între zone și porturi amestecate |

### updates (28 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts` | `lib/desktop/updates/codevalancheDesktopAppUpdateLifecycle.ts` |
| `lib/desktop/codevalancheDesktopCliAutoUpdateLifecycle.ts` | protecție extinsă Conexiuni AI / consumator protejat |
| `lib/desktop/codevalancheDesktopCliUpdateAvailability.ts` | protecție extinsă Conexiuni AI / consumator protejat |
| `lib/desktop/codevalancheDesktopCliUpdateContract.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/updates/codevalancheDesktopReleaseEvidenceBundle.ts` | `lib/desktop/updates/codevalancheDesktopReleaseEvidenceBundle.ts` |
| `lib/desktop/updates/codevalancheDesktopReleaseEvidenceWorkspace.ts` | `lib/desktop/updates/codevalancheDesktopReleaseEvidenceWorkspace.ts` |
| `lib/desktop/updates/codevalancheDesktopReleaseFeedPackage.ts` | `lib/desktop/updates/codevalancheDesktopReleaseFeedPackage.ts` |
| `lib/desktop/updates/codevalancheDesktopReleaseHistory.ts` | `lib/desktop/updates/codevalancheDesktopReleaseHistory.ts` |
| `lib/desktop/updates/codevalancheDesktopReleaseNotes.ts` | `lib/desktop/updates/codevalancheDesktopReleaseNotes.ts` |
| `lib/desktop/updates/codevalancheDesktopReleaseReadiness.ts` | `lib/desktop/updates/codevalancheDesktopReleaseReadiness.ts` |
| `lib/desktop/updates/codevalancheDesktopSignedReleasePreflight.ts` | `lib/desktop/updates/codevalancheDesktopSignedReleasePreflight.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateAffordance.ts` | `lib/desktop/updates/codevalancheDesktopUpdateAffordance.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts` | `lib/desktop/updates/codevalancheDesktopUpdateAutoDownload.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts` | `lib/desktop/updates/codevalancheDesktopUpdateFeedSignature.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts` | `lib/desktop/updates/codevalancheDesktopUpdateFeedSignerIdentity.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts` | `lib/desktop/updates/codevalancheDesktopUpdateFeedSource.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateInstallCoordinator.ts` | `lib/desktop/updates/codevalancheDesktopUpdateInstallCoordinator.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts` | `lib/desktop/updates/codevalancheDesktopUpdateInstallEvidence.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts` | `lib/desktop/updates/codevalancheDesktopUpdateInstallOnQuit.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateInstallOwner.ts` | `lib/desktop/updates/codevalancheDesktopUpdateInstallOwner.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice.ts` | `lib/desktop/updates/codevalancheDesktopUpdateRollbackNotice.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateRollout.ts` | `lib/desktop/updates/codevalancheDesktopUpdateRollout.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateService.ts` | `lib/desktop/updates/codevalancheDesktopUpdateService.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateStateOwner.ts` | `lib/desktop/updates/codevalancheDesktopUpdateStateOwner.ts` |
| `lib/desktop/updates/codevalancheDesktopUpdateStatus.ts` | `lib/desktop/updates/codevalancheDesktopUpdateStatus.ts` |
| `lib/desktop/codevalancheDesktopUpdateUiContract.ts` | 107: contract/tip comun; lot ulterior: dependențe între zone și porturi amestecate |
| `lib/desktop/shareLeaseScope.ts` | locație proprie folosită la execuție; mutarea ar schimba rezolvarea resurselor, necesită test I/O dedicat |
| `lib/desktop/whats-new/v1.0.1.ts` | folder existent; lot ulterior: dependențe între zone și porturi amestecate |

### voice (1 fișiere)

| Calea inițială | Calea livrată / motivul păstrării |
| --- | --- |
| `lib/desktop/voice/codevalancheDesktopVoiceSettings.ts` | `lib/desktop/voice/codevalancheDesktopVoiceSettings.ts` |

## Limitele lotului și coordonarea

Ramurile și PR-urile Astra 104/107 nu au putut fi identificate în lista accesibilă; aceasta este o coordonare prin rezervarea preventivă a surselor comune, nu o confirmare de la autorii lor. Nu s-au trimis mesaje altor persoane. Fișierele peste 1.000 linii și contractele/schemele/tipurile comune rămân pe loc. Agenții și adaptoarele încă plate au relații cu aceste autorități și porturi server/browser amestecate; mutarea lor în masă ar ascunde proprietarul în loc să-l clarifice. Inventarul îi arată explicit, inclusiv clasificările nesigure.

Localizarea avea deja folder propriu; nu i-am creat un al doilea proprietar și nu am mutat cataloagele. Modulele care folosesc `import.meta.url`/`__dirname` pentru resurse au nevoie de o probă I/O înaintea unei mutări. Folderele server sunt porturi de import; nu mută rutele Next și nu modifică fluxurile aplicației.
