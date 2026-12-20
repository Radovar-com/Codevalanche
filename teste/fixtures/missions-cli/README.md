# CLI sintetic pentru Misiuni

Runnerul compilează această ladă Rust separată ca `codevalanche-playlist-mission-cli.exe`. Comanda `--playlist-identity` scrie exact `CODEVALANCHE_PLAYLIST_MISSION_CLI_V1`, urmat de o linie nouă, și nu are nevoie de configurarea unui scenariu. Modul `app-server --stdio` folosește JSONL pe stdin și stdout.

Runnerul transmite în mediul procesului copil `CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_DIR`, calea absolută către un director al rulării QA. Pune acolo un fișier obișnuit numit `scenario.json`, citit o singură dată la pornirea fiecărui proces. Runnerul și intrarea nativă sunt responsabile să califice directorul și binarul înainte de a porni copilul.

```json
{
  "schema": "CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_V1",
  "runId": "qa-nivel2-001",
  "scenarioId": "T401",
  "mode": "normal",
  "workers": [{"title": "Agent de probă", "instructions": "QA_AGENT_TACUT"}],
  "rules": [
    {"contains": "You were restarted by the app after a long silence or an interruption.", "mode": "silent"},
    {"contains": "QA_DELEGATE_T401", "mode": "delegate"},
    {"contains": "QA_AGENT_TACUT", "mode": "silent"},
    {"contains": "QA_AGENT_LUNG", "mode": "long"}
  ]
}
```

Regulile opționale compară literal câmpurile text din `turn/start.params.input`. Prima regulă care se potrivește alege modul. În celelalte ture se folosește `mode`. Un marker din instrucțiunile agentului selectează doar un comportament declarat în fișierul QA.

| Mod | Comportament după confirmarea `turn/start` |
| --- | --- |
| `normal` | Trimite `MISSION_FIXTURE_OK` și încheie tura. |
| `silent` | Ține tura deschisă. Confirmă un `turn/steer` adresat aceleiași ture fără rezultat sau finalizare. Un `turn/interrupt` valid închide procesul. |
| `crash` | Termină procesul cu codul 71, fără mesaj final al turei. |
| `long` | Trimite exact 1.048.576 de octeți ASCII, cu prefixul `MISSION_FIXTURE_LONG:`, în delte de cel mult 16 KiB și un rezultat complet. |
| `invalid_json` | Scrie o linie JSON invalidă înaintea răspunsului normal. |
| `approval` | Cere o aprobare sintetică prin protocol și continuă după răspunsul adresat ID-ului cererii. Comanda afișată este text de probă. |
| `question` | Cere alegerea `One` sau `Two` prin protocol și continuă după răspunsul adresat ID-ului cererii. |
| `delegate` | Trimite o singură cerere `item/tool/call` pentru `missions_start_agents`. Răspunde `MISSION_FIXTURE_DELEGATED` după `result.success: true`. La refuz încheie tura ca `failed`, cu `MISSION_FIXTURE_DELEGATION_REFUSED`. |

### Cârligele execuției 36 (COR-H)

Regulile pot purta, pe lângă `contains` și `mode`, câmpurile `text`, `correction`, `agent` și `expireAfterMs`. Fiecare mod primește exact câmpurile pe care le citește; altfel scenariul e refuzat. Modurile `reply`, `correct_reply`, `verify_read` și `write_file` există doar în reguli, nu ca `mode` implicit.

| Mod | Cine | Comportament |
| --- | --- | --- |
| `reply` | Coordonator | Răspunde exact `text` (de exemplu „PDF gata”) și încheie tura. |
| `correct_reply` | Coordonator | Cheamă `missions_correct` cu `wrong` = `text` și `correction`. Încheie cu `MISSION_FIXTURE_CORRECTED` sau `MISSION_FIXTURE_CORRECTION_REFUSED`. |
| `verify_read` | Coordonator | Cheamă `missions_verify_agent` pentru workerul cu titlul `agent`: `outcome: "passed"`, o notă, `covers` și `check: {"kind": "read"}`. Încheie cu `MISSION_FIXTURE_VERIFIED` sau `MISSION_FIXTURE_VERIFY_REFUSED`. |
| `write_file` | Worker | Scrie fișierul `text` (doar litere, cifre, `.`, `_`, `-`) în dosarul lui de lucru: copia lui Git, când proiectul are Git. Raportează un `fileChange` și un bloc `codevalanche-report`. |
| `write_pdf_verify` | Worker | Scrie `text` (implicit `raport.pdf`), un PDF de o pagină cu „attempt N”. N crește la fiecare tură care găsește fișierul, deci același nume primește alt conținut. Cere verificarea încercării N. |
| `approval_expires` | Worker | Cere o aprobare ca `approval`. Dacă nu primește răspuns în `expireAfterMs` (implicit 8000, maxim 600000), trimite `serverRequest/resolved` pentru cererea lui și încheie tura cu `MISSION_FIXTURE_REQUEST_EXPIRED`. |

Un worker din `workers` poate avea `isolation`: `"worktree"` sau `"folder"`, trimis neschimbat în `missions_start_agents`.

Lansarea unui worker pe Full adaugă după `app-server --stdio` argumentele `-c` ale cârligului de ștergere (`features.hooks`, `hooks.PreToolUse`, `hooks.state`). CLI-ul acceptă doar `--stdio` și perechi `-c`. Listează acel cârlig la `hooks/list` ca „trusted”, exact cum a fost declarat. Nu rulează nicio unealtă, deci cârligul nu se declanșează niciodată. `permissionProfile/list` oferă `:read-only` și `:danger-full-access`.

`workers` este o listă de 1–8 obiecte cu exact câmpurile text `title` (1–120 de caractere) și `instructions` (1–20.000 de caractere). Valorile trebuie să conțină text, iar fișierul complet are limita de 16 KiB. Lista este obligatorie când configurația poate selecta `delegate`. Exemplul folosește un marker separat pentru tura inițială a coordonatorului, astfel încât trezirile lui ulterioare să folosească implicit modul `normal`.

Pentru restart, regula pusă prima în exemplu selectează explicit `silent` după prefixul promptului emis de motor, chiar dacă markerul `QA_AGENT_TACUT` lipsește. Pentru un scenariu de cădere, regula de restart poate selecta `crash`. Runnerul confirmă identitatea workerului prin același `assignmentId` și `conversationId` în Overview și un ID de run nativ nou pentru acea conversație. Noul PID sau `turnId` din jurnalul fixture-ului confirmă noua execuție. Regula pe prefix aplică aceeași politică tuturor restarturilor din scenariul respectiv.

Fixture-ul citește doar configurația locală și stdin. Scrie cadrele pe stdout, diagnosticul pe stderr și jurnalul în directorul QA; modurile `write_file` și `write_pdf_verify` scriu în plus un fișier în dosarul lui de lucru. Nu lansează procese și nu accesează rețeaua. Un fișier de configurare lipsă, redirecționat sau invalid refuză pornirea. Handshake-ul și notificările turnului urmează `fn3_actor_probe.rs`. Forma întrebării urmează fixture-ul Codex din `run_native_process.rs`.

Jurnalul se află la `<CODEVALANCHE_PLAYLIST_MISSION_CLI_SCENARIO_DIR>/mission-cli-<pid>.jsonl`. Runnerul poate transmite directorul `control` din rularea QA ca valoare a variabilei. CLI-ul folosește creare exclusivă pentru fiecare PID. Fiecare linie conține `schema: "CODEVALANCHE_PLAYLIST_MISSION_CLI_JOURNAL_V1"`, `runId`, `scenarioId`, `pid`, `seq` începând de la 1 și `atMs` în timp Unix. Cele trei tipuri de eveniment au câmpuri suplimentare:

- `turn` cu `turnId` și `mode` la confirmarea unei ture. Pentru `delegate` adaugă numai `workerCount`.
- `steer` cu `turnId` și `watchdogNudge` la confirmarea unui mesaj pentru tura activă. Valoarea `true` înseamnă că fixture-ul a primit exact impulsul paznicului.
- `exit` cu `reason` egal cu `eof`, `interrupt`, `crash` sau `io_error`. Terminarea forțată de sistem poate opri procesul înainte de scrierea acestui rând.

Jurnalul nu conține prompturi, răspunsuri sau căi din cadrele protocolului. Pentru T401, runnerul poate corela `turn` și `steer` pe același PID și ID de tură, apoi observa tura de restart într-un jurnal cu PID diferit.

Pentru verificare în copia QA autorizată:

```powershell
cargo test --manifest-path teste/fixtures/missions-cli/Cargo.toml --offline
```
