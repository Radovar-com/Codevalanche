# Extinderea playlistului — 6 noiembrie 2026

Toate probele noi sunt **nerulate încă în EXE**. Parsarea, importurile și verificarea TypeScript nu sunt rezultate PASS de utilizator. Agenții nu au pornit aplicația, servere sau builduri și nu au modificat aplicația, runnerul ori bibliotecile comune.

| Zonă | Probe implementate | Coduri | Commit principal / revizie |
|---|---:|---|---|
| A Setări și AI-urile tale | 20 | T041–T060 | c6baf0a44 |
| B Permisiuni și harness | 20 | T061–T080 | c3a897dae |
| C Navigare | 20 | T081–T100 | a915853cc |
| D Conversații | 18 | T101–T114, T117–T120 | c951a21cd / b7ccc73e3 |
| E Misiuni și Automatizări | 20 | T121–T140 | aab80fd3e / 18eecde18 |
| F Preview și servere | 16 | T141–T156 | eb1f7a709 / 65da41227 |
| G Limbi și aspect | 20 | T161–T180 | 26366c238 / ba235bd8c |
| H Robustețe | 14 | T181–T194 | f839118bc |
| I Buguri cunoscute | 27 | T201–T227 | 482cb894b / 85f14f9a7 |
| Principal: Stop Preview | 1 | T301 | d3bcc897c |
| **Total nou** | **176** | | |

PLAYLIST.md are 216 probe: cele 40 existente și 176 noi. Cele 15 P1 și criteriile lor sunt păstrate.

T115/T116 (limită de utilizare și reluare după reset natural), T199 (barieră nativă mid-write) și T200 (update-over-old izolat) sunt **scenarii nescrise/blocate**, nu teste implementate. Fișierele și codurile rezervate sunt păstrate; sunt excluse din playlistul executabil și din totalul de mai sus. D.md și H.md precizează fixture-urile lipsă.

Fiecare document A.md–I.md conține rezultatele concrete cerute, precondițiile reale și lista data-testid lipsă, cu fallback-uri existente. Gemini, conexiunile API și modelele locale cer precondiții reale dedicate; un skip nu este PASS. Gate-urile artificiale pentru Automations, F și G au fost eliminate.

T001/T006/T007/T010 rămân în linia principală de acceptare; rezultatele izolate nu sunt însumate pentru a pretinde un P1 complet verde. Pentru Stop Preview, testul nativ TCP/HMR a fost roșu înaintea reparației și suita nativă Preview a trecut 29/29 după ea; aceasta nu reprezintă executarea T301 în EXE.

T227 urmărește separat avertismentul real de mesaj nesincronizat observat în capturile P1. Este bug deschis; testul nou rămâne nerulat.
