# Inventar și politică Rust

Necesită Python 3.11+; folosește numai biblioteca standard și nu intră în produs.

```sh
npm run verifica:schimbarea -- --suita rust:policy
npm run verifica:schimbarea -- --suita test:rust-policy
npm run ci:local -- --only=rust-policy --no-cache
python3 scripts/rust/policy.py inventory
python3 scripts/rust/policy.py refresh-licenses
```

`check` este offline: citește manifestele și lockfile-urile native plus shell-ul Tauri, detectează dubluri de nume, căi inexistente, cicluri normale/de build (nu muchiile dev), versiuni multiple, declarații de dependențe necentralizate, profiluri împărțite, moștenirea linturilor, lipsa README-urilor și a testelor Rust detectabile static. Nu verifică stilul surselor, nu invocă modelele și nu limitează accesul oamenilor la funcțiile aplicației.

Noutățile produc câte o propoziție cu fișier, linie, constatare și reparație; exit-ul politicii rămâne zero. Pasul `rust-policy` din CI este informativ inclusiv dacă infrastructura checkerului eșuează; lipsa Python produce avertisment și verdict informativ NERULAT, fără a opri ceilalți pași. Testele istorice de păstrare se rulează separat prin `npm run verifica:schimbarea -- --suita test:rust-preservation`, astfel încât editările legitime viitoare să nu împiedice verificatorul. Numai proprietarul proiectului decide o eventuală trecere la blocare.

`exceptions.json` conține identitățile problemelor vechi: cheia include regula, fișierul și dependența (sau setul exact de versiuni pentru dubluri). Se elimină excepțiile rezolvate. Intersecția tuturor reviziilor comise ale listei împiedică adăugarea și reintroducerea unei excepții șterse; și această abatere începe ca avertisment. Clone-ul complet este necesar. Rularea în afara unui repo permite testele pe fixture-uri, dar nu verifică istoricul excepțiilor.

`licenses.json` este dovada offline a expresiilor SPDX returnate de `cargo metadata --locked --all-features --format-version 1` pentru TOATE cele 11 workspace-uri din inventar, fără filtru de platformă; include dependențe de build/dev și de Windows/macOS. `refresh-licenses` necesită Cargo și acces la registry, rulează separat de verificarea rapidă și scrie numai dacă toate workspace-urile reușesc. Nu schimbă lockfile-uri și nu rulează scripturi de build.

Hash-urile SHA-256 leagă dovada de lockfile-uri; checkerul avertizează dacă un lockfile se schimbă sau dacă un pachet rezolvat lipsește din dovadă. Evaluarea SPDX respectă AND/OR/paranteze/WITH și sintaxa Cargo veche cu `/`; un OR este acceptat dacă există o opțiune în lista permisivă, iar un AND cere toate opțiunile. Lista este o politică tehnică informativă; nu înlocuiește obligațiile de atribuire, distribuire a surselor sau decizia juridică. Nu auditează vulnerabilități și nu dovedește licența codului propriu.

Regula de destinație inventariată este `desktop/native/rust/<numele-pachetului>/Cargo.toml`, cu surse în `src/`; shell-ul are excepție de cale. Mutările, workspace-ul unic, dependențele și linturile comune, precum și profilul unic sunt AMÂNATE până la identificarea fișierelor rezervate Astra 104/105/107/108; checkerul nu pretinde că sunt deja implementate.
