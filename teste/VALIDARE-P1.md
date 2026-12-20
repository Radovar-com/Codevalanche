# Acceptare P1 pe candidatul QA instalat

## QA12 — două rulări consecutive, 6 noiembrie 2026, 19:13–19:34

Reparația profilului este în 3d209760a: cache-ul volatil dispărut nu mai este confundat cu o eroare de acces. Trei regresii au fost roșii înainte; 7/7 teste Rust și contractul reset/lease/reparse au trecut. Fără retry al testelor sau al lansării.

| Rulare | Run ID | Automate | FAIL / lipsă | Manual |
|---|---|---|---|---|
| 1 | 20261106-171344-231c15bd | 14/14 PASS | 0 / 0 | T002 Google skip |
| 2 | 20261106-172335-87b296e9 | 14/14 PASS | 0 / 0 | T002 Google skip |

- [Raport 1](C:/Users/dev/Desktop/SampleApp/_teste/rapoarte/2026-11-06_191344-QA12-P1-1/raport.html).
- [Raport 2](C:/Users/dev/Desktop/SampleApp/_teste/rapoarte/2026-11-06_192335-QA12-P1-2/raport.html).
- EXE installed/qa12, SHA-256 a4e3031f93a15db98afbee69cfdb22b3a7c6c697e3963a1da1ddd69ee47d62fd.
- Installer SHA-256 cabab0615cdcd40c6a9b435878eccdaf32cef471c024b42066d8a5c3d7fd8c0f.
- T014 PASS în ambele: 1308/1051/1051 ms, apoi 1696/1131/1060 ms.
- Close: 84 ms, apoi 100 ms, cu verificare după redeschidere.

Ambele rapoarte au runnerStatus=finished. Exitul global rămâne 1 și complete=false pentru setul de 15 deoarece Google este explicit manual; nu am schimbat poarta de publicare pentru a-l ascunde. Aceasta este acceptarea cerută a celor 14 automate, fără acceptare de producție. Nu s-a înlocuit aplicația personală. Tot integral pe QA12 și cele șapte buguri distincte nu sunt declarate verzi din acest rezultat.

## Istoric QA9 — păstrat, nu starea curentă

6 noiembrie 2026. O singură rulare completă, fără retry: **13/13 probe independente de date PASS**, zero FAIL/skip nejustificat/lipsă. T002 și T011 așteaptă date dedicate. Setul complet de 15 rămâne incomplet, exit1, fără acceptare de producție.

- Run: 20261106-061607-8537593e; durată aproximativ 10 minute.
- Raport: C:/Users/dev/Desktop/SampleApp/_teste/rapoarte/2026-11-06_0816/raport.html
- EXE instalat 1.1.29, profil separat installed/qa9. SHA256 bd1cdf9ab7d575ae7612bc54bf3b015321e7749ca791a6d1ecf4a83c99a18a56.
- Instalator: Codevalanche-Desktop-Setup-1.1.29-dev.20261106-060741-tauri.native.exe; SHA-256 804f0d9341a4b97618bd2acbdb3fbe35360ad4a5f86f7bf1ebf64afa5fec233f.
- Bridge SHA-256 85c330d913fd2e5127e44ff81a4b4bab08c3edb0104f70b65c30bb9321eabd0a. Bytes instalate comparate cu NSIS extras. Sursă build 826788e49, identitate rehearsal izolată.

| Probă | Rezultat | Observație efectivă |
|---|---|---|
| T001 | PASS | Acasă este utilizabilă; aplicația a raportat 1923 ms, robotul s-a atașat și a verificat în 2110 ms. |
| T002 | Așteaptă date | așteaptă date de test |
| T003 | PASS | Proiectul Playlist T003 173d7823 este unic în registrul real și are compozitorul deschis. |
| T004 | PASS | Codex a răspuns, tura s-a încheiat, iar citirea nativă a fișierului a.txt confirmă exact textul cerut. |
| T005 | PASS | Claude a răspuns, tura s-a încheiat, iar citirea nativă a fișierului b.txt confirmă exact textul cerut. |
| T006 | PASS | Serverul codex a răspuns după ambele ture și a fost afișat în Preview. |
| T007 | PASS | Serverul claude-code a răspuns după ambele ture și a fost afișat în Preview. |
| T008 | PASS | Ambele CLI-uri reale au scris fișierul; selecția Acces complet este înregistrată și nu există evenimente de aprobare. |
| T009 | PASS | Cardul de aprobare real a apărut; după Permite, comanda a scris fișierul și tura s-a încheiat. |
| T010 | PASS | Ambele ture aparțin aceleiași conversații; a doua a primit Acces complet și s-a încheiat fără aprobare. |
| T011 | Așteaptă date | așteaptă date de test |
| T012 | PASS | După redeschiderea EXE-ului, același proiect, conversația, mesajul și fișierul sunt păstrate. |
| T013 | PASS | Close a dispărut stabil în 132 ms; procesul s-a închis și conversația/fișierul au fost restaurate. |
| T014 | PASS | Cele trei schimbări au afișat proiectul și fișierele corecte în 1768, 1280, 1278 ms, fără revenire la proiectul anterior. |
| T015 | PASS | Pulsul aplicației instalate confirmă Rust activ și backend Node oprit; proiectul și fișierele sunt disponibile. |

Pentru fiecare probă trecută există capturi PNG, video WEBM, trace ZIP și jurnal. Fișierele atașate sunt prezente și nenule. T013 are avertismente pentru segmentul final pierdut la dispariția ferestrei; dovezile anterioare și de după redeschidere sunt păstrate. Nu se pretinde filmare completă a acelui segment.

**Bug deschis separat:** în capturile T006/T007 apare toastul că ultimul mesaj nu s-a sincronizat. Criteriile de server/ture/Stop au trecut; aceasta nu certifică sincronizarea tuturor mesajelor. T227 este noua regresie, nerulată. Nicio reparație de sincronizare nu este declarată făcută.

Sunt păstrate rapoartele roșii 0718/0734 și 0744 (ultimul: 12 PASS / 1 FAIL Stop / 2 așteaptă), fără a combina rezultate. Testele au găsit două cauze native principale: heartbeat Parked Codex și răspuns HTTP Claude fără EOF; apoi Stop Preview cu Interrupted infinit. Regresia TCP a fost roșie înainte; suita Preview 29/29 după corecție 3989ea2c9, test revizuit 204ba7dc1.

Instrumentarea UI bb6825b63 a fost adăugată în sursă după buildul QA și nu este inclusă în acest EXE. Typecheck: 21 teste strict, localization 264/264, verify:shared-ui 0 finding și ui:guard 0 valori noi au trecut. Cele 4 avertismente unmatched exception din verify:shared-ui sunt vechi și nu au fost eliminate pentru a obține verde.

Noaptea următoare: task Windows Codevalanche-Playlist-Noapte, 7noiembrie 2026 la 03:00 Europa, -Set Tot. Nu a fost pornit manual. Raportarea în chat este programată o singură dată la 08:00, automation raport-playlist-dup-noaptea-de-test. T002/T011 se pregătesc abia după raportul nopții, fără secrete în chat. Nimic publicat/GitHub.
