# Testele aplicației instalate

Intrarea unică este `teste\run.ps1`. Robotul se conectează prin Playwright la WebView2 din EXE-ul instalat, în modul explicit de test. Nu pornește un server Next.

```powershell
& 'C:\Users\dev\Desktop\SampleApp\Creator\teste\run.ps1' -Set P1
& 'C:\Users\dev\Desktop\SampleApp\Creator\teste\run.ps1' -Set Tot
```

Pe Desktop, `Ruleaza-Testele.cmd` oferă Rapid sau P1. P1 deschide raportul. Programarea `Codevalanche-Playlist-Noapte` rulează Tot zilnic la 03:00 UTC, cu utilizatorul conectat la Windows.

Rezultatele sunt în `C:\Users\dev\Desktop\SampleApp\_teste\rapoarte\AAAA-LL-ZZ_HHMM\`: `raport.html`, `rezultat.json`, raportul Playwright și `dovezi\Txxx\`. Capturile, video, trace și jurnalul sunt atașate pe probe. Un raport întrerupt rămâne incomplet.

Codul de ieșire este 0 numai când toate probele selectate au trecut. Login-ul și cheia Claude sunt în așteptarea datelor dedicate testelor; această stare nu este nici PASS, nici FAIL și nu autorizează livrarea. Nu se introduc parole sau chei în fișierele din checkout ori în rapoarte.

## Rapid fără aplicația instalată

Rulează comanda din rădăcina checkoutului, în PowerShell.

```powershell
.\teste\run.ps1 -Set Rapid
```

Rapid verifică mai întâi ID-urile emise în UI. Rulează apoi contracte JS UI–Rust, două suite de componente montate în Chromium headless și probele din biblioteca Rust a rutelor desktop. Folosește dependențele Node, Chromium Playwright și toolchainul Rust deja pregătite. Cargo rulează offline și refolosește `CARGO_TARGET_DIR` sau cache-ul local `.cache/playlist-rapid/cargo`. Bugetul comun este de 295 s. Un eșec sau un timeout oprește rularea cu cod de ieșire nenul.

Rapid verifică dacă ultimul commit schimbă o zonă de produs fără să adauge sau să modifice un caz activ mapat la acea zonă. Pentru un interval de commituri rulează `node teste/garda-acoperire.mjs <base> <head>`. Excepția pentru un commit se consemnează în mesajul lui, cu un trailer `QA-Coverage-Exception: <motiv>`.

O probă instabilă se poate înscrie în `teste/CARANTINA.json` pentru maximum 24 h, cu motiv și câte o dovadă de trecere și de eșec. Rapid refuză registrul dacă termenul a expirat. Rularea probei și verdictul rămân în raport, împreună cu perioada de carantină.

## Rulare pe patru benzi

Din rădăcina checkoutului, cu un EXE QA instalat care include opțiunea `--test-lane`:

```powershell
node .\teste\run-lanes.mjs P1 "$exe"
node .\teste\run-lanes.mjs Tot "$exe"
```

`$exe` este calea absolută către executabilul QA. Rulează P1 și Tot separat, după încheierea rulării seriale. Runnerul verifică capabilitatea EXE și fixează hash-ul pe toată rularea. Intrarea serială de mai sus rămâne referința pentru comparație.

Fiecare bandă are propriul profil `creator-desktop-test-1` … `creator-desktop-test-4`, director `live/projects`, port local 49221 … 49224 și lacăte `execution.lock` / `app.lock`. Benzile 1 și 2 primesc probele cu agenți reali și codurile neclasificate. Când o probă existentă începe să trimită mesaje unui agent real, scoate codul ei din lista `withoutRealAgent` din `lib/lanes.mjs`.

Pregătește separat datele dedicate benzilor înainte de comparația cu serialul. Agenții folosesc directoarele `agent-home/.codex` și `agent-home/.claude` ale benzilor 1 și 2. Probele Preview care copiază Vite cer cache-ul fizic Vite 8.3.6 în `fixture-cache/vite/node_modules` al benzii din `plan.json`. T002 și T011 folosesc propriile fixturi dedicate din `control/credentials` și pot rămâne în așteptare. Runnerul nu migrează date, chei, autentificări sau cache-uri din profilul serial.

Raportul comun `raport.html` și `rezultat.json` apar în `_teste/rapoarte/benzi-<id>`. Un al treilea argument poate indica un folder nou pentru raport. `plan.json` înregistrează împărțirea înainte de pornire, iar `banda-1` … `banda-4` păstrează rapoartele și dovezile individuale.

## Rulare serială și referințe

Pentru depanare, aceeași intrare acceptă `-Cod T004`. Aceasta execută doar proba cerută; raportul păstrează celelalte probe ca lipsă, deci rămâne incomplet.

Profilul este separat, cu numele `creator-desktop-test`. Pointerul local ignorat `teste/local-settings.json` păstrează calea fizică Windows, inclusiv când aplicația Codex folosește virtualizarea MSIX. Resetarea atinge numai subdirectorul `live` al acestui profil. Runnerul refuză suprapunerea cu un build sau cu altă rulare.

Playlistul permanent este în `PLAYLIST.md`; fiecare cod are un fișier cu același nume în `specs`. Orice bug nou primește rând înainte de reparație.

Ordinea de acceptare stabilită de Maintainer la 6 noiembrie 2026: P2 rămâne înghețat până când toate cele 13 P1 independente de date trec în aceeași rulare pe același EXE. Nu se însumează PASS-uri individuale. După corecțiile Codex și Preview Claude se face un singur build, urmat de o singură rulare P1 completă, fără retry. T002 și T011 rămân în așteptarea datelor dedicate. Taskul de la 03:00 trebuie lăsat să pornească singur o noapte; pasul uman pentru date se pregătește abia după verificarea raportului acelei nopți. Nu se face push.

Instrucțiunea ulterioară a autorizat redactarea P2/P3 în paralel. Cele 176 de probe noi sunt implementate și verificate static, **nerulate încă în EXE**; cele patru scenarii fără fixture sigur sunt inventariate separat și nu umflă numărul implementat. Vezi `propuneri/INDEX.md` și inventarul identificatorilor. După găsirea blocajului real Stop Preview, Maintainer a autorizat explicit al doilea build QA. Acesta a trecut 13/13 P1 fără date în rularea completă `20261106-061607-8537593e`; `VALIDARE-P1.md` păstrează dovada și limitele. Setul complet de 15 rămâne incomplet până la datele dedicate.
