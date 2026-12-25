# Teste

FN-4: testele de conservare și inventarul complet sunt în `tests/chat/fn4-*`; probele vocale noi în `tests/voice/fn4-*`. Rust folosește `CARGO_TARGET_DIR`, oracle-urile citesc `FN4_NODE_EXECUTABLE` (Node24.24.0), iar datele de probă sunt sub un `FN4_TEST_ROOT` explicit. Când o probă are nevoie de aceste valori și lipsesc, trebuie să dea eroare clară. Nu se folosesc profiluri reale sau căi personale fixate. Planul și starea verificărilor sunt în [audit/FN-4.md](../audit/FN-4.md).

Pregătirea portabilă și comenzile de verificare FN-4 sunt în [tests/voice/FN4-REPRO.md](voice/FN4-REPRO.md). Corpusul public și runtime-urile sunt fixate prin SHA-256; captura fizică originală rămâne numai local, cu hash în audit. Testele private Rust sunt incluse din fișiere ale zonelor. Inventarul rutelor și limitele integrării sunt în [audit/FN-4/route-owners.md](../audit/FN-4/route-owners.md).

Testele mutate sunt grupate după cei 15 proprietari din harta Astra 108; grupurile existente de componente, gate, E2E, scenarii și calificare rămân separate.

Comanda pe zonă execută fișierele mutate în folderul zonei; excepțiile păstrează comenzile originale din inventar. Rularea unei zone păstrează pregătirea autorităților native și flag-urile lane-ului existent:

```sh
npm run test:zona -- modele-locale
npm run test:zona -- chat
npm run test:zona -- agents
```

`modele-locale` este alias pentru `local-models`; sunt acceptate și aliasurile românești pentru celelalte zone.

| Zonă | Fișiere mutate |
| --- | ---: |
| `adapters` | 274 |
| `agents` | 408 |
| `automations` | 39 |
| `chat` | 233 |
| `contracts` | 66 |
| `diagnostics` | 48 |
| `git` | 187 |
| `limits` | 147 |
| `local-models` | 153 |
| `localization` | 128 |
| `plugins` | 30 |
| `settings` | 98 |
| `shared` | 311 |
| `updates` | 114 |
| `voice` | 76 |

`npm run test:organization` este informativ: verifică testele convenționale din `tests/`, referințele statice la fixture-uri și amplasarea pe zone; census-ul existent păstrează și inventarul bridge. Pentru citiri dinamice de fixture-uri, lipsa unei referințe statice nu dovedește singură că datele pot fi șterse.

`npm run ci:local` include verificatorul; noile avertismente nu blochează. Excepțiile istorice numai se elimină; istoricul Git semnalează readăugările. Decizia trecerii la blocare aparține lui Maintainer.

Harta pe fișier, fișierele păstrate pe loc, probele de conservare și rezultatele efective sunt în [auditul ASTRA-113](../audit/ASTRA-113.md). Probele istorice `npm run test:astra-113` sunt separate de CI-ul permanent și descriu numai acest lot.

## FN-4a: biblioteci Rust pentru voce și import

Testele și oracle-urile importului sunt în `tests/chat/fn4a-*`; cele pentru voce sunt în `tests/voice/fn4a-*`. Sunt declarate în manifestele celor două crate-uri din workspace-ul existent. Nu se rulează împotriva profilurilor reale. Orice cale, transport sau sink folosit de biblioteci este furnizat explicit de apelant.

Cu Node 24.24.0, dependențele instalate prin `npm ci`, Rust 1.100.1 și `CARGO_TARGET_DIR` setat la directorul comun autorizat:

```sh
cargo +1.100.1 test --release --locked --manifest-path desktop/native/rust/Cargo.toml -p codevalanche-conversation-import -p codevalanche-voice -- --test-threads=1
node --test tests/chat/fn4a-preservation.test.mjs
```

Testele vocale native cer modelele publice verificate, descărcate prin `fn4a-voice-download.mts`, și un corpus sintetizat existent (generatorul a fost retras odată cu oracolul Node). Transcrierea reală cere serverul și modelul Whisper fixate în catalog, pregătite în directorul ignorat de test. Niciun test nu copiază autentificare sau înregistrări personale. Instrucțiunile, hashurile, comenzile pentru proba de 500 MiB și rezultatele brute sunt în [raportul FN-4a](../audit/FN-4a.md) și subauditurile legate acolo. Verificați spațiul liber înainte de descărcări și compilări; limita lotului este 8 GiB, fără ștergeri automate.

Suita integrală include trei calificări locale de latență. Acoperirea finală documentată are 67 de teste funcționale/diagnostice trecute prin Cargo cu acele trei nume filtrate explicit, iar cele trei calificări au probe separate verzi. Comenzile și rezultatele fiecărei ținte sunt păstrate în raport; nu sunt prezentate drept o singură invocare nefiltrată. ASR folosește 31 de perechi pentru fiecare limbă și durează aproximativ 18 minute, cu pregătire identică a motorului înaintea fiecărei măsurători. Masca/prioritatea se aplică numai procesului de test și copiilor deținuți și se restaurează; nu se modifică setări globale.
Probele FN-5 pentru browser sunt în zona `tests/adapters/fn5-browser-*`; testele existente rămân în zonele lor. `npm run test:fn5:list` inventariază fișierele existente și harness-urile native fără build sau lansare de browser. După ridicarea pauzei de resurse, `npm run test:fn5:prepare` capturează separat referințele Source pe Chromium fixat; artefactele și modificările de baseline trebuie inspectate înainte de verificare. Captura nu este o dovadă că Rust trece. PNG-urile sunt în `audit/FN-5/baseline/screenshots`, iar corpusul temporar de cadre în `scratchpad/fn5/frames/source-baseline`. Verificarea nu suprascrie automat baseline-uri incomplete.

`npm run test:fn5` rulează probele native, contractele comparative, testele existente și verificarea TypeScript. Se pot selecta `test:fn5:native`, `test:fn5:contracts` sau `test:fn5:existing`; `npm run test:fn5 -- --native-only --native-ui` adaugă testul Windows WebView2 real. Testele private ale crate-urilor sunt incluse, iar probele native rulează serial pentru a păstra controlul focusului și al proceselor. Un build eșuat oprește verificările dependente, ca să nu folosească un executabil vechi.

Inventarul identifică și apelurile celor șase rute, reachability, modelele și consumatorii UI care nu au „browser” în nume. Fiecare vecin exclus are proprietar și motiv în `test:fn5:list`: browser-remote public, conversații/Git și calificarea exportului/instalatorului. `--include-neighbors` rulează și aceste domenii; excluderea nu depinde de rezultatul testului. `node scripts/fn5/summarize.mjs` produce indexul pe fișier al rezultatelor efective și refuză cazuri FN-5 lipsă, eșuate sau sărite; rerulările țintite și eșecurile inițiale rămân vizibile.

Importerele SafetyCore și leak execută scenariile reale din artefactul unitar Runtime, descoperit din mesajele JSON Cargo. Manifestul de verificare include SHA-256 pentru executabil și sursele sale; o sursă schimbată sau un filtru care rulează zero teste produce eșec. `test:fn5:existing` pregătește atât hostul nativ, cât și acest artefact. Intercalările de captură folosesc puncte private `cfg(test)` și Chromium real, fără înlocuirea rezultatelor browserului.

Regresia pentru mutația browser care așteaptă permitul proxy este inclusă în rularea nativă prin feature-ul de fixture `browser-ingress-queue-fixture`. Se poate rula separat cu `cargo +1.100.1 test --locked --manifest-path tests/adapters/fn5-browser-ingress/Cargo.toml --features browser-ingress-queue-fixture --test queued_mutation -- --nocapture`, cu aceleași variabile de izolare și ținta configurată. Fixture-ul este exclus din release și nu publică autorități în produs.

Lane-ul cere versiunile din `.node-version` și Rust 1.100.1, `CARGO_TARGET_DIR` configurat explicit și browserul fixat de `playwright-core/browsers.json` instalat în `scratchpad/fn5/browsers`. Verificarea spațiului de 25 GiB poate fi omisă explicit cu `--ignore-disk-space`. Profilele, mediul utilizatorului și datele testelor sunt izolate în `scratchpad/fn5/temp`; lane-ul nu curăță alte directoare. `Ctrl+C` oprește arborele propriului proces și nu pornește următorul fișier. Rezultatul fiecărei comenzi se salvează imediat în `audit/FN-5/verification/run.json`, cu log separat. Un raport incomplet sau întrerupt nu dovedește un verde integral. Starea efectiv verificată este în [audit/FN-5.md](../audit/FN-5.md).
Testele FN-6 Rust și diferențiale sunt în zona `git`; [comenzile și izolarea](git/FN-6.md) includ Node/Vite explicit, target Cargo extern și proba PR real opt-in.

FN-2 păstrează testele noi în zonele `adapters`, `plugins`, `chat`, `limits` și
`local-models`. Probele Rust Windows de ingress/scope rulează din harness-ul fără
GUI `tests/rust/astra129-demand`. Testele `tests/chat/fn2-image-ingress.test.mjs`
validează măsurătorile publicate; colectarea reală DNS/TLS și cele două perioade
de polling sunt comenzi separate, documentate în [runbook-ul FN-2](../audit/FN-2-runbook.md).
Testele native pentru orchestrarea rulărilor FN3 au comenzi și limite de calificare în [ghidul run-domain](agents/fn3-run-domain-README.md).
