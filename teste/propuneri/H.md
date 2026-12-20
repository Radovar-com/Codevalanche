# Zona H — Robusteză, repornire și recuperare

14 probe implementate: T181–T194. T199–T200 sunt scenarii NESCRISE/BLOCATE cu fișiere placeholder deja rezervate, excluse din numărul implementat și din playlist-ul executabil. T195–T198 rămân nealocate. Fiecare fișier are exact un `test()`. Helperul propriu este `teste/specs/areas/h.ts`; PLAYLIST.md este integrat separat de coordonator.

## Rânduri exacte pentru PLAYLIST.md — 14 probe implementate

| Cod | Prioritate | Ce face omul | Ce trebuie să vadă |
|---|---|---|---|
| T181 | P2 | Oprește complet instanța de test și pornește un proces EXE nou pe același profil separat. | PID-ul se schimbă, pulsul confirmă Rust activ și Node retras oprit, Acasă este gata în sub 5 secunde, iar markerii exacți Alfa și Beta pot fi citiți. |
| T182 | P2 | Apasă rapid, alternativ, taburile Alfa și Beta de opt ori și încheie în Beta. | Un singur tab Beta este selectat; URL-ul, sidebarul, breadcrumb-ul și sursa arată Beta, markerul Alfa nu este afișat în Files, iar ambii markeri rămân exacți în proiectele lor. |
| T183 | P2 | Alternează rapid Home și taburile proiectelor, apoi încheie în Alfa. | Identitatea finală din URL, sidebar, tab și Files rămâne Alfa, cu markerul și sursa Alfa exacte, fără întoarcere la Beta. |
| T184 | P2 | Salvează prin compare-and-swap un fișier Unicode cu CRLF și un fișier gol, apoi apasă Close și redeschide. | Procesul iese curat; același proiect revine selectat, iar fișierele păstrează exact ultima versiune și conținutul gol. |
| T185 | P2 | Îi cere lui Claude un fișier exact, așteaptă tura încheiată, apasă Close și redeschide. | Același proiect și aceeași conversație revin cu promptul și răspunsul exact, fără duplicări; fișierul Claude este identic. |
| T186 | P2 | Încheie două ture Codex în aceeași conversație, apoi apasă Close și redeschide. | Revin exact cele două prompturi și cele două răspunsuri în aceeași ordine și cu același titlu salvat; fișierul primei ture rămâne exact. |
| T187 | P3 | Repetă de trei ori Close și redeschiderea după salvarea unui fișier. | Fiecare proces iese curat; selecția și conținutul rămân aceleași, iar listele ID-urilor proiectelor și conversațiilor nu pierd sau multiplică intrări. |
| T188 | P2 | După confirmarea înlocuirii CAS a unui fișier, oprește forțat numai instanța de test și o recuperează. | Oprirea este raportată drept anormală; noul PID confirmă același runId și profil, iar ultima versiune completă Unicode este păstrată exact. |
| T189 | P2 | Scrie conținut diferit în același nume de fișier din Alfa și Beta, selectează Beta, oprește forțat instanța de test și o recuperează. | Beta revine selectat; fiecare fișier rămâne în proiectul său cu propriul conținut exact, iar schimbarea ulterioară a taburilor arată markerii corecți. |
| T190 | P2 | Oprește forțat instanța de test după o tură Claude deja încheiată, apoi o recuperează. | Conversația și răspunsul exact revin, tura păstrează statusul finished și conversationId, iar fișierul rămâne exact. |
| T191 | P2 | Oprește forțat instanța de test în timp ce o comandă Codex așteaptă aprobare, o recuperează și trimite o cerere nouă în aceeași conversație. | Comanda veche nu scrie fișierul și nu rămâne cu aprobare executabilă; noua cerere are runId distinct și scrie octeții exacți numai după Permite. |
| T192 | P2 | Apasă Close când o comandă Codex așteaptă aprobare, redeschide și cere din nou comanda. | Close iese curat fără scriere neaprobată; tura veche este reconciliată, iar noua tură cere o nouă aprobare și produce exact fișierul numai după Permite. |
| T193 | P2 | Tastează un draft Unicode netrimis, așteaptă confirmarea durabilă, apasă Close și redeschide. | Revin proiectul, conversația și textul exact al draftului; ruta durabilă confirmă același body și nu apare niciun mesaj trimis. |
| T194 | P2 | Modifică de două ori draftul și, după confirmarea durabilă a ultimei revizii, oprește forțat instanța de test și o recuperează. | Aceeași conversație revine cu ultima revizie exactă, confirmată în UI și în documentul durabil; textul nu este trimis automat. |

## NESCRISE/BLOCATE — nu se numără ca probe implementate

| Cod rezervat | Prioritate propusă | Scenariu necesar | Condiție care lipsește |
|---|---|---|---|
| T199 | P3 | Întrerupere între scrierea temporară și commit; recuperarea trebuie să dea exact versiunea veche sau nouă, niciodată parțial. | Barieră nativă de test deținută și receipt verificabil al fazei. Fișierul este skip static și nu implementează scenariul. |
| T200 | P3 | Update peste versiunea veche numai în instalarea rehearsal, cu date exacte before/after și rollback. | Fixture upgrade-over-old deținut și receipts verificabile pentru ambele versiuni, installer-e, destinație, profil și identitate uninstall. Fișierul este skip static și nu implementează scenariul. |

## Starea probelor

| Cod | Stare |
|---|---|
| T181 | nerulat încă |
| T182 | nerulat încă |
| T183 | nerulat încă |
| T184 | nerulat încă |
| T185 | nerulat încă |
| T186 | nerulat încă |
| T187 | nerulat încă |
| T188 | nerulat încă |
| T189 | nerulat încă |
| T190 | nerulat încă |
| T191 | nerulat încă |
| T192 | nerulat încă |
| T193 | nerulat încă |
| T194 | nerulat încă |
| T199 | nerulat încă |
| T200 | nerulat încă |

## Fixture-uri, siguranță și limite

- T181–T194 cer Windows și `CODEVALANCHE_PLAYLIST_H_READY=1` la colectare, înaintea fixture-ului `installed`. Flagul confirmă doar precondițiile; fixture-ul verifică efectiv EXE-ul, profilul separat, PID/runId, autoritatea nativă, modul test și autentificările ambelor CLI oficiale. Fără flag se declară skip explicit, nu PASS.
- Fixture-ul comun pregătește deja două proiecte pe profilul curat și face un restart înaintea corpului probei. T181 măsoară o nouă pornire de proces după ieșire completă, cu profil păstrat; nu pretinde boot cu cache-ul OS gol sau profil nou fără seed. Nu sunt golite cache-uri ale sistemului și nu este pornit serverul Next.
- Toate fișierele se află sub `creator-desktop-test/live/projects`. `ownedPath` validează domeniul și strămoșii fizici înaintea accesului; scrierile și citirile trec prin autoritatea Files existentă, cu CAS `absent` sau hash SHA-256 al versiunii cunoscute. Nicio scriere directă în profil sau stare sintetică nu înlocuiește salvarea aplicației.
- Close este butonul nativ real `playlist-window-close`, urmat de `waitForExit` și verificarea ieșirii curate înaintea restartului. Crash folosește exclusiv `InstalledApp.terminateForTest`, după pulsul de ownership; `waitForExit` trebuie să respingă oprirea anormală înainte de `recoverAfterCrash`. Nu se folosește taskkill, nume de proces, PID străin sau profil personal.
- După restart, selecția se citește înaintea oricărei navigări de reparare. Probele de conversație completă folosesc helperul real de restaurare. În T186 sunt comparate corpurile exacte ale ambelor răspunsuri, nu textul controalelor de mesaje sau ID-ul optimist al mesajului.
- T182/T183 folosesc clickuri UI reale fără a aștepta fiecare proiect intermediar. Verificarea finală folosește helperul existent `switchProjectTab`: URL, workspaceId din sidebar, aria-selected, breadcrumb, label de proiect, markerul proiectului cerut, absența markerului celuilalt și sursa exactă, observate stabil în bugetul existent. Nu se folosesc reload-uri ca substitut pentru taburi.
- T191/T192 folosesc numai `approval.txt`, nume permis de contractul existent `powershellFileCommand`. Comanda nu instalează pachete și nu accesează rețeaua. Starea reală `waiting_approval`, evenimentul `approval.requested`, lista pending și absența fișierului sunt observate înaintea întreruperii. După recuperare se cere stare întreruptă/anulată/eșuată, zero aprobări pending și absența fișierului; cererea nouă are alt runId și nu scrie înainte de noul click Permite. Reconcilierea nativă expiră explicit cererile externe al căror runtime a dispărut (`runtime/recovery.rs`); nu este inventat un endpoint de recuperare.
- T193/T194 așteaptă salvarea reală din ruta workspace `studio-ui-state` și verifică `workspaceId` și `composerDrafts[conversationId].body`. Nu promit recuperarea tastelor pentru care aplicația nu confirmase încă salvarea. Nu se injectează localStorage sau documente durabile.
- T188 este crash **după** confirmarea commit-ului, nu probă de atomicitate în mijlocul scrierii. T199 rămâne skip static necondiționat, cu eroare explicită în corp ca protecție dacă skip-ul este eliminat incomplet. Nu există în contractul instalat o barieră test-owned între scrierea temporară și commit sau un receipt de fază. Nu se corupe manual profilul și nu se pretinde că timingul întâmplător dovedește o scriere întreruptă. Sunt necesare barieră nativă dedicată, identitate PID/runId, control limitat la fișierul de test, receipt și verificare old-or-new exact înainte de implementarea sigură.
- T200 rămâne skip static necondiționat; un simplu flag nu îl activează și nu poate executa un installer arbitrar. Scriptul existent `codevalanche-tauri-update-rehearsal.mjs` sondează implicit profilurile personale și registry, iar `codevalanche-tauri-install-rehearsal.mjs` acceptă țintă goală, nu upgrade peste versiune veche. Niciunul nu este invocat sau importat. Deblocarea cere fixture upgrade-over-old dedicat, receipts verificabile pentru instalarea veche și candidată cu `installIdentity: rehearsal`, hashurile ambelor installer-e/EXE-uri, țintă și profil fizic deținute, identitate uninstall exclusiv rehearsal, fixture de date before/after și rollback. Lipsa contractului nu este înlocuită cu un manifest inventat sau cu o instalare pe aplicația personală.
- T199/T200 sunt cerințe NESCRISE/BLOCATE, **nu acoperire executabilă validată**. Rândurile lor sunt propuneri separate, excluse din playlist-ul executabil și din numărul implementat; skip-ul nu autorizează livrarea.

## ID-uri de test lipsă

- Tabul `project-tab` nu expune workspaceId într-un atribut stabil propriu. Este identificat prin numele unic real al proiectului și apoi confirmat prin URL, `sidebar-project-focus[data-workspace-id]`, breadcrumb și marker. Un viitor atribut de identitate pe tab ar elimina dependența de nume; nu a fost adăugat un ID fictiv.
- Rândul conversației nu are testid unic bazat pe conversationId. Este folosit atributul real `data-codevalanche-sidebar-row` cu `data-selected`, cu fallback la heading-ul exact existent, iar documentul durabil confirmă identitatea. Nu se inventează un endpoint GET individual de conversație.
- Editorul sursei nu are testid separat pentru conținutul încărcat. Helperul existent limitează `.cm-content` la `codevalanche-pane-files-body` și verifică în același timp breadcrumb-ul, markerul și workspace-ul. Draftul este textarea reală din `codevalanche-composer-editor-row`.
- Pentru T199 lipsește capabilitatea nativă/bariera cu receipt, nu doar un testid UI. Pentru T200 lipsește fixture-ul sigur de upgrade, nu doar un buton de update. Aceste lipsuri nu sunt rezolvabile prin selectori inventați.

## Verificare permisă

Control static executat: 17 fișiere TypeScript parsate prin `typescript.createSourceFile`, zero diagnostice de sintaxă, exact un apel `test()` în fiecare din cele 16 fișiere spec (14 implementate și două placeholders NESCRISE/BLOCATE). Importurile nu au fost executate. Nu s-au rulat EXE, Playwright, build-uri, suite mari, typecheck complet, instalări sau rețea. Toate intrările sunt **nerulat încă** până la execuția autorizată pe fixture-ul dedicat.
