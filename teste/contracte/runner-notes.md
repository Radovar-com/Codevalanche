# Predare D — runner, profil și rapoarte

Checkout: `C:\Users\dev\Desktop\SampleApp\Creator`, ramura `teste/playlist-exe`. Nicio editare în fostul worktree D. Fișierele root/E și indexul lor sunt păstrate.

## Intrarea unică

```powershell
& .\teste\run.ps1 -Set P1
& .\teste\run.ps1 -Set Tot -Raport 'C:\folder-raport'
& .\teste\run.ps1 -Set P1 -Cod T001
```

Opțional `-Exe` și `-DeschideRaport`. Fără alte întrebări interactive; lansatorul oferă doar Rapid/Tot.

Debug izolat: `-Cod Txxx` validează codul în playlist și în set înainte de preflight/reset/lansare, apoi filtrează fișierul exact `Txxx.spec.ts` și cuvântul ID prin `--grep '(^|\s)Txxx\b'`; configul păstrează filtrul setului. Ancora simplă `^Txxx` nu funcționează pe titlul complet Playwright1.64.1 care include prefixe de suită/fișier (listingul a reprodus0teste). Raportul continuă să includă toate probele setului, cu cele neexecutate lipsă, deci o singură probă nu poate autoriza P1 complet. Cod necunoscut/malformat/din alt set: exit1, `invalid-selection`, fără lansare.

T020: runnerul face Push-Location către checkout înainte de orice proces copil și Pop-Location în finally. Pornirea din Desktop/system32 nu schimbă baza fișierelor relative ale fixture-urilor, iar shell-ul apelant își recapătă directorul. `runner-cwd.ps1` a reprodus RED directorul moștenit, apoi GREEN cu un node.cmd sintetic care doar înregistrează cwd și refuză imediat, fără aplicație.

Runnerul preferă `%APPDATA%\creator-desktop-test\control\installed-exe.json` cu `{ "exe": "calea instalată" }`, apoi calea instalată cunoscută. Executabilul este validat cu guardul root înainte de reset/lansare. Vechiul EXE fără marker este refuzat. Nu există server de dezvoltare sau fallback3000.

Profilul este fix la rădăcina OS `creator-desktop-test`. `control/execution.lock` FileShare.None este ținut pe întreaga rulare, inclusiv export. Resetul ia separat `control/app.lock`, validează layoutul exact și șterge numai `live`; refuză reparse/junction și surse hardlink. Frozen baseline este un blueprint Guest cu două proiecte/conversații goale; E le creează prin rutele/UI reale. Nu se fabrică auth sau baze de date.

Corecție MSIX: rădăcina este calea **fizică**, confirmată o singură dată per modul prin `fs.realpathSync.native`, nu aliasul Roaming virtualizat. Pointerul `teste/local-settings.json` (ignorat) păstrează `{schema:1,profileRoot}`; este reutilizat de runner, Desktop și Task Scheduler. Validarea cere leaf `creator-desktop-test`, descendență din AppData al utilizatorului real, fără directoare de producție/reparse/hardlink. Runnerul setează temporar `APPDATA=dirname(rootPhysical)` și îl restaurează. Instalarea launcherului/programării persistă același pointer; preview-ul nu activează nimic.

Guard legacy/extern: după lease și înainte de preflight/reset/lansare, o singură interogare CIM locală, limitată la5s, detectează cargo/rustc/makensis și Node builderul cunoscut/Next build. Selectează numai Name/ProcessId; CommandLine există doar ca predicat WQL pe server și nu este returnat/raportat. Build activ sau CIM indisponibil refuză suita cu exit1 și raport `blocked-build`, mesaj RO. Nu este un monitor și nu înlocuiește lease-ul: un actor legacy care începe ulterior nu participă atomic la protocol. Contractul `runner-build-guard.ps1` este scris pentru verificare după IDLE; nu a fost executat în fereastra build-ului extern activ.

Preflightul acceptă și instalarea izolată în `rootPhysical/installed` numai cu receipt-ul root `control/test-install.json`, verificat de `assertTestInstallReceipt` pe hashul actual și de `assertInstalledExecutable` pe marker/cale. Nu creează receipt-uri și nu produce `observed:true`; instalarea și dovada NSIS rămân ale principalului.

## Env și contracte

- Runnerul setează temporar `PLAYLIST_EXE`, `PLAYLIST_RUN_ID`, `PLAYLIST_PROFILE_ROOT`, `PLAYLIST_STAGE_DIR`, `PLAYLIST_REPORT_DIR`, `PLAYLIST_SET`, apoi restaurează mediul procesului.
- Stage exact: `%APPDATA%\creator-desktop-test\artifacts\<run-id>`. Toate outputurile Playwright/HTML temporare sunt aici.
- Raport implicit: directorul exterior `Creator\_teste\rapoarte\yyyy-MM-dd_HHmm`, ora GTB/Europa. Coliziunile primesc sufix, fără suprascriere.
- Cod0 numai selecție completă trecută; cod1 pentru fail/incomplete/missing/awaiting-data/infrastructură. T002/T011 în așteptare nu cresc failed.
- Root: `InstalledApp.launch`, page/context/browser, pid/runId/profileRoot, pulse/beginTest/restart/stop/isRunning. `beforeRestart`, `beforeStop`, `page` au listeneri async așteptați. D nu implementează alt controller.
- E: `seedBaseline(app)` din `teste/lib/user-journeys.ts`, folosind `teste/date/baseline.json` (key/name/relativeRoot/conversations).
- A build gate: `tools.installedApp={exe,sha256,pid,runId,observed:true}` provine numai din fixture după launch/pulse validat și readonly app.sha256 calculat de root. Reporterul refuză schimbarea hashului/EXE-ului în aceeași rulare; restarturile păstrează lista PID-urilor observate. Finalize păstrează identitatea. Preflightul fără EXE nu fabrică observed.

## Dovezi și raport

Un worker, fără retry, timeout120s; specurile cu agenți reali pot seta180s. Fixture-ul atașează numai contextul InstalledApp și validează pulsul/profile/pid/runId înainte de captură. Fiecare restart închide segmentul și deschide altul după noua validare.

Native `page.screencast.start({path,size})/stop`, trace Playwright, screenshot inițial/final, puls JSON verificat și jurnal JSON/minut. Trace are `snapshots:false` pentru a exclude DOM/network bodies/headers; păstrează screenshot/action trace. Capturile care se pierd după închiderea/deconectarea intenționată sunt avertizate explicit, fără fișiere inventate. Cleanup este bounded prin controllerul deținut, fără taskkill după nume.

Raportul standard Playwright este păstrat sub `playwright/index.html`, lângă adaptorul RO `raport.html`, `rezultat.json` și `dovezi/Txxx/`. Copierea refuză surse din afara stage, legături/hardlink și suprascriere. Textul/jurnalele sunt redactate; nu se citesc directoare externe ale furnizorilor sau profilul personal. Rulările oprite înainte de Playwright au raport RO incomplet, fără link spre un raport Playwright inexistent.

T019: după fiecare test încheiat, reporterul scrie și publică progresul RO/JSON și dovezile deja capturate. Directorul final este rezervat prin markerul runId; altă rulare nu poate fi suprascrisă. Progresul rămâne `in-progress`, complete:false/exit1 până la onEnd, inclusiv dacă toate cazurile au fost înregistrate. Prerechizitele statice skipped+awaiting-data rămân în așteptare fără execuție inventată; un rezultat real failed le înlocuiește. Publicările sunt serializate (Playwright nu așteaptă Promise-ul onTestEnd), iar onEnd așteaptă coada. Checkpointurile JSON sunt păstrate în `progres/`; HTML-ul standard este copiat numai când există. Contractul Node `report-progress.test.mjs` omoară numai propriul reporter copil după confirmarea publicării și verifică persistența JSON/RO/dovezilor; nu lansează aplicația.

Versiunile sunt citite la runtime din pachetele reale și păstrate în `rezultat.json`. După alinierea autorizată de root, Playwright este1.64.1. D nu a instalat dependențe.

## Comenzi mici executate după confirmarea IDLE

```powershell
node --experimental-strip-types --test --test-concurrency=1 teste/contracte/report.test.mjs teste/contracte/report-files.test.mjs teste/contracte/reporter.test.mjs
node teste/contracte/runner-types.mjs
& teste/contracte/runner-profile.ps1
& teste/contracte/runner-helpers.ps1
& teste/contracte/runner-preflight.ps1
```

12 contracte Node PASS. PS profile/lease/reset/reparse/hardlink, helpers preview și preflight negativ PASS. Preflight cu EXE inexistent: exit1,0failed,2awaiting-data,13missing; raport exportat numai în sandboxul profilului de test. Nicio aplicație lansată.

Config listing P1:15 teste/15 fișiere, exit0. Listarea nu produce rezultate de execuție. Tipizarea țintită config/fixture/reporter cu opțiunile tsconfig root: PASS, fără emit/cache.

RED real: layout cu AppLock modificat ocolea lease-ul; acum este refuzat. RED real: reporterul forța exit1 la --list; acum discovery este separat de execuție. Primul tsc CLI fără opțiunile root a urmărit multe importuri UI și a eșuat pe configurare; nu este declarat verde. Verificarea restrânsă corectă este comanda de mai sus.

Peer review E: baseline/capture/restart și exit incomplete coerente; Important găsit și reprodus RED — annotation awaiting-data ascundea un failed/timedOut/interrupted la T002/T011. Acum numai status skipped poate deveni awaiting-data; eșecurile reale rămân failed. Nicio rulare de aplicație făcută în review.

## Pași care rămân principalului

- Executabil capabil instalat și guard valid, apoi demonstrația reală P1 cu agenți reali. D nu a lansat/compilat/instalat EXE și nu declară P1 trecut.
- T002/T011 rămân awaiting-data, fără chei/conturi în frozen sau rapoarte.
- `Instaleaza-Desktop.ps1` și `Instaleaza-Programare.ps1` au produs numai preview în profil. `-Instaleaza` pune launcherul pe Desktop/activează Task Scheduler03:00 GTB, InteractiveToken, fără parolă sau elevare. Nu au fost activate de D.
- Integrarea după build folosește aceeași intrare și verifică exitul; D nu editează buildscripturile root.

Nu s-au șters fișiere în afara profilului de test; nu s-au lansat suite mari, server3000 sau procese de aplicație. Nu s-a făcut fetch/push/GitHub. Previewurile și artefactele contractelor sunt păstrate sub profilul separat.
