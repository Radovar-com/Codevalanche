# Identificatori UI — stare după integrare

Root a adăugat 11 intrări canonice în components/ui/test-ids.ts, commit bb6825b63, transmise prin piesele UI existente. Sunt verificate static; EXE-ul qa9 testat a fost construit înaintea acestei instrumentări. Testele noi folosesc fallback-urile reale și rămân nerulate. Nicio etichetă, comandă, alegere de model sau stil nu a fost schimbat.

| Zonă | Adăugat în sursă | Identificatori/controale rămase |
|---|---|---|
| A | playlist-settings-open și playlist-settings-tab-{section}, inclusiv providers/localAi | Wizard: oferte/search/name/key/endpoint/back/save; favorite: search/options/count/remove/reorder/replace/Undo; eroare import local. |
| B | playlist-approval-deny-once, playlist-approval-always | Asociere granulară run/approval; aprobarea interactivă Gemini este lipsă de capabilitate, nu lipsă de selector. |
| C | — | Search global/input/results; workspace/conversation metadata pe carduri, taburi și Missions. |
| D | — | File input, document chip/remove, Fork, side-chat tab identity, queueRowId. Acțiunile cozii active au deja ID-uri; indisponibilitatea în waiting este comportamentală. |
| E | — | Formular/card/edit/scope/model și Memory. Run/Cancel au ID-uri existente, precizate în E.md; nu se cer controale noi. |
| F | playlist-browser-tab-close cu data-native-tab-id; playlist-browser-reload | Activity selector și PID/port pe rândurile locale; Stop existent este mapat în F.md. |
| G | settingsDialog/settingsBack, settingsTab, settingsLanguageTrigger/Option, settingsThemeMode | Niciun selector din lista G nu mai lipsește în sursă; noile atribute nu sunt încă în EXE-ul qa9. |
| H | — | Workspace/conversation identity și conținut editor. Bariera mid-write/update fixture nu se rezolvă prin testid. |
| I | Deny, cu numele canonic comun | Undo/Redo per run, provider search/ofertă Anthropic, metoda conexiunii, erori goal/icon, grupuri icon, About, recovery și Artifacts. |

Denumirile playlist-settings-section-* din propunerea A sunt acoperite de funcția canonică settingsTab(section), fără duplicate. Urmează inventarul inițial al agenților; elementele marcate adăugate în tabelul de mai sus nu mai sunt lipsă în sursă. Mapările exacte fișier/componentă/prop sunt în documentele A.md–I.md.

## Zona A


Selectorii propuși mai jos **nu sunt folosiți ca și cum ar exista**. Probele folosesc roluri/etichete sau id/data attributes reale.

| Control | data-testid propus | Fallback real folosit |
|---|---|---|
| Settings din sidebar | playlist-settings-open | Buton Settings/Setări în sidebar |
| Secțiunea Your AIs din navigarea Settings | playlist-settings-section-providers | #codevalanche-settings-tab-providers |
| Secțiunea Local Models | playlist-settings-section-local-ai | #codevalanche-settings-tab-localAi |
| Oferta Gemini API | ai-connection-offer-api-gemini | Buton Google Gemini din grupul api_key |
| Oferta LM Studio | ai-connection-offer-local-lmstudio | Buton LM Studio Local din grupul local |
| Căutare wizard | ai-connection-offer-search | textbox Search connections/Caută conexiuni |
| Numele conexiunii | ai-connection-name-input | label Connection name/Numele conexiunii |
| Cheia API din formular | ai-connection-api-key-input | label API key/Cheie API, fără valori secrete |
| Endpoint local | ai-connection-local-endpoint-input | label Local server address/Adresa serverului local |
| Înapoi și Save wizard | ai-connection-back / ai-connection-save | Butoane traduse Back/Înapoi și Save/Salvează |
| Căutare modele favorite | codevalanche-model-favorite-search | textbox Search models…/Caută modele… |
| Opțiune favorită cu țintă stabilă | codevalanche-model-favorite-option-{target} | menuitemradio, aria-checked și data-favorite-model-row reale |
| Contor favorite | codevalanche-model-favorites-count | Text 6 of/din 6 în secțiunea favorites |
| Eliminare/reordonare/înlocuire favorit | codevalanche-model-favorite-{remove,reorder,replace}-{slotId} | Card existent + nume accesibile traduse |
| Undo favorit | codevalanche-model-favorite-undo | Buton Undo/Anulează din notificare |
| Mesaj import local invalid | local-ai-import-validation-error | Textul GGUF concret în local-ai-section |

## Zona B


| Element | data-testid lipsă propus | Situație actuală |
|---|---|---|
| Butonul Refuză al cardului de aprobare nativă | `playlist-approval-deny` | T076/T077 folosesc controlul real cu rol button și numele exact `Refuză` sau `Deny`, unic și vizibil. Interfața de test trebuie să fie română sau engleză. Nu s-a inventat un selector existent. |

Nu lipsesc identificatori necesari pentru picker-ul de modele, opțiunile native de permisiune, Permite sau mesajele agentului: sunt folosite cele existente. Asocierea mai precisă a cardului UI cu `runId` și `approvalId` ar putea fi expusă în atribute dedicate; acum testele cer o singură aprobare vizibilă în conversația proaspătă și verifică separat ID-ul în protocol.

Aprobarea interactivă Gemini și Refuză Gemini nu pot fi certificate pe transportul actual. Sunt cerințe neacoperite ale produsului, nu teste trecute; ar necesita un transport cu reluare nativă și date dedicate. În consecință, T078 se numește explicit refuz nativ, fără a pretinde un click pe Refuză Gemini.

## Zona C


- Acțiunea Search din sidebar cu bara nouă nu are `data-testid`; `sidebar-header-search` există numai pentru bara veche. T084 folosește butonul semantic cu numele exact Search/Caută.
- Search overlay: inputul `SearchField` nu are ID stabil, iar linkurile rezultatelor nu au `data-testid` sau atribute separate workspace/conversation. T083/T084 folosesc rolurile `dialog`, `searchbox`, `link`, titlul exact și verifică ID-urile din href-ul real înainte de click.
- Automations: selectorul scope/rădăcină (`SelectTrigger`, eticheta Runs in/Rulează în) și opțiunile sale nu au ID stabil. T090 folosește `combobox` etichetat și opțiunea existentă cu numele Beta, apoi verifică request-ul și răspunsul real.
- Cardurile Projects au `board-project-tile` / `board-project-row`, dar nu au `data-workspace-id`, iar containerul acțiunilor nu are un ID propriu. Testele izolează containerul existent `.cv-board-project-card` prin butonul cu nume exact unic; verifică apoi workspace-ul și markerul.
- Taburile repetă `project-tab` și `project-tab-close`, fără atribute workspace/conversation. Testele folosesc numele exact al tabului și părintele real al butonului pentru Close; identitatea este verificată în sidebar, fișiere și preferințele publice persistente.
- Rândul `board-mission` nu expune ID-urile proiect/conversație. T089 folosește grupul real cu heading-ul proiectului unic și confirmă ID-urile coordonatorului din URL și metadatele publice reale.
- Nu au fost adăugate ID-uri în aplicație și nu au fost fabricate selectoare sau rute. Sunt folosite numai contractele citite în sursele existente.

## Zona D


Probele folosesc identificatori existenți, roluri și atribute reale; nu cer modificări de aplicație. Pentru selectorii care depind de etichete traduse sunt utile următoarele adăugiri viitoare:

- inputul real pentru fișiere: nu are `data-testid`; se folosește `input[type=file]` fără atributul de folder;
- cardul documentului obișnuit și butonul său Remove: nu au identificatori proprii; ID-ul `studio-composer-attachment-remove` există pentru imagini/text lipit;
- acțiunea Fork chat din meniul conversației: nu are `data-testid`; se folosește rolul real `menuitem` și eticheta EN/RO;
- tabul Side chat: nu expune conversation ID sau un `data-testid` per tab; există doar tablistul `codevalanche-pane-chat-tabs` și rolurile `tab`;
- componenta rândului acceptă `sideChatSource` și poate emite `data-side-chat-nested`, dar nu am găsit niciun apelant din app/components/lib care să furnizeze proprietatea. Nu pretindem că atributul poate apărea în fluxul curent; T106 verifică imbricarea reală prin filiația ramură–subramură;
- rândul cozii: are `studio-queued-follow-up-row`, dar nu expune rowId ca atribut; Make next, Edit message și Remove queued follow-up nu au identificatori de acțiune. Se folosesc rândul cu textul unic al probei și etichetele reale EN/RO;
- nu există un fixture real de quota/reset/resume în `teste/date`; un ID de banner nu poate înlocui această precondiție.


## Zona E


- Formularul Automations nu are un container propriu cu ID; Name/Description/Instructions, modelul, programarea, ora și politicile nu au `data-testid`. Probele folosesc etichetele asociate și rolurile reale, în interiorul `board-automations`.
- Opțiunile modelului Automations nu expun un ID stabil cu model și connectionId. T127 citește numele complet al opțiunii selectate în formularul existent și cere unicitatea opțiunii cu același nume, apoi verifică modelId/connectionId/harnessId persistate. Ar fi util `automation-model-option-<connectionId>-<modelId>`.
- Selectorul Runs in/Rulează în și opțiunile proiectelor nu au ID stabil. Este folosit `combobox` etichetat și numele unic real al proiectului; identitatea se verifică prin `workspaceId` și `workspaceRoot` din API.
- Cardul Automations nu expune `automationId` pe container. Helperul îl identifică prin `automation-status-<id>` existent și urcă la primul container real `data-slot="card"`. Edit/Save/Create/Cancel și Switch nu au ID propriu; sunt folosite rolurile și etichetele reale, în cardul exact.
- Istoricul are deja ID-uri pentru grup, rezultat, model și setări, însă rezumatul și Open thread nu au ID propriu. Rezumatul exact este verificat în `automation-run-group-<rootRunId>`; fișierul și DTO-ul confirmă rezultatul independent.
- Memory/More actions în antetul coordonatorului nu au ID propriu; sunt folosite antetul existent `coordinator-chat-header-row`, butonul său unic și menuitem Memory/Memorie.
- Fereastra Memory, acțiunile Save/Close/New memory file și inputul numelui nu au ID-uri stabile. Sunt folosite rolul dialog, etichetele reale și ID-urile HTML existente `projects-instructions` / `projects-memory-file`; probele verifică separat conținutul, revizia și versiunea prin API și fișierul fizic.


## Zona F


- Butonul Close din fiecare `codevalanche-browser-tab` nu are `data-testid`. T148 izolează tabul prin butonul său real `data-native-tab-id`/title al URL-ului și apasă butonul semantic `Close tab: …` / `Închide fila: …`; nu inventează ID-ul nativ al tabului.
- Butonul Reload din `codevalanche-browser-toolbar` nu are `data-testid`. T149 folosește rolul button și eticheta exactă `Refresh browser` / `Reîmprospătează browserul`, apoi așteaptă evenimentul real de navigare a frame-ului.
- Stop Preview din Activity/Background processes nu are un ID stabil, iar deschiderea overlay-ului Activity nu are un ID dedicat în componenta citită. Cazurile F nu pretind că au apăsat acel control: Stop direct folosește contractul POST Preview real, iar T153 cere agentului unealta gestionată reală. Acoperirea clickului Stop din Activity rămâne de adăugat după stabilizarea controlului; nu este raportată ca testată.
- `project-tab` și `project-tab-close` nu publică workspaceId/conversationId. T152 folosește numele exact al proiectului, apoi verifică ID-ul public din sidebar la redeschidere și identitatea sesiunii prin Preview.
- `codevalanche-browser-local-server-row` nu publică PID sau port ca atribute stabile; T156 citește inventarul real prin `/api/codevalanche-desktop/local-servers?workspaceId=…`, nu deduce PID din textul vizibil.
- Nu s-au modificat aplicația, ID-urile, contractele, runnerul, librăriile comune sau testele existente.


## Zona G


- Butonul global Settings din `CodevalancheStudioSidebarAccountMenu.tsx` nu are `data-testid`. Fallback: `button` în sidebar-ul existent, nume accesibil exact din lista celor 17 etichete fixe reale. Nu se folosește un ID fictiv și nu se deschide Settings printr-un eveniment sintetizat.
- Taburile General și Appearance din `CodevalancheDesktopSettingsPanel.tsx` nu au `data-testid`. Se folosesc ID-urile DOM reale `codevalanche-settings-tab-general` și `codevalanche-settings-tab-appearance` și textul tradus exact.
- Selectorul limbii și opțiunile nu au `data-testid` individual. Secțiunea are ID-ul de test real `codevalanche-language-settings`; se folosesc `combobox` cu aria-label tradus și `option` cu numele exact al limbii, publicate de Select/Radix. Spanul afișat se identifică prin atributul real `data-slot="select-value"` pentru geometria textului.
- Tema și modurile nu au `data-testid` propriu. `CodevalancheAppearanceSettingsPanel.tsx` publică ID-ul DOM `codevalanche-appearance-title`, atributul real `data-appearance-row="mode"`, rolurile `radio`, `data-value="light"/"dark"` și `aria-checked`. Se folosesc acestea și numele accesibil tradus Dark; `data-appearance-mode-label` restrânge geometria textului.
- Dialogul Settings și butonul înapoi nu au un testid dedicat. Se folosesc rolul `dialog`, butonul cu aria-label tradus exact Back to studio și închiderea efectivă a dialogului. Suprafeței Settings i se verifică overflow prin clasa reală `codevalanche-desktop-settings-panel`.
- Proiecte și Taskuri au deja testid-uri reale pentru suprafețe, navigarea din sidebar, căutare și New (`board-projects`, `board-conversations`, `sidebar-board-conversations`, `board-search`, `board-new`). Titlurile au rol `heading` și regiunea are aria-label tradus. Nu s-au cerut schimbări de aplicație pentru aceste controale.


## Zona H


- Tabul `project-tab` nu expune workspaceId într-un atribut stabil propriu. Este identificat prin numele unic real al proiectului și apoi confirmat prin URL, `sidebar-project-focus[data-workspace-id]`, breadcrumb și marker. Un viitor atribut de identitate pe tab ar elimina dependența de nume; nu a fost adăugat un ID fictiv.
- Rândul conversației nu are testid unic bazat pe conversationId. Este folosit atributul real `data-codevalanche-sidebar-row` cu `data-selected`, cu fallback la heading-ul exact existent, iar documentul durabil confirmă identitatea. Nu se inventează un endpoint GET individual de conversație.
- Editorul sursei nu are testid separat pentru conținutul încărcat. Helperul existent limitează `.cm-content` la `codevalanche-pane-files-body` și verifică în același timp breadcrumb-ul, markerul și workspace-ul. Draftul este textarea reală din `codevalanche-composer-editor-row`.
- Pentru T199 lipsește capabilitatea nativă/bariera cu receipt, nu doar un testid UI. Pentru T200 lipsește fixture-ul sigur de upgrade, nu doar un buton de update. Aceste lipsuri nu sunt rezolvabile prin selectori inventați.


## Zona I


Nu am modificat aplicația și nu folosesc aceste nume ca și cum ar exista.

| Control/stare | ID propus | Fallback real folosit / necesar |
|---|---|---|
| Acțiuni Undo/Redo ale unui run | agent-turn-{runId}-{undo,redo} | agent-turn-journal + etichete EN/RO; T203 cere un singur jurnal. |
| Buton Deny al aprobării | playlist-approval-deny-once | Rol button cu numele real Deny/Refuză, în playlist-approval-card. |
| Search providers | ai-connection-provider-search | Placeholder tradus Search AI providers/Caută furnizori AI. |
| Oferta Claude API | ai-connection-offer-api-anthropic | Grupul real ai-connection-offer-group-api_key + nume accesibil. |
| Metoda conexiunii | ai-connection-method | Text API key din ai-connection-primary-status, plus metoda autoritativă din inventar. |
| Eroare/fază obiectiv nesalvat | new-hub-goal-save-error | Banner role=alert și new-hub-goal existent. |
| Eroare salvare pictogramă | project-icon-save-error | Banner role=alert în project-icon-dialog. |
| Grup și opțiuni culoare/emoji | project-icon-{colors,emojis}, project-icon-color-{value} | Rol radiogroup cu etichetă tradusă; radio + aria-label/checked/tabindex. |
| Meniul proiectului Home | board-project-options-{workspaceId} | Cardul real cv-board-project-card și cv-board-project-menu; meniul are project-menu-settings. |
| Versiune About | about-current-version | Textul v{currentVersion} din secțiunea existentă. |
| Run recovery card/Continue | agent-run-{runId}-recovery, agent-run-{runId}-continue | Necesare pentru selectarea fără ambiguitate a turei întrerupte. |
| Artifacts fază/copy pentru cale | artifacts-read-state, artifact-copy-{path} | Necesare fixture-urilor F10/F11; nu sunt presupuse în probele implementate. |


