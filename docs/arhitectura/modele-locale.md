# Drumul unui model local

Un model ales din Discover devine o intenție de instalare cu identitate, revizie imuabilă, număr de octeți și SHA-256. Transferul publică numai octeții verificați. La pornire, motorul recitește modelul și hardware-ul, stabilește planul executabil, apoi servește cererile prin EngineHost. Un rezultat de căutare, un badge de compatibilitate sau o semnătură de index nu acordă singur dreptul de execuție.

```mermaid
flowchart TD
  HF[Hugging Face: căutare și detalii] --> SPEC[Intenție: repo / fișier / commit / SHA-256 / octeți]
  IDX[Index semnat: exemplar livrat sau cache reverificat] --> UI[Catalog și afișare]
  UI --> SPEC
  SPEC --> PULL[engine-control: validare artifact și transfer TLS]
  PULL --> HASH[Recitire staging și SHA-256]
  HASH --> STORE[Publicare atomică și receipt]
  PACK[Descriptor runtime semnat llama.cpp / whisper] --> ACT[Digest payload / anti-rollback / canary / pointer activ]
  ACT --> EXE[Executabil verificat]
  STORE --> FACTS[Fapte GGUF și hardware Rust]
  FACTS --> PLAN[Admitere hardware și plan executabil]
  FIT[Fit TS: recomandare estimativă] --> UI
  POLICY[Admitere agentică: probe offline și fără egress] --> UI
  PLAN --> ARGV[llama-argv: proiecție fără shell și credential în env]
  ARGV --> HOST[EngineHost: spawn, readiness, sloturi și anulare]
  EXE --> HOST
  HOST --> CONTROL[engine-control: wire nativ / OpenAI / fațade CLI]
  CONTROL --> CODEX[CODEX_HOME izolat: Responses]
  CONTROL --> CLAUDE[CLAUDE_CONFIG_DIR izolat: Messages]
  CONTROL --> STREAM[Streaming: text, reasoning, usage și finalizare]
  HOST --> CRASH[Cădere: eroare tipizată, proces înlocuit dacă este deținut]
  CRASH --> HOST
  ACT --> VOICE[whisper.cpp: operația transcribe, ramură de voce]
  RELAY[Runtime pack: relay HTTP pe loopback, upstream guvernat] --> DL[downloader Rust std-only: protocol v3 și SHA-256]
  DL --> ACT
```

Indexul, admiterea agentică și estimarea Fit sunt ramuri distincte ale aceleiași experiențe. Indexul alimentează afișarea și poate lipsi fără să blocheze catalogul compilat. Căutarea publică poate descoperi modele din afara indexului. `whisper.cpp` are contractul `transcribe` și formatul `ggml-whisper`; nu trece prin argumentele llama.cpp sau fațadele de chat.

## Etape și erori

Căile TS de mai jos sunt în `lib/desktop/`, dacă nu este indicat alt director. Căile Rust sunt relative la `desktop/native/rust/`.

| Etapă | Fișiere | Intrare → ieșire | La eroare |
|---|---|---|---|
| Descoperire HF | `codevalancheDesktopLocalAiBrowse.ts`, `codevalancheDesktopLocalAiRouteBrowse.ts` | Query → rezultate; detalii Hub → repo, commit de 40 hex, GGUF monolitic, SHA-256 LFS și dimensiune în octeți | Fișierele sharded nu sunt oferite ca monolit; lipsa digestului/reviziei oprește normalizarea instalării. Citirea reușită anterioară poate fi păstrată la eroare de rețea; README lipsă devine `null`. |
| Index semnat | `desktop/model-index/*.json{,.sig}`, `codevalancheDesktopLocalModelIndex.ts`, `codevalancheDesktopTrustAnchors.ts`, `codevalancheDesktopLocalAiRouteStatus.ts` | JSON + semnătură Ed25519 + cheia ancorată în produs → intrări verificate pentru UI | Exemplar invalid → cache cu semnătură reverificată → `null` și catalog compilat. Un cache vechi fără semnătură nu este numit verificat. Textul semnat și semnătura sunt într-un singur envelope publicat atomic; o scriere eșuată păstrează cache-ul precedent. |
| Intenție și reluare | `codevalancheDesktopLocalAiBrowseInstalls.ts`, `codevalancheDesktopManagedLocalEngineHttp.ts`, `codevalancheDesktopLocalAiEngineClient.ts` | Detalii → spec persistent; spec → `artifact` pentru `/api/pull` | Refuzuri `browse_*` înainte de download. Repo ≤160 octeți; label ≤200 octeți UTF-8. `modelId` este derivat din tag. Intenția persistentă nu dovedește că fișierul este instalat. |
| Pachete runtime | `desktop/runtime-packs/`, `lib/ai/runtimePackDescriptor.ts`, `runtimePackActivation.ts`, `runtimePackRegistry.ts`, `runtimePackPointers.ts`, `codevalancheDesktopRuntimePackInstall.ts` | Descriptor semnat + payload → fișiere verificate, revizie și pointer activ | Semnătură, schema și digesturile se verifică înainte de activare. Downgrade-ul implicit este refuzat; eșecul canary păstrează ultima activare bună. Digestul descriptorului nu înlocuiește digesturile payload-ului. |
| Transport pachete | `codevalancheDesktopRustDownloadRelay.ts`, `codevalancheDesktopRustDownloaderClient.ts`, `downloader/codevalanche-download-protocol/`, `downloader/codevalanche-downloader/` | URL upstream → relay loopback → cerere NDJSON v3 → progres și un rezultat terminal | Downloader-ul std-only acceptă HTTP, nu HTTPS. TLS și autorizarea upstream rămân la relay. Nu se trimite URL HF direct acestui binar. Lipsa digestului, versiunea necunoscută și frame-urile invalide sunt fatale tipizat; transferul incomplet nu publică. |
| Transfer model | `engine-host/codevalanche-engine-control/src/main.rs` (`parse_pull_artifact`), `transfer.rs`, `catalog.rs` | `/api/pull`: tag + metadate complete → `.part` → artifact + `model.json` | Acest transfer folosește TLS prin `ureq` + native-tls, nu transportul HTTP-only al satellite-ului downloader. Pause păstrează prefixul; cancel îl elimină; resume rehash-uiește prefixul. Digest greșit → carantină; publicarea urmează recitirea completă a staging-ului. |
| Store și identitate | `codevalancheDesktopManagedLocalEngineModelStore.ts`, `engine-host/codevalanche-engine-control/src/registry.rs`, `main.rs` | Receipt + fișier → inventar/identitate startabilă | Intenția, receipt-ul și bytes trebuie deosebite. Listarea prin metadata nu este o nouă verificare criptografică integrală. Pornirea și lease-urile verifică din nou identitatea folosită efectiv. |
| Încadrare hardware | `codevalancheDesktopLocalAiFit.ts`, `codevalancheDesktopRustHardwareClient.ts`, `hardware-admission/codevalanche-hardware-{contract,probe,host}/` | Header + context efectiv + disponibil RAM/VRAM → estimare UI; fingerprint Rust + model facts → verdict/plan autoritativ | Fapte absente → `unknown`/`unverified`, nu zero inventat. Fit este recomandare; nu emite o admitere. Eșecul probei păstrează motivul. |
| Admitere agentică | `desktop/model-admission/policy.json`, `records/`, `codevalancheDesktopLocalAiAdmission.ts`, `codevalancheDesktopLocalAiCatalog.ts` | Record legat de model/artifact/engine/harness și șase sarcini → admitere sau calificarea existentă | Scheme/hashes/arme incomplete, număr invalid de rulări și dovezi non-booleene sunt respinse. Recordul Qwen livrat rămâne neadmis. Admiterea nu garantează memoria și nu este un filtru global pentru orice chat local. |
| Plan și argv | `codevalancheDesktopManagedLocalEngineLoadPlan.ts`, `lib/ai/engineLoadPlan.ts`, `llama-argv/codevalanche-llama-argv/`, `engine-host/codevalanche-engine-control/src/{runtime.rs,local_plan.rs,qualified_launch.rs,leased_memory.rs}` | Configurație + hardware + fapte model + lease → plan → argv/env | Câmp necunoscut/neonorabil, profil lipsă și depășirea bugetelor sunt refuzate înainte de spawn. `spawn` primește vector argv, nu comandă shell. Secretul este în env; nu în argv. |
| EngineHost | `engine-host/codevalanche-engine-host/src/main.rs`, `engine-host/codevalanche-engine-control/src/runtime.rs`, `codevalancheDesktopRustEngineHost{Launcher,Client}.ts` | Plan/executabil → spawn și readiness → socket autentificat, sloturi și starea runtime | Control: stopped/starting/ready/error; busy rezultă din activitate. Un timeout al clientului poate deveni `unknown`, nu dovadă de proces mort. Probele, lease-urile și ownership-ul decid adoptarea/înlocuirea. Containment-ul control→host este Windows-only în această bază. |
| Dialect | `codevalancheDesktopLocalEngineWireDialect.ts`, `codevalancheDesktopLocalAiInvocation.ts`, `codevalancheDesktopLocalAiStreaming.ts`, `engine-host/codevalanche-engine-control/src/{runtime.rs,facade_responses.rs,facade_anthropic.rs,stream_sse.rs}` | Provider declarat → nativ `/api/chat` sau OpenAI `/v1/chat/completions`; fațadele CLI traduc Responses/Messages | ID nedeclarat → niciun dialect. Inclusiv cheile `constructor`/`__proto__` sunt necunoscute. Ownership-ul procesului nu decide dialectul. Refuzurile tardive trebuie transmise în stream. |
| Case CLI | `codexCliLocalEngineHome.ts`, `claudeCliLocalEngineHome.ts` | Endpoint + grant + model/context și continuitate → config și env izolate | Codex folosește `/v1` + Responses; Claude primește originea și adaugă `/v1/messages`. Grantul rămâne în env; configurările personale nu sunt rescrise. Eșecurile de creare și configurațiile invalide sunt raportate; cleanup aparține deținătorului casei. |
| Streaming și recuperare | `codevalancheDesktopLocalAiStreaming.ts`, `codevalancheDesktopManagedLocalEngine{State,Trust}.ts`, `engine-host/codevalanche-engine-host/src/main.rs`, `engine-host/codevalanche-engine-control/src/{runtime.rs,facade_terminal.rs,stream_sse.rs}` | Flux incremental → text/reasoning/usage și finalizare explicită | EOF fără marker nu înseamnă succes. Căderea păstrează textul parțial cu eroare; nu relansează automat aceeași generare. Hostul poate înlocui un backing deținut; un proces extern nu este preluat. Lock-ul unui owner cu liveness neclar nu se șterge. |

## Unități și câmpuri care traversează granițele

`sizeBytes`, `memoryBudgetBytes` și bugetele Rust sunt octeți. Un MiB este 1.048.576 octeți, un GiB este 1.073.741.824. Unele etichete istorice afișează „MB/GB” pentru puteri de 1024; ele nu sunt protocolul de admitere. `contextLength`, `contextSize` și `contextWindowTokens` sunt tokeni. Lungimea unui label pe fir este în octeți UTF-8; `.length` din JavaScript măsoară unități UTF-16 și nu reproduce `String::len()` din Rust.

Metadatele HF `contextLength`, `architecture` și `capabilities` se păstrează în intenția TS și proiecția de catalog; nu toate sunt câmpuri din `artifact` Rust. Aceasta nu permite transformarea lor în fapte GGUF: autoritatea de lansare citește header-ul modelului. `emitsReasoningChannel`, licența și revizia sunt propagate separat în receipt. Stările `unknown`, download/paused/canceled și recomandările Fit aparțin altor niveluri decât fazele motorului; UI nu poate deduce readiness din ele.

## Contracte executabile

Comenzile se rulează cu Node 24.18.1 și toolchain-urile Cargo ale repo-ului. `npm run verifica:schimbarea -- --suita test:local-engine-repairs` include cele două suite ASTRA-86. Constructorul din suita journey folosește același spec și digest până la parser/downloader și același plan până la env-ul observat de copil. Fixture-urile includ metadatele HF, octeți GGUF sintetici care nu sunt încărcabili, fingerprint/header sintetic, un plan CPU explicit și descriptorul/cheia de test. Criptografia, filesystem-ul, procesele și socketurile sunt reale. Calea fișierului descărcat nu intră într-un parser GGUF și nici într-un calcul nativ de admitere pentru acel fișier: hostul primește tag-ul și planul explicit. Acest test leagă contractele enumerate; nu demonstrează admiterea și lansarea efectivă a unor greutăți reale.

| Graniță | Teste și proprietate discriminată |
|---|---|
| HF → intenție | `astra86-local-model-journey-contract.test.mts`: `HF detail -> immutable pull artifact...`; `codevalanche-desktop-local-ai-browse.test.mts`: quants, sharding, revizie, lipsa datelor |
| Index semnat → cache/UI | `astra86-local-model-trust-contract.test.mts`: exemplar semnat, fallback offline identic, modificare după verificare și cache nesemnat; cititorul vechiului format rămâne testat în `codevalanche-desktop-local-ai-model-index.test.mts` |
| Descriptor semnat → runtime | `astra86-local-model-trust-contract.test.mts`: llama/whisper livrate; journey: `signed runtime pack -> verified executable...` lansează payload-ul verificat `fake-engine`; `codevalanche-runtime-pack-activation.test.mts`: digest, rollback, canary și pointer |
| Intenție TS → parser Rust | Journey: `TS artifact -> Rust pull parser...` dovedește acceptarea limitelor 200 UTF-8/160 bytes și refuzul următorului octet, fără transfer extern |
| Transfer → SHA/publicare | Journey: `pull metadata -> real Rust downloader...`; `codevalanche-rust-downloader-integrity.test.mts`; `codevalanche-rust-engine-control-conformance.test.mts`: pull/resume/pause/cancel/quarantine/receipt, prin origin local |
| Store/fapte → hardware | Journey: `model metadata -> fit...`: 8192 tokeni → 8.388.608 bytes KV; `codevalanche-rust-hardware-admission-conformance.test.mts`: mesaje TS/Rust și 3000 cazuri; testele `facts_wire_plan`, `launch_binding`, `independent_launch_verifier` din hardware-admission |
| Record de admitere → catalog | `codevalanche-desktop-local-ai-admission.test.mts`: record pozitiv, artifact exact, recordul livrat neadmis, numere fracționare/infinite și dovezi de rețea non-booleene |
| Hardware/plan → argv | `codevalanche-desktop-engine-load-plan.test.mts`; `codevalanche-rust-engine-host-conformance.test.mts`: proiecție/capabilități/credential; Rust llama-argv `planned_memory.rs`: memorie/context și proiecția reală |
| Plan → Host → proces | Journey: `TS load plan -> Rust host -> fake-engine...`: planul citit de TS este cel publicat de Rust, iar env-ul procesului este egal câmp cu câmp cu proiecția TS |
| Host → dialect/parser | Journey: `host OpenAI dialect -> product stream parser...`: 7 tokeni input + 4 output = 11; `codevalanche-desktop-local-engine-wire-dialect.test.mts`: provider/dialect/ownership |
| Control → case CLI/fațade | `codevalanche-desktop-{codex,claude}-local-engine-route.test.mts`: config/env, grant, context, curățare; `codevalanche-rust-engine-control-conformance.test.mts`: fake-engine prin Responses/Messages și contractul nou `isolated Codex and Claude homes...`, care consumă config/env produse de case. Integrarea completă prin containment: **NERULAT pe Windows**; în Linux testele de pornire refuză explicit. |
| Streaming → cădere/recuperare | Journey: `crashed backing -> partial failure...`; `codevalanche-rust-engine-host-streaming-cancel.test.mts`: incrementalitate/anulare/socket/proces; `codevalanche-desktop-managed-local-engine-crash-recovery.test.mts`: lock/adoptare/owner neclar |

Rezultatele efectiv executate, eșecurile și limitările sunt în [raportul ASTRA-86](../../audit/ASTRA-86.md). Execuția unui model real, alocarea VRAM, performanța GPU și transcrierea cu whisper real sunt **NERULAT**. Testele cu fake-engine nu certifică aceste proprietăți.
