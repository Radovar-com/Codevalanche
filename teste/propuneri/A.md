# Zona A — Settings și Your AIs

Toate cele 20 de probe sunt **nerulat încă**. Sunt redactate pentru fixture-ul installed-EXE existent; nu am pornit aplicația, Playwright, build-ul sau o suită. Verificarea efectuată aici este exclusiv parsarea sintaxei TypeScript, fără importarea fixture-ului. Rularea și validarea comportamentului EXE rămân de făcut.

Fiecare fișier T041–T060 conține un singur test și helpers locali; nu importă alte spec-uri și nu adaugă biblioteci comune. Pașii folosesc Settings/Your AIs, selectorii existenți și API-urile reale documentate în sursă. Nu folosesc selectorul de modele al composerului, mock-uri de rețea, sleep sau autentificări. Meniul de favorite este cel din Settings.

| ID | Prioritate | Acțiune | Rezultat așteptat | Stare |
|---|---|---|---|---|
| T041 | P2 | Deschide succesiv conturile Codex și Claude din Your AIs și repornește | Paginile arată numele contului și id-ul conexiunii corecte; cele două identități persistă. | nerulat încă |
| T042 | P2 | Caută Gemini în Add AI | Grupul API conține exact oferta Google Gemini; inventarul conexiunilor nu se schimbă. | nerulat încă |
| T043 | P2 | Completează numele Gemini fără cheie și revino cu Înapoi | Wizardul revine la alegere; nicio conexiune nouă înainte sau după restart. | nerulat încă |
| T044 | P2 | Încearcă salvarea Gemini cu cheia goală | Validarea required blochează formularul; nicio conexiune incompletă sau duplicată după restart. | nerulat încă |
| T045 | P2 | Redeschide conexiunea API Gemini dedicată după restart | Credentialul rămâne salvat și receipt-ul verificării aparține aceleiași conexiuni și revizii. | nerulat încă |
| T046 | P2 | Adaugă un model favorit din catalog și repornește | Cardul arată modelul ales; lista exactă de favorite persistă. | nerulat încă |
| T047 | P2 | Înlocuiește modelul unui slot favorit și repornește | Ținta se schimbă, id-ul și numărul sloturilor rămân; alegerea nouă persistă. | nerulat încă |
| T048 | P2 | Elimină un favorit și apasă Undo | Eliminarea este durabilă; Undo restaurează exact id-ul, modelul și poziția după restart. | nerulat încă |
| T049 | P2 | Mută un favorit cu Alt+Sus | Ordinea exactă din UI și Settings se schimbă identic și persistă după restart. | nerulat încă |
| T050 | P2 | Umple cele șase locuri de favorite | Contorul arată 6 din 6, Add dispare, țintele sunt unice și persistă. | nerulat încă |
| T051 | P3 | Caută un model inexistent în meniul favorite și șterge căutarea | Mesajul No models found apare, opțiunile revin și nicio preferință nu se schimbă. | nerulat încă |
| T052 | P2 | Configurează adresa loopback a LM Studio și repornește | O singură conexiune locală cu numele probei; enabled și baseUrlOverride persistă. | nerulat încă |
| T053 | P2 | Introdu o adresă externă pentru LM Studio | Eroare concretă de operație; conexiunile și providerii salvați rămân identici. | nerulat încă |
| T054 | P2 | Redeschide biblioteca locală cu Gemma deja instalat | Numele concret al aceluiași model Gemma apare înainte și după restart; installedModelIds îl păstrează. | nerulat încă |
| T055 | P2 | Deschide pagina Gemini CLI și repornește | Identitatea și reviziile persistă; metadatele auth/install sunt unknown și eticheta UI este Not signed in/Neautentificat, fără confirmare live a autentificării. | nerulat încă |
| T056 | P2 | Încearcă importul unui fișier cu extensia txt | Mesajul cere exclusiv GGUF; calea rămâne în formular; registrul și id-urile instalate nu se schimbă. | nerulat încă |
| T057 | P2 | Încearcă import local fără cale | Mesajul cere calea completă GGUF, câmpul rămâne editabil și registrul nu se schimbă. | nerulat încă |
| T058 | P3 | Închide cu Escape meniul de înlocuire a unui favorit | Selecția curentă este bifată, focusul revine, cardul și preferințele rămân identice după restart. | nerulat încă |
| T059 | P2 | Introdu text demonstrativ nerecunoscut în Paste key | Mesaj de format necunoscut, fără Save și fără conexiune nouă după restart. | nerulat încă |
| T060 | P3 | Schimbă secțiunea Settings cu un draft Gemini nesalvat | Numele nesalvat supraviețuiește navigării între secțiuni, cheia rămâne goală și inventarul nu se schimbă după restart. | nerulat încă |

## Precondiții și date necesare

Fixture-ul existent resetează profilul dedicat creator-desktop-test, configurează baseline-ul și deține procesul instalat. Aceste probe nu citesc credentiale din mediul utilizatorului și nu exportă secrete. Interfața este verificată prin etichetele reale engleză/română. Dacă se rulează în altă limbă, etichetele accesibile trebuie adaptate sau profilul fixat explicit la EN/RO.

- **T041:** Baseline cu cele două conturi oficiale autentificate.
- **T042:** Ofertele API native disponibile în profilul de test.
- **T043:** Oferta API Gemini; fără credential.
- **T044:** Oferta API Gemini; fără credential.
- **T045:** AȘTEAPTĂ DATE: conexiune deja pregătită în profilul test, numită exact Playlist dedicated Gemini, cu cheie dedicată și verificare reușită. Lipsa produce skip explicit.
- **T046:** Cel puțin un loc liber și o opțiune reală selectabilă în catalog.
- **T047:** Cel puțin un loc liber și două ținte selectabile distincte.
- **T048:** Loc liber și o opțiune selectabilă; notificarea Undo disponibilă.
- **T049:** Cel puțin două locuri libere și două opțiuni selectabile.
- **T050:** Mai puțin de șase favorite inițiale; suficiente ținte reale pentru completare.
- **T051:** Loc liber și catalog cu opțiuni reale.
- **T052:** Slot LM Studio neconfigurat în profilul test; altfel skip explicit. Nu pretinde inferență sau server funcțional.
- **T053:** Slot LM Studio neconfigurat; altfel skip explicit. example.invalid este deliberat invalid și nu se contactează.
- **T054:** AȘTEAPTĂ DATE: Gemma catalogat și instalat în creator-desktop-test; lipsa produce skip explicit. Proba nu descarcă și nu pornește modelul.
- **T055:** AȘTEAPTĂ DATE: conexiune Gemini CLI dedicată în profilul test, numită exact Playlist dedicated Gemini CLI; numai lipsa acesteia produce skip explicit. Proba asertează metadatele native auth.state = unknown și install.state = unknown, inclusiv după restart. Numele real al contului/emailul nu este folosit în aserțiuni. Nu pornește autentificarea și nu pretinde verificarea unui login Gemini.
- **T056:** Local Models accesibil și snapshot local cu importedInstallations și installedModelIds.
- **T057:** Local Models accesibil și snapshot local valid; fără fișier de test.
- **T058:** Loc liber și catalog real; folosește doar meniul de favorite din Settings.
- **T059:** Doar textul public deliberat fals PLAYLIST_T059_NOT_A_SECRET_OR_API_KEY; nu este cheie.
- **T060:** Oferta Gemini și Settings General; fără credential.

**Introducerea de chei/parole/tokenuri este blocată de precondiția tehnică:** fixture-ul comun înregistrează trace/video. Nu există în zona deținută un canal de input secret dedicat care să garanteze excluderea valorii din capturi. Nu se trece nicio cheie în fill/type/evaluate, argumente, aserțiuni sau rapoarte. T045 verifică numai metadatele unei conexiuni dedicate deja pregătite; absența acesteia este skip, niciodată PASS. Salvare/înlocuire/ștergere de cheie și autentificare nouă Gemini rămân acoperire în așteptare până când există canalul sigur și datele dedicate. Nu se cer acum date utilizatorului.

T052 verifică persistența configurației endpointului, nu conectivitatea sau inferența LM Studio. Inferența reală LM Studio/Gemma și descărcarea/installarea Gemma necesită modele și servicii dedicate; nu sunt pretinse de probele redactate. T054 confirmă artefactul Gemma raportat ca instalat, fără selectarea ori pornirea modelului.

## Contracte de sursă folosite

- teste/fixtures/installed.ts și teste/lib/user-journeys.ts: proces, reset, restart, inventar și API same-origin.
- components/ui/test-ids.ts; AiConnectionsSection/List/Wizard/Fields/Details.tsx: navigare, data-connection-id, data-step și formulare.
- AiProviderModelFavoritesSection.tsx, CodevalancheFavoriteModelMenu.tsx și lib/desktop/settings/modelFavoritesSettings.ts: carduri, taste, Undo, limita 6 și modelFavorites.items.
- aiConnectionsOffers.ts, aiConnectionsLocalAction.ts și lib/desktop/codevalancheDesktopProviderEndpointPolicy.ts: LM Studio Local, endpoint loopback și salvare.
- lib/ui/settings/codevalancheDesktopLocalAiSectionContracts.ts și lib/desktop/local-models/codevalancheDesktopLocalAiRuntime.ts: status.catalog, status.installedModelIds, importedInstallations.
- lib/localization/bundles/enSettings.ts și roSettings.ts: mesaje și etichete concrete.
- Pentru T055: desktop/native/rust/codevalanche-ai-connections/src/feed/projection.rs, metadata_state/slot_entry, publică auth/install unknown; configured/authentication.rs, resolve_target, suportă observarea nativă doar pentru Codex/Claude. app/studio/settings/_components/aiConnectionsPresentation.tsx, aiConnectionStatus, mapează native_account cu auth/install unknown la settings.aiConnections.simpleState.notSignedIn (Not signed in/Neautentificat). Eticheta nu este o constatare live că login-ul Gemini ar fi absent.

## data-testid lipsă — propuneri, neadăugate în codul aplicației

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

## Mapare exactă pentru adăugarea ulterioară a atributelor

Inspecție read-only a sursei. Tabelul nu adaugă selectorii și nu cere modificarea bibliotecilor UI pentru controalele care forwardează deja atributele native. General și Appearance sunt în afara acestei mapări. Căile sunt relative la rădăcina repository-ului.

| data-testid propus | Fișier exact | Funcție/componentă | Element sau prop unde se adaugă | Componentă din biblioteca UI? |
|---|---|---|---|---|
| playlist-settings-open | app/studio/_components/CodevalancheStudioSidebarAccountMenu.tsx | CodevalancheStudioSidebarAccountMenu | Butonul gear de la finalul sidebarului: Button cu aria-label studioT("studio.core.settings") și onClick onOpenSettingsSection("general"); atribut pe acel Button, nu pe DropdownMenuItem din meniul contului. | Da: components/ui/button.tsx, Button forwardează props. |
| playlist-settings-section-providers | app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx | CodevalancheDesktopSettingsPanel | Button din group.items.map, cel cu id codevalanche-settings-tab-providers; atribut condiționat de item.id === "providers". | Da: Button. |
| playlist-settings-section-local-ai | app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx | CodevalancheDesktopSettingsPanel | Același Button din group.items.map, pentru item.id === "localAi", cu id codevalanche-settings-tab-localAi. | Da: Button. |
| ai-connection-offer-api-gemini | app/studio/settings/_components/AiConnectionWizard.tsx | AiConnectionWizard | Button din items.map în grupul api_key, identificat prin item.id === "api:gemini"; atribut pe Button care apelează choose(item), nu pe ProviderOptionLabel. | Da: Button. |
| ai-connection-offer-local-lmstudio | app/studio/settings/_components/AiConnectionWizard.tsx | AiConnectionWizard | Button din items.map în grupul local, pentru item.id === "local:lmstudio"; atribut pe Button al ofertei. | Da: Button. |
| ai-connection-offer-search | app/studio/settings/_components/AiConnectionWizard.tsx | AiConnectionWizard | Prop data-testid pe SearchField cu aria-label t("settings.aiConnections.search"), value search și onValueChange setSearch; ajunge la input. | Da: components/ui/search-field.tsx → Input; SearchField forwardează ...props la Input. |
| ai-connection-name-input | app/studio/settings/_components/AiConnectionFields.tsx | AiConnectionConnectFields | Input ref nameRef cu id id + "-name", în ramura offer.nameField !== false; atribut direct pe Input. | Da: components/ui/input.tsx. |
| ai-connection-api-key-input | app/studio/settings/_components/AiConnectionFields.tsx | AiConnectionConnectFields | Input ref secretRef, type password, id id + "-key", în ramura offer.method === "api_key"; atribut static, fără valoarea cheii. | Da: Input. |
| ai-connection-local-endpoint-input | app/studio/settings/_components/AiConnectionFields.tsx | AiConnectionConnectFields | Input ref endpointRef din ramura offer.method === "local" și offer.requiresEndpoint; id id + "-endpoint", defaultValue offer.endpoint. Nu este câmpul cloud anterior cu același sufix. | Da: Input. |
| ai-connection-back | app/studio/settings/_components/AiConnectionWizard.tsx | AiConnectionWizard | Button variant ghost din primul div al wizardului, afișat când step !== "choose" și !busy; conține t("settings.aiConnections.back"). | Da: Button. |
| ai-connection-save | app/studio/settings/_components/AiConnectionFields.tsx | AiConnectionConnectFields | Button type submit de la sfârșitul formularului; text offer.submitLabel sau Save/Sign in. Pentru acest id se pot limita ramurile api_key/local. Butonul Save din paste-key este alt callsite în AiConnectionWizard. | Da: Button. |
| codevalanche-model-favorite-search | app/studio/settings/_components/CodevalancheFavoriteModelMenu.tsx | CodevalancheFavoriteModelMenu | Prop data-testid pe SearchField din DropdownMenuContent, cu aria-label settingsT("settings.favorites.search") și onValueChange setQuery. Ajunge la input, nu la div ref searchRef. | Da: SearchField → Input. |
| codevalanche-model-favorite-option-{target} | app/studio/settings/_components/CodevalancheFavoriteModelMenu.tsx | CodevalancheFavoriteModelMenu | Atribut pe DropdownMenuRadioItem din choices.map pentru opțiunile selectabile. Țintă stabilă disponibilă: codevalancheModelFavoriteKey(choice.target), care serializează modelId și harnessId; se poate encodeURIComponent pentru sufix. Pentru rândul disabled există div separat cu data-favorite-model-row readonly; nu transforma div-ul în radio. | Da: components/ui/dropdown-menu.tsx, DropdownMenuRadioItem/Radix; readonly este div nativ. |
| codevalanche-model-favorites-count | app/studio/settings/_components/AiProviderModelFavoritesSection.tsx | AiProviderModelFavoritesSection | span de lângă h3 de la începutul section favorites: preference ? settingsT("settings.favorites.count", ...) : settingsT("settings.favorites.loading"). Atribut pe span. | Nu: span nativ. |
| codevalanche-model-favorite-replace-{slotId} | app/studio/settings/_components/AiProviderModelFavoritesSection.tsx | AiProviderModelFavoritesSection | Button copil al CodevalancheFavoriteModelMenu, în preference.items.map, cu aria-label settingsT("settings.favorites.replace", { model: label }); slotId este item.id. | Da: Button în wrapperul local CodevalancheFavoriteModelMenu. |
| codevalanche-model-favorite-reorder-{slotId} | app/studio/settings/_components/AiProviderModelFavoritesSection.tsx | AiProviderModelFavoritesSection | Button grip care primește reorder.gripProps(item.id), ref gripRefs, aria-keyshortcuts Alt+ArrowUp Alt+ArrowDown și icon GripVertical; atribut cu item.id. | Da: Button. |
| codevalanche-model-favorite-remove-{slotId} | app/studio/settings/_components/AiProviderModelFavoritesSection.tsx | AiProviderModelFavoritesSection | Button cu aria-label settingsT("settings.favorites.remove", { model: label }) și onClick remove(item, index), în card; atribut cu item.id. | Da: Button. |
| codevalanche-model-favorite-undo | app/studio/settings/_components/AiProviderModelFavoritesSection.tsx; app/_components/studioFeedbackToast.ts; app/_components/SonnerToastHost.tsx | AiProviderModelFavoritesSection.remove / move → StudioFeedbackToastInput.action → showToast | Originea este obiectul action transmis la showStudioFeedbackToast după remove/move. Controlul efectiv este randat de Sonner prin action: { label, onClick } în showToast; nu există în prezent prop pentru data-testid și nici element Button local la callsite. Necesită un identificator opțional în contractul acțiunii și redare/passthrough explicit în host; nu ajunge un atribut adăugat obiectului actual. Sonner acceptă și ReactNode ca action, dar o astfel de schimbare trebuie să păstreze click/dismiss behavior. | Sonner extern; nu este încă Button din components/ui. Nu se modifică node_modules. |
| local-ai-import-validation-error | app/studio/settings/_components/CodevalancheDesktopSettingsLocalAiSection.tsx | CodevalancheDesktopSettingsLocalAiSection; erorile sunt setate în runImportModel | Callsite-ul CodevalancheDesktopSettingsStatusBanner are error={error ? <CodevalancheSettingsMessageText message={error} /> : null}. Pentru mesajele enterFullGgufPath/onlyGgufFiles se poate adăuga un span nativ cu atribut în această valoare error. CodevalancheSettingsMessageText returnează fragment și nu primește atribute DOM. Nu adăuga necondiționat acest id pe toate erorile locale. | Banner intern utilizează components/ui/banner.tsx; span de validare ar fi nativ. Nu necesită schimbare în Banner/SettingsAtoms. |

Controalele importului local au deja data-testid și nu trebuie duplicate: local-ai-import-path, local-ai-import-label, local-ai-import-submit, local-ai-open-advanced. La fel există deja settings-ai-add, grupurile ofertelor, ai-connection-wizard, codevalanche-model-favorite-add, cardurile și lista meniului.

**Corecție de selector identificată la mapare:** SearchField fixează type="search" în components/ui/search-field.tsx. Rolul nativ este searchbox. Cu autorizarea explicită după încheierea buildului, doar rolurile căutărilor din T042, T051 și T058 au fost corectate din textbox în searchbox; aserțiunile și scenariile au rămas identice. Nu este o eroare observată prin rulare și probele rămân nerulate încă.
