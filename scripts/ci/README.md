# CI local

Necesită Node 24.24.0 și dependențele instalate cu `npm ci`. Nu construiește instalatoare și nu semnează sau publică versiuni.

```sh
npm run ci:local
npm run ci:local -- --full --keep-going
npm run ci:local -- --only=npm-audit,evals-fake
npm run ci:local -- --changed
npm run ci:local -- --changed --base=origin/main --only=localization-hygiene
npm run ci:local -- --no-cache --jobs=2
```

`--changed` compară starea de lucru cu merge-base-ul dintre HEAD și baza indicată, implicit `origin/main`. Include modificări comise pe ramură, staged, unstaged, ștergeri, redenumiri și fișiere noi neignorate. Baza trebuie să existe local (`git fetch origin claude/integrare-astra`). O bază absentă este eroare, fără presupunerea unui diff gol.

Modul rapid include și pașii full atinși; combinarea cu `--only` face intersecția. Dependențele necesare sunt adăugate automat. Harta din `local-ci-steps.mjs` și intrările pașilor existenți sunt folosite atât pentru selecție, cât și pentru cache. Pentru suitele Node sunt urmărite importurile, reexporturile, aliasurile `@/`, importurile template și căile literale de fixtures. Configurația, lockfile-urile și infrastructura schimbată impun suita completă; consumatorii loaderelor nerezolvabile sunt păstrați conservator; dacă nu se poate identifica un test dependent, suita rămâne completă, cu explicație în raport. Listele lungi de teste sunt împărțite în loturi pentru limita de comandă Windows.

| Mod | ID-uri |
| --- | --- |
| Implicit | `shared-ui`, `typecheck`, `lint`, `localization`, `tests`, `runner-tests`, `error-hygiene`, `application-errors` |
| Full / only | `v2`, `rust`, `native-prepare` |
| Audit | `npm-audit`, `npm-audit-report`, `cargo-audit`, `cargo-deny` |
| Browser / accesibilitate | `e2e-onboarding`, `e2e-gallery`, `e2e-rendered`, `e2e-tmpdir` |
| Native host | `native-fmt`, `native-clippy`, `native-test`, `native-build`, `native-host` |
| Supervisor | `supervisor-build`, `supervisor-test`, `supervisor-parity` |
| Harness / evals | `harness-tests`, `evals-fake` |

`harness-tests` include contracte de cale Windows și cere Windows. `cargo-audit` descoperă toate lockfile-urile de produs prin Git și exclude fixtures din `tests/`; nu acceptă zero lockfile-uri. `cargo-deny` este o verificare suplimentară cu politica implicită a uneltei dacă nu există `deny.toml`.

Cache-ul este în `test-results/local-ci-cache.json`. Cheia include conținutul și numele intrărilor, comanda/argumentele, workflow-ul, lockfile-ul npm, toolchain pins, versiunile Node, npm, Rust implicit și Rust selectat în workspace, platforma și arhitectura. Cache-ul se scrie numai după PASS, dacă intrările au rămas stabile pe parcursul rulării. Pentru build-uri se verifică și hash-urile artefactelor necesare; ștergerea sau schimbarea lor forțează execuția. Un eșec sau un preflight blocat elimină intrarea verde a pasului. Un cache corupt este ignorat. `--no-cache` forțează verificările selectate și actualizează apoi cache-ul.

Auditurile de securitate și planul online nu se memorează: advisory-urile și registrul se pot schimba fără modificări în repo. Raportul npm complet este informativ; verificarea de producție high/critical rămâne un gate separat.

Pașii independenți rulează în paralel, cu cel mult numărul de nuclee disponibile și cu limita opțională `--jobs`. Cargo, browserul/serverul Next și suitele produsului au resurse exclusive pentru a evita concurența pe aceleași artefacte. După primul eșec nu pornesc alte verificări fără `--keep-going`; cele deja pornite se termină și sunt raportate. Lipsa unei unelte sau a browserului este verificată inclusiv înaintea utilizării cache-ului.

Fiecare pas are log propriu în `test-results/local-ci-logs/<rulare>/<id>.log`. Tabelul afișează PASS, FAIL, INFO, „sărit, neschimbat” sau NERULAT, cu motiv și log. Raportul structurat este `test-results/local-ci-report.json`, schema `codevalanche.local-ci-report@2`; include selecția, testele alese, pașii amânați și excluderile permanente. Directorul este ignorat de Git.

Exit 1 înseamnă că un pas cerut a eșuat sau este NERULAT. Pașii neselectați și excluderile permanente sunt vizibili, dar nu schimbă exit-ul selecției. Un diff fără intrări relevante raportează explicit că nu a selectat pași.

Crossplatform build și release sunt neacoperite local: cer gazde/SDK-uri native, împachetare, semnare sau publicare. Calificarea/publicarea robotului, evals-live cu chei și cost, regression-ul nightly complet și publicarea statusului extern sunt de asemenea excluderi explicite. PASS local nu constituie dovadă pentru comportamentul Windows pe Linux, nici pentru un release.

## Erori și jurnale (ASTRA-110)

`error-hygiene` rulează fără cache, inclusiv pentru toate rădăcinile de produs urmărite în `--changed`, și emite numai avertismente; detalii în `scripts/astra110/README.md`. `application-errors` rulează regresiile comune, locale, de limite, actualizări și logging. Comanda focalizată: `npm run ci:local -- --only=error-hygiene,application-errors --no-cache --jobs=1`. Proba meniului Rust cere Cargo și dependențele crate-ului `tests/rust/diagnostic-logging`; gazdele fără Cargo o raportează NERULAT prin preflight.

## Igiena localizării (ASTRA-112)

Pasul `localization-hygiene` rulează `npm run verifica:schimbarea -- --suita check:localization` în modul normal sau separat cu `--only=localization-hygiene`. Constatările noi, excepțiile adăugate și cele retrase rămase în plafon sunt **avertismente**, cu ieșire 0; Maintainer decide orice trecere la blocare. Nu este o politică a modelelor sau a produsului.

`npm run verifica:schimbarea -- --suita test:localization` rulează testele verificatorului și testele existente de resurse.

## Politica Rust (Astra 115)

`npm run ci:local -- --only=rust-policy --no-cache` rulează testele checkerului și verificarea offline, fără Cargo, rețea sau compilare; folosește Python 3.11+ (`python3` în PATH), iar absența sa produce avertisment fără blocare.
Pasul este informativ, activ implicit, fără cache; nu activează nicio blocare nouă și nu schimbă restricțiile produsului.
Vezi `scripts/rust/README.md` pentru excepțiile descrescătoare și regenerarea dovezii de licențe.
