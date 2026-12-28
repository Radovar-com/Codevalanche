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

| Etapă | Fișiere (sub `desktop/native/rust/`, dacă nu se spune altfel) | Intrare → ieșire | La eroare |
|---|---|---|---|
| Descoperire HF | `codevalanche-ai-connections/src/local_ai/browse.rs`, `browse_reads.rs`, `browse_projection.rs` | Query → rezultate; detalii Hub → repo, commit de 40 hex, GGUF monolitic, SHA-256 LFS și dimensiune în octeți | Fișierele sharded nu sunt oferite ca monolit; lipsa digestului/reviziei oprește normalizarea instalării. Citirea reușită anterioară poate fi păstrată la eroare de rețea; README lipsă devine `null`. |
| Index semnat | `desktop/model-index/*.json{,.sig}`, `codevalanche-local-ai/src/local_ai/model_index.rs` | JSON + semnătură Ed25519 + cheia ancorată în produs → intrări verificate pentru UI | Exemplar invalid → cache cu semnătură reverificată → `null` și catalog compilat. Un cache vechi fără semnătură nu este numit verificat. Textul semnat și semnătura sunt într-un singur envelope publicat atomic; o scriere eșuată păstrează cache-ul precedent. |
| Intenție și reluare | `codevalanche-local-ai/src/local_ai/browse_installs.rs`, `codevalanche-ai-connections/src/local_ai/engine.rs` | Detalii → spec persistent; spec → `artifact` pentru transfer | Refuzuri `browse_*` înainte de download. Repo ≤160 octeți; label ≤200 octeți UTF-8. `modelId` este derivat din tag. Intenția persistentă nu dovedește că fișierul este instalat. |
| Pachete runtime | `desktop/runtime-packs/`, `codevalanche-ai-connections/src/local_ai/runtime_packs.rs`, `codevalanche-local-ai/src/local_ai/runtime_packs/`; uneltele de pregătire: `tools/runtime-packs/` | Descriptor semnat + payload → fișiere verificate, revizie și pointer activ | Semnătură, schema și digesturile se verifică înainte de activare. Downgrade-ul implicit este refuzat; eșecul canary păstrează ultima activare bună. Digestul descriptorului nu înlocuiește digesturile payload-ului. |
| Transport pachete | `codevalanche-local-ai/src/local_ai/download.rs`, `downloader/codevalanche-download-protocol/`, `downloader/codevalanche-downloader/` | URL upstream → relay loopback → cerere NDJSON v3 → progres și un rezultat terminal | Downloader-ul std-only acceptă HTTP, nu HTTPS. TLS și autorizarea upstream rămân la relay. Nu se trimite URL HF direct acestui binar. Lipsa digestului, versiunea necunoscută și frame-urile invalide sunt fatale tipizat; transferul incomplet nu publică. |
| Transfer model | `engine-host/codevalanche-engine-control/src/transfer.rs`, `catalog.rs`, `store.rs` | Tag + metadate complete → `.part` → artifact + `model.json` | Acest transfer folosește TLS prin `ureq` + native-tls, nu transportul HTTP-only al satellite-ului downloader. Pause păstrează prefixul; cancel îl elimină; resume rehash-uiește prefixul. Digest greșit → carantină; publicarea urmează recitirea completă a staging-ului. |
| Store și identitate | `engine-host/codevalanche-engine-control/src/registry.rs`, `store.rs`, `main.rs` | Receipt + fișier → inventar/identitate startabilă | Intenția, receipt-ul și bytes trebuie deosebite. Listarea prin metadata nu este o nouă verificare criptografică integrală. Pornirea și lease-urile verifică din nou identitatea folosită efectiv. |
| Încadrare hardware | `codevalanche-ai-connections/src/local_ai/browse_projection.rs`, `engine-host/codevalanche-engine-control/src/hardware.rs` | Header + context efectiv + disponibil RAM/VRAM → estimare UI; fingerprint Rust + model facts → verdict/plan autoritativ | Fapte absente → `unknown`/`unverified`, nu zero inventat. Fit este recomandare; nu emite o admitere. Eșecul probei păstrează motivul. |
| Admitere agentică | `desktop/model-admission/policy.json`, `records/`, `codevalancheDesktopLocalAiCatalog.ts` | Record legat de model/artifact/engine/harness și șase sarcini → admitere sau calificarea existentă | Scheme/hashes/arme incomplete, număr invalid de rulări și dovezi non-booleene sunt respinse. Recordul Qwen livrat rămâne neadmis. Admiterea nu garantează memoria și nu este un filtru global pentru orice chat local. |
| Plan și argv | `engine-host/codevalanche-engine-control/src/runtime/{planning.rs,launch.rs,leases.rs}`, `engine-host/codevalanche-engine-host/src/main/llama_launch.rs` | Configurație + hardware + fapte model + lease → plan → argv/env | Câmp necunoscut/neonorabil, profil lipsă și depășirea bugetelor sunt refuzate înainte de spawn. `spawn` primește vector argv, nu comandă shell. Secretul este în env; nu în argv. |
| EngineHost | `engine-host/codevalanche-engine-host/src/main.rs`, `engine-host/codevalanche-engine-control/src/runtime.rs` | Plan/executabil → spawn și readiness → socket autentificat, sloturi și starea runtime | Control: stopped/starting/ready/error; busy rezultă din activitate. Un timeout al clientului poate deveni `unknown`, nu dovadă de proces mort. Probele, lease-urile și ownership-ul decid adoptarea/înlocuirea. Containment-ul control→host este Windows-only în această bază. |
| Dialect | `engine-host/codevalanche-engine-control/src/{runtime.rs,facade_responses.rs,facade_anthropic.rs,stream_sse.rs}` | Provider declarat → OpenAI `/v1/chat/completions`; fațadele CLI traduc Responses/Messages | ID nedeclarat → niciun dialect. Inclusiv cheile `constructor`/`__proto__` sunt necunoscute. Ownership-ul procesului nu decide dialectul. Refuzurile tardive trebuie transmise în stream. |
| Case CLI | `codevalanche-agent-runtime/src/provider_routes/{claude_home.rs,managed.rs,env.rs}` | Endpoint + grant + model/context și continuitate → config și env izolate | Codex folosește `/v1` + Responses; Claude primește originea și adaugă `/v1/messages`. Grantul rămâne în env; configurările personale nu sunt rescrise. Eșecurile de creare și configurațiile invalide sunt raportate; cleanup aparține deținătorului casei. |
| Streaming și recuperare | `engine-host/codevalanche-engine-host/src/main.rs`, `engine-host/codevalanche-engine-control/src/{runtime.rs,facade_terminal.rs,stream_sse.rs}` | Flux incremental → text/reasoning/usage și finalizare explicită | EOF fără marker nu înseamnă succes. Căderea păstrează textul parțial cu eroare; nu relansează automat aceeași generare. Hostul poate înlocui un backing deținut; un proces extern nu este preluat. Lock-ul unui owner cu liveness neclar nu se șterge. |

## Unități și câmpuri care traversează granițele

`sizeBytes`, `memoryBudgetBytes` și bugetele Rust sunt octeți. Un MiB este 1.048.576 octeți, un GiB este 1.073.741.824. Unele etichete istorice afișează „MB/GB” pentru puteri de 1024; ele nu sunt protocolul de admitere. `contextLength`, `contextSize` și `contextWindowTokens` sunt tokeni. Lungimea unui label pe fir este în octeți UTF-8; `.length` din JavaScript măsoară unități UTF-16 și nu reproduce `String::len()` din Rust.

Metadatele HF `contextLength`, `architecture` și `capabilities` se păstrează în intenția salvată și proiecția de catalog; nu toate sunt câmpuri din `artifact` Rust. Aceasta nu permite transformarea lor în fapte GGUF: autoritatea de lansare citește header-ul modelului. `emitsReasoningChannel`, licența și revizia sunt propagate separat în receipt. Stările `unknown`, download/paused/canceled și recomandările Fit aparțin altor niveluri decât fazele motorului; UI nu poate deduce readiness din ele.

## Teste care țin granițele

| Graniță | Teste |
|---|---|
| Descoperire → intenție de instalare | `tests/local-models/fn2-browse.rs`, `fn2-discovery-routes.rs`, `fn2-discovery-jobs.rs` |
| Index și manifest semnat | `tests/local-models/fn2-manifest.rs`, `fn2-manifest-refresh.rs` |
| Pachete runtime: digest, revenire, pointer activ | `tests/local-models/fn2-packs.rs`, `fn2-pack-download.rs`, `fn2-vendor-packs.rs` |
| Transfer → SHA-256 și publicare | testele din `engine-host/codevalanche-engine-control/src/transfer.rs`; `downloader/codevalanche-downloader/tests/` |
| Pornirea și starea motorului | `tests/local-models/fn2-engine.rs`, `managed-engine-address.rs`; `engine-host/codevalanche-engine-control/tests/live_control_plane.rs`, `engine_identity_proof.rs` |
| Agent → motor local | `codevalanche-agent-runtime/tests/local_engine.rs`, `local_engine_launch.rs`, `codex_engine_home.rs` |

Testele cu `fake-engine` nu dovedesc execuția unui model real, alocarea VRAM sau performanța GPU.
