# T409 real, probă privată de nivel 2

**Statut: NERULAT pe EXE.** Proba privește recuperarea celor trei workeri după Close. Configurația privată păstrează T409 simulat și codurile de nivel 3 separate. Alege un singur CLI oficial per rulare, Codex sau Claude, iar cei trei workeri moștenesc conexiunea coordonatorului. Pentru calificarea ambelor CLI se fac două rulări seriale independente.

## Condiții de execuție

- Folosește runnerul existent cu `-Set Misiuni -Cod T409 -MisiuniRealeHarness codex -Exe <EXE-QA>`. Pentru Claude, alege `claude-code` în loc de `codex`. Păstrează același profil QA serial și rulează una câte una.

- Un launcher QA autorizat trebuie să țină lease-ul batch-ului serial și să pregătească raportul, stage-ul și executabilul instalat folosind contractele existente. Intrarea privată este `playwright test --config teste/probes/mission-real/playwright.config.ts`. Configurația comună nu colectează această probă. `reset-case.ps1` verifică lease-ul și raportul înainte de a pregăti datele seriale.
- Mediul runnerului declară `PLAYLIST_SET=Misiuni`, `PLAYLIST_CODE=T409`, `PLAYLIST_T409_REAL_READY=1` și `PLAYLIST_T409_REAL_HARNESS=codex` sau `claude-code`, fără `PLAYLIST_LANE`. Profilul fizic trebuie să fie `creator-desktop-test`. `PLAYLIST_EXE`, `PLAYLIST_RUN_ID`, `PLAYLIST_PROFILE_ROOT`, `PLAYLIST_STAGE_DIR` și `PLAYLIST_REPORT_DIR` rămân furnizate și verificate de launcher. Lansarea fără ID de fixture evită selectarea binarului simulat T409.
- Profilul QA trebuie să aibă deja login oficial funcțional și un singur cont calificat pentru CLI-ul ales. Specul verifică pulsul și metadatele modelului și nu citește fișiere de autentificare. Modelul trebuie să accepte delegarea Misiuni și politica automată a workerului (`:workspace` pentru Codex, `auto` pentru Claude). Coordonatorul rămâne în permisiunea de întrebare. Robotul aprobă o singură dată delegarea Claude, după verificarea metodei native și a rădăcinii proiectului QA. O cerere pentru comanda workerului eșuează.
- Proiectul QA este creat prin UI și verificat fizic sub `live/projects`. Cei trei workeri au checkout-uri separate și câte un fișier de rezultat în propriul checkout. Scriptul este inclus în commitul local al proiectului QA. Semnalele generației și eliberării se citesc din proiectul deținut. Windows PowerShell trebuie să poată executa scriptul local. Scriptul folosește numai numele fixe ale fixture-ului și verifică cheia rulării. Așteptarea fiecărui copil expiră după 150 s. Hostul și tool-ul CLI trebuie să permită această durată fără relansări automate. Politicile OS rămân cele ale gazdei.
- Candidatul trebuie să recupereze nativ turele vechi ca `interrupted` și să relanseze aceleași conversații. `cancelled` este FAIL. Această condiție rămâne deschisă pe candidatul R8 raportat. Politica misiunii trebuie să permită transmiterea rezultatelor sintetice la trezirea coordonatorului.

## Dovadă cerută

1. Înainte de Close, trei assignment IDs și conversații distincte, trei ture native `running`, câte o chitanță de generația 1 și zero rezultate. Confirmarea de Close folosește UI și ieșirea curată a procesului deținut.
2. Robotul scrie markerul generației 2 numai după ieșirea aplicației. Un copil vechi nu poate consuma eliberarea generației 2. După redeschidere se cer aceleași trei assignment IDs, exact o tură nativă nouă pe worker și o chitanță de generația 2. Abia atunci se publică eliberarea.
3. Fiecare worker încheie cu tokenul exact, iar fișierul UTF-8 cu LF se compară pe disc și prin Files. `CreateNew` împiedică o a doua publicare a fișierului de către script. Raportul automat are exact un rând de restart și un rând de rezultat per worker, fiecare legat de run ID-ul corect. UI arată rezultatul fără run ID brut, iar trezirile native ale coordonatorului acoperă cele trei rezultate.

Colectarea statică se poate face cu `--list`, fără launcher sau aplicație. Rezultatul colectării nu este un verdict de execuție.
