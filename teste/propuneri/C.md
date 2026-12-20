# Zona C — navigare în aplicația instalată

20 de probe noi: T081–T100, toate P2. Un singur `test()` per fișier, fixture `../fixtures/installed`; helper exclusiv zonei C în `teste/specs/areas/c.ts`.

## Rânduri exacte pentru PLAYLIST.md

Cele patru coloane de mai jos pot fi integrate în playlist de agentul principal. PLAYLIST.md nu a fost modificat.

| Cod | Prioritate | Ce face omul | Ce trebuie să vadă |
|---|---|---|---|
| T081 | P2 | Deschide Home și proiectul Playlist Alfa. | Alfa și Beta apar o singură dată; Alfa selectat afișează playlist-alfa.txt cu exact PLAYLIST_ALFA, fără markerul Beta. |
| T082 | P2 | Creează din Missions/New un proiect cu nume unic, adaugă t082.txt și repornește aplicația. | Există un singur proiect și o singură conversație cu ID-urile capturate; același proiect și t082.txt cu exact PLAYLIST_T082 se restaurează. |
| T083 | P2 | Caută întâi conversația Beta, apoi Alfa, din Search al proiectului Alfa. | Beta nu este inclusă; rezultatul Alfa este unic, are ID-urile corecte și deschide fișierul exact al proiectului Alfa. |
| T084 | P2 | Caută global un text absent, apoi titlul conversației Beta. | Rezultatul absent rămâne gol; Beta apare o singură dată, fără Alfa, și deschide conversația și markerul Beta corecte. |
| T085 | P2 | Filtrează Projects cu Beta și deschide rezultatul. | Rămâne numai cardul Beta; workspace-ul și playlist-beta.txt conțin identitatea și textul Beta, fără markerul Alfa. |
| T086 | P2 | Schimbă Projects în listă, sortează după nume și deschide Beta. | Rândurile sunt Alfa, apoi Beta, fără carduri grid; Beta deschide workspace-ul și fișierul său exact. |
| T087 | P2 | Apasă New din Tasks de două ori fără a folosi conversația și repornește aplicația. | Același task nefolosit este redeschis fără dubluri; binding-ul, ID-ul conversației și selecția din Tasks sunt păstrate după restart. |
| T088 | P2 | Deschide Alfa, revine la Home și apasă New. | Draftul gol aparține Alfa, are identitatea draft-new și nu creează o conversație salvată; Files continuă să afișeze markerul Alfa. |
| T089 | P2 | Creează un proiect din Missions/New, caută numele său în Missions și deschide coordonatorul. | Există un singur grup și coordonator; ID-urile proiectului și conversației coincid cu cele create și cu metadatele reale de coordonator. |
| T090 | P2 | Din Alfa deschide Automations și schimbă Runs in la Beta. | Aplicația citește ledgerul Beta prin ruta reală; ambele liste rămân goale, selecția proiectului rămâne Alfa și revenirea arată markerul Alfa exact. |
| T091 | P2 | Adaugă Alfa la Favorites din Projects, repornește și deschide favoritul. | Steaua și unicul favorit Alfa sunt persistate; favoritul restaurat deschide workspace-ul și markerul Alfa corecte. |
| T092 | P2 | Adaugă Alfa la Favorites, elimină-l din sidebar și repornește. | Favorites nu păstrează dubluri sau stele vechi; proiectul Alfa există în continuare o singură dată și deschide fișierul exact. |
| T093 | P2 | Adaugă Beta la Favorites din cardul Projects și repornește. | Steaua cardului și rândul Favorites sunt sincronizate; Beta rămâne favorită și deschide numai fișierul său exact. |
| T094 | P2 | Marchează Alfa și Beta favorite, mută al doilea favorit în sus cu Alt+ArrowUp și repornește. | Ordinea inversată apare imediat, este salvată în projectOrder și rămâne identică după restart; favoritul mutat deschide workspace-ul său corect. |
| T095 | P2 | Deschide Alfa, Beta și din nou Alfa de mai multe ori prin Home. | Fiecare proiect are un singur tab; ordinea salvată rămâne Alfa, Beta, iar Alfa selectat afișează markerul său exact. |
| T096 | P2 | Închide tabul Alfa în timp ce Beta este selectat. | Beta și fișierul său rămân active; închiderea tabului Alfa păstrează conversația și conținutul fișierului Alfa. |
| T097 | P2 | Închide Alfa, caută-l în Recently closed și redeschide-l. | Alfa revine cu conversația și fișierul corecte, într-un singur tab; intrarea sa dispare din istoricul taburilor închise. |
| T098 | P2 | Deschide lista taburilor, caută Beta și apasă Enter. | Lista conține numai Beta; Enter închide lista și selectează workspace-ul și fișierul Beta corecte. |
| T099 | P2 | Deschide taburile Alfa și Beta, lasă Beta selectat și repornește aplicația. | Fără click de reparare sunt restaurate selecția Beta, conversația ei și ordinea taburilor Alfa, Beta; markerul Beta are conținutul exact. |
| T100 | P2 | Apasă Plus, filtrează conversațiile, caută titlul Beta și apasă Enter. | Unicul rezultat are tip task și numele proiectului Beta; Enter deschide ID-urile exacte ale conversației Beta și fișierul său corect. |

## Starea probelor

| Cod | Stare |
|---|---|
| T081 | nerulat încă |
| T082 | nerulat încă |
| T083 | nerulat încă |
| T084 | nerulat încă |
| T085 | nerulat încă |
| T086 | nerulat încă |
| T087 | nerulat încă |
| T088 | nerulat încă |
| T089 | nerulat încă |
| T090 | nerulat încă |
| T091 | nerulat încă |
| T092 | nerulat încă |
| T093 | nerulat încă |
| T094 | nerulat încă |
| T095 | nerulat încă |
| T096 | nerulat încă |
| T097 | nerulat încă |
| T098 | nerulat încă |
| T099 | nerulat încă |
| T100 | nerulat încă |

## Precondiții și verificări

- Numai executabilul instalat și profilul separat `creator-desktop-test`, administrate de fixture-ul existent; fiecare probă începe după resetarea profilului, seed-ul baseline și restartul fixture-ului.
- Se aplică toate precondițiile fixture-ului actual: Guest, bara nouă activă, CLI Codex și Claude disponibile și autentificate prin conexiunile oficiale existente. Testele C nu trimit mesaje agenților și nu pornesc servere.
- Baseline-ul conține exact cele două proiecte obișnuite Playlist Alfa și Playlist Beta, cu conversațiile și fișierele playlist-alfa.txt / playlist-beta.txt, având exact `PLAYLIST_ALFA\n` / `PLAYLIST_BETA\n`. Proiectele de stocare pentru Tasks nu sunt proiecte obișnuite.
- T082 și T089 creează proiecte noi prin formularul real Missions/New, cu nume unic. T082 scrie doar propriul t082.txt prin autoritatea publică Files, apoi verifică fișierul în UI și prin aceeași autoritate. Scopul este navigarea/restaurarea; nu înlocuiește probele cu agenți reali.
- T087 verifică intenționat regula existentă de reutilizare a taskului implicit încă nefolosit; nu pretinde că fiecare apăsare New creează altă conversație. Verifică identitate și binding reale, lipsa dublurilor și selecția după restart.
- T090 presupune ledgeruri Automations goale în profilul curat. Confirmă request-ul GET real pentru rădăcina Beta, răspunsul și izolarea selecției Alfa; nu creează programe și nu execută automatizări.
- T083/T084 folosesc inputul semantic `searchbox` și linkuri reale ale rezultatelor; T084 și T090 acceptă etichetele reale EN/RO. Alte limbi necesită ID-urile lipsă de mai jos sau completarea etichetelor.
- T091–T094 pornesc fără favorite ale proiectelor baseline. T094 cere două rânduri Favorites pentru cele două proiecte înainte de reordonare.
- Panourile Home sunt stare de fereastră/sessionStorage. Testele nu cer restaurarea panoului Projects/Missions/Automations după restart. Restaurarea selecției proiectului și a conversației este verificată înainte de navigare în T082/T087/T099.
- Verificare executată: parse TypeScript static pentru cele 20 de spec-uri și helper (21 de fișiere), zero diagnostice de sintaxă; fiecare spec are exact un apel `test()`. Nu au fost încărcate importurile fixture-ului. Nu s-au pornit EXE, Playwright, build-uri, suite sau typecheck complet.

## Posibil defect păstrat în T094

Controlul real `sidebar-project-open` declară `Alt+ArrowUp Alt+ArrowDown`, iar handlerul `manualOrder.projectKeyDown` salvează `projectOrder`. Totuși, în `CodevalancheStudioSidebarListsView.tsx`, `favoriteProjects` este derivat din `projectWorkspaces`, în timp ce ordinea manuală este aplicată asupra `orderedWorkspaces` în sidebar. Aceasta sugerează că Favorites poate ignora ordinea salvată. Este o constatare statică, nu un defect confirmat pe executabil. T094 păstrează așteptarea corectă: ordinea cerută de om apare imediat și persistă după restart; proba rămâne **nerulat încă / posibil defect**, fără skip sau adaptarea așteptării la comportamentul greșit.

## ID-uri de test lipsă și fallback-uri reale

- Acțiunea Search din sidebar cu bara nouă nu are `data-testid`; `sidebar-header-search` există numai pentru bara veche. T084 folosește butonul semantic cu numele exact Search/Caută.
- Search overlay: inputul `SearchField` nu are ID stabil, iar linkurile rezultatelor nu au `data-testid` sau atribute separate workspace/conversation. T083/T084 folosesc rolurile `dialog`, `searchbox`, `link`, titlul exact și verifică ID-urile din href-ul real înainte de click.
- Automations: selectorul scope/rădăcină (`SelectTrigger`, eticheta Runs in/Rulează în) și opțiunile sale nu au ID stabil. T090 folosește `combobox` etichetat și opțiunea existentă cu numele Beta, apoi verifică request-ul și răspunsul real.
- Cardurile Projects au `board-project-tile` / `board-project-row`, dar nu au `data-workspace-id`, iar containerul acțiunilor nu are un ID propriu. Testele izolează containerul existent `.cv-board-project-card` prin butonul cu nume exact unic; verifică apoi workspace-ul și markerul.
- Taburile repetă `project-tab` și `project-tab-close`, fără atribute workspace/conversation. Testele folosesc numele exact al tabului și părintele real al butonului pentru Close; identitatea este verificată în sidebar, fișiere și preferințele publice persistente.
- Rândul `board-mission` nu expune ID-urile proiect/conversație. T089 folosește grupul real cu heading-ul proiectului unic și confirmă ID-urile coordonatorului din URL și metadatele publice reale.
- Nu au fost adăugate ID-uri în aplicație și nu au fost fabricate selectoare sau rute. Sunt folosite numai contractele citite în sursele existente.

## Mapare read-only pentru completarea atributelor UI — follow-up C

Maparea de mai jos descrie sursele citite, fără modificări în aplicație, bibliotecă, teste sau executabil. Numele de atribute sugerate sunt propuneri pentru integrarea făcută de root, nu selectoare pretins existente. Scope-ul Automations nu este mapat aici; îl acoperă zona E. Liniile sunt repere la momentul acestei citiri și pot fi deplasate de alte schimbări.

### Search global

- **Apelant exact:** `app/studio/_components/CodevalancheStudioConversationSidebar.tsx:1261`, componenta `CodevalancheStudioConversationSidebar`, ramura `newBarEnabled || !showCodevalancheIdentity`, apelul `<SidebarActionButton icon={SearchIcon} label={studioT("studio.sidebar.search")} onClick={() => setSimpleOverlayOpen("search", true)} />`. Acesta este Search cu bara nouă. Butonul `sidebar-header-search` de la linia 1226 aparține ramurii vechi și nu poate identifica această acțiune nouă.
- **Element receptor exact:** `app/studio/_components/CodevalancheStudioConversationSidebarButtons.tsx:18`, componenta `SidebarActionButton`, `<Button>` existent de la linia 26. Primește acum numai `icon`, `label`, `disabled?`, `onClick`; nu există încă prop `testId`, `buttonProps` sau spread de props native la nivelul wrapperului. Root trebuie să adauge explicit transportul opțional al atributului în acest wrapper, de exemplu `testId?: string` trecut apoi ca `data-testid={input.testId}` către **același** `Button` din UI-library; apelantul Search poate furniza `testId="sidebar-search"`. Nu este necesară înlocuirea cu un buton HTML nou sau modificarea etichetei/handlerului.
- **Transport UI-library deja existent:** `components/ui/button.tsx:68`, `Button`, păstrează `...props` și le transmite elementului `Comp` la linia 84. Limita este wrapperul `SidebarActionButton`, nu primitiva `Button`.

### Search input, dialog și rezultate

| Ce se identifică | Fișier/componentă/element existent | Prop/date existente | Punct precis pentru atributul propus |
|---|---|---|---|
| Dialogul Search | `app/studio/_components/CodevalancheStudioSidebarOverlays.tsx:116`, `CodevalancheStudioSidebarOverlays`, primul `<DialogContent showCloseButton={false} lightDismiss ...>` din `<Dialog modal={false} open={searchOpen} ...>` | `searchOpen`, `searchInProject`, `searchInTasks` sunt deja disponibile în componentă. | Pe acest `DialogContent` din UI-library: `data-testid="sidebar-search-dialog"`. Opțional, scope semantic derivat din cele două flaguri existente; nu se schimbă `modal={false}`, light-dismiss sau `onOpenChange`. |
| Inputul Search | Același fișier, linia 140, `<SearchField value={searchQuery} onValueChange={setSearchQuery} ... autoFocus />` | `value`, `onValueChange`, `aria-label`, `placeholder`, `maxLength`, `autoFocus` sunt deja props reale. | Direct pe acest `SearchField`: `data-testid="sidebar-search-input"`. `components/ui/search-field.tsx:9` definește props pornind din `ComponentProps<"input">`; funcția `SearchField` de la linia 26 transmite `...props` către `<Input>` la liniile 30–31. Atributul ajunge pe inputul real `type="search"`, nu pe wrapperul decorativ. Nu trebuie extins tipul wrapperului SearchField pentru acest transport. |
| Lista de rezultate | Același fișier, linia 193, `<div data-testid="sidebar-search-results" aria-busy={...} data-windowed={...}>` | Există deja ID stabil, `aria-busy` și `data-windowed`. | Se păstrează ID-ul existent. Lipsa este identitatea fiecărui rezultat, nu identitatea listei. |
| Un rezultat Search | Același fișier, linia 225, `<Link>` din `searchResultsWindow.rows.map(({ item: result, index, key }) => ...)`, având `href={buildStudioConversationHref(result.workspace.id, result.conversation.id)}` și `onClick={() => closeStudioOverlay("search")}` | `result.workspace.id` și `result.conversation.id` există deja în același scope. | Pe **același Link de navigare**, propunere `data-testid="sidebar-search-result"`, `data-workspace-id={result.workspace.id}`, `data-conversation-id={result.conversation.id}`. Next Link acceptă atributele elementului anchor; nu trebuie creat un alt control, reparsat href-ul pentru generarea atributelor sau înlocuită navigarea. |

### Carduri Projects — aceeași identitate în grid și listă

- **Locul care deține deja ID-ul:** `app/studio/_components/CodevalancheStudioHomeBoards.tsx:145` și `:154`, componenta `CodevalancheStudioProjectsBoard`. Atât apelul `variant="tile"`, cât și apelul `variant="row"` pentru `CodevalancheStudioBoardProjectCard` se află în `shown.map((item) => ...)`; `item.id` este ID-ul real folosit deja de `input.onOpen(item.id)` și de `key={item.id}`.
- **Limita transportului actual:** `app/studio/_components/CodevalancheStudioBoardProjectCard.tsx:7`, `CodevalancheStudioBoardProjectCard`, are props `variant`, `title`, `tone?`, `onOpen`, `onContextMenu`, `actions`, `children`. Nu are prop `workspaceId`. React nu transmite `key={item.id}` drept prop; ID-ul nu poate fi extras din `key` în componentă. Root trebuie să adauge un prop explicit, de exemplu `workspaceId: string`, alimentat cu `item.id` în **ambele** apeluri de mai sus.
- **Elemente receptoare existente:** în `CodevalancheStudioBoardProjectCard`, containerul `<div className={...cv-board-project-card...}>`, apoi `<CardButton data-testid={`board-project-${variant}`} data-tone={tone} aria-label={title} ...>` și div-ul `.cv-board-project-actions` sunt deja frați în structura corectă. Propunere: pe container `data-testid="board-project-card"` și `data-workspace-id={workspaceId}`; pe **același CardButton din UI-library** `data-workspace-id={workspaceId}`, păstrând `board-project-tile`/`board-project-row`; opțional pe div-ul existent de acțiuni `data-testid="board-project-actions"` și aceeași identitate pentru scoped star/menu. Nu se reintroduc butoane imbricate și nu se schimbă `onOpen`/`onContextMenu`.
- **Transport UI-library deja existent:** `components/ui/card.tsx:58`, `CardButton` acceptă `React.ComponentProps<"button">` și transmite `...props` butonului real la linia 66. Nu este nevoie de schimbarea primitivei CardButton; numai wrapperul de proiect trebuie să primească identitatea care astăzi se pierde.

### Taburi proiect/task — identitate pe tab și pe Close

- **Fișier și componentă exactă:** `app/studio/_components/CodevalancheStudioProjectTabBar.tsx:408`, componenta internă `ProjectTabBar`, `state.tabs.map((tab) => ...)`.
- **Date deja existente în acel map:** `tab.workspaceId`, `tab.conversationId`, `tab.kind` și `tabId = codevalancheStudioTabId(tab)`; `isActive`, `name`, `label` sunt deja calculate. Identitatea trebuie preluată de aici, nu din numele tradus sau din statusul afișat.
- **Elemente receptoare exacte:** wrapperul existent `<div key={tabId} ... role="presentation" className="cv-tab" data-active={...}>` de la linia 416; `<Button role="tab" data-testid="project-tab" ... onClick={() => { hideCard(); select(tabId) }}>` de la linia 418; butonul frate `<Button data-testid="project-tab-close" ... onClick={() => { hideCard(); closeTab(tabId) }}>` de la linia 425.
- **Atribute propuse, fără props noi necesare:** root poate adăuga pe ambele **Button din UI-library** `data-workspace-id={tab.workspaceId}`, `data-conversation-id={tab.conversationId ?? undefined}`, iar dacă este util `data-tab-id={tabId}` și `data-tab-kind={tab.kind ?? "project"}`. Aceeași pereche de identitate pe wrapper este utilă pentru scoping, păstrând rolul său presentation. ID-urile repetate `project-tab` și `project-tab-close` rămân stabile; asocierea se face prin metadata reale, nu prin sufixe inventate sau titlul din UI. Taburile Home și Open Page au controale proprii și nu trebuie etichetate cu ID-urile proiectului selectat pe dedesubt.
- **Transport existent:** este folosit direct `Button` din `components/ui/button.tsx`; nu există un wrapper intermediar care să piardă atributele. `tab.conversationId` poate fi null conform `codevalancheStudioProjectTabsModel.ts`, deci atributul de conversație trebuie omis în acel caz, nu completat cu un ID fictiv.

### Rând Missions — identitatea vine deja în prop-ul item

- **Date și apelant:** `app/studio/_components/CodevalancheStudioHomeBoards.tsx:258`, componenta `CodevalancheStudioMissionsBoard`, transmite deja `<CodevalancheStudioMissionBoardRow key={item.key} item={item} ... />`. `app/studio/_components/codevalancheStudioHomeBoardItems.ts:7` definește `CodevalancheStudioMissionBoardEntry` cu `workspaceId: string`, `conversationId: string`, `conversation`, `onOpen`; nu este necesar un ID nou în model.
- **Element receptor exact:** `app/studio/_components/CodevalancheStudioMissionBoardRow.tsx:16`, componenta `CodevalancheStudioMissionBoardRow({ item, projectOptions })`; la linia 27 este `<CardButton ... data-testid="board-mission" aria-label={item.title} title={item.title} onClick={item.onOpen}>` din UI-library. Adăugarea propusă este direct aici: `data-workspace-id={item.workspaceId}` și `data-conversation-id={item.conversationId}`. `item.key` nu trebuie reparsat pentru a obține aceste două valori.
- **Scoping opțional pentru acțiuni:** containerul existent `return <div className="group min-w-0 space-y-2" ...>` de la linia 25 poate primi `data-testid="board-mission-card"` și aceleași atribute. Permite asocierea stelei/menu-ului cu misiunea, păstrând butonul de navigare și acțiunile ca elemente distincte. `CardButton` transmite deja atributele native; nu trebuie modificată primitiva sau rescris handlerul `item.onOpen`.

Acest follow-up a modificat exclusiv documentul C.md. Toate probele T081–T100 rămân `nerulat încă`; maparea nu validează comportamentul executabilului și nu reprezintă rulare de test.
