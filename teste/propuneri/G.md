# Zona G — Limbi și tema întunecată

20 probe noi: T161–T180. T161–T179 au prioritatea P2; T180 are P3. Fiecare spec declară exact un `test()`. Helper propriu: `teste/specs/areas/g.ts`. Toate probele sunt **nerulat încă**. Capturile și măsurătorile descrise mai jos sunt acțiuni viitoare în teste; nu există încă artefacte de execuție pentru G.

## Rânduri exacte pentru PLAYLIST.md

| Cod | Prioritate | Ce face omul | Ce trebuie să vadă |
|---|---|---|---|
| T161 | P2 | Alege araba standard din selectorul real, parcurge General, Aspect, Proiecte și Taskuri, apoi repornește EXE și repetă verificarea. | Etichetele arabe fixe și dir=rtl apar pe cele patru ecrane; alegerea ar este salvată și revine după restart, fără etichete verificate tăiate ori derulare orizontală; se atașează câte o captură pe ecran, înainte și după restart. |
| T162 | P2 | Alege germana din selectorul real, parcurge General, Aspect, Proiecte și Taskuri, apoi repornește EXE. | Etichetele germane fixe, de și dir=ltr rămân corecte înainte și după restart; etichetele verificate încap, cele patru ecrane nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T163 | P2 | Schimbă mai întâi în română, alege engleza prin UI, parcurge cele patru ecrane și repornește EXE. | O schimbare reală revine la etichetele engleze fixe; en se salvează și persistă, etichetele verificate încap și se atașează capturi General, Aspect, Proiecte și Taskuri înainte și după restart. |
| T164 | P2 | Alege spaniola prin UI, vizitează General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele spaniole fixe și alegerea es persistă; etichetele verificate nu sunt tăiate, nu apare depășire orizontală și fiecare ecran primește o captură în ambele faze. |
| T165 | P2 | Alege franceza prin UI, vizitează cele patru ecrane de bază și repornește EXE. | Etichetele franceze fixe, accentele și alegerea fr persistă; etichetele verificate încap fără depășire orizontală, cu o captură per ecran în fiecare fază. |
| T166 | P2 | Alege hindi prin UI, vizitează General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele hindi fixe și alegerea hi persistă cu dir=ltr; etichetele verificate nu sunt tăiate și ecranele nu depășesc orizontal viewport-ul; capturile celor patru ecrane se atașează în ambele faze. |
| T167 | P2 | Alege indoneziana prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele indoneziene fixe și id se păstrează după restart, fără tăierea etichetelor verificate ori depășire orizontală; fiecare ecran are o captură înainte și după restart. |
| T168 | P2 | Alege italiana prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele italiene fixe și it persistă; etichetele verificate încap, ecranele nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T169 | P2 | Alege japoneza prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele japoneze fixe și ja persistă cu dir=ltr, fără tăierea etichetelor verificate ori depășire orizontală; capturile se atașează per ecran în ambele faze. |
| T170 | P2 | Alege coreeana prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele coreene fixe și ko persistă, etichetele verificate încap, nu există depășire orizontală și fiecare ecran are o captură înainte și după restart. |
| T171 | P2 | Alege portugheza braziliană prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele portugheze fixe și pt-BR persistă, fără tăierea etichetelor verificate ori depășire orizontală; fiecare ecran primește o captură în ambele faze. |
| T172 | P2 | Alege româna prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele românești fixe cu diacritice și ro persistă; etichetele verificate încap fără depășire orizontală, cu o captură per ecran în fiecare fază. |
| T173 | P2 | Alege rusa prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele rusești fixe și ru persistă cu dir=ltr; etichetele verificate nu sunt tăiate, ecranele nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T174 | P2 | Alege turca prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele turcești fixe și tr persistă; etichetele verificate încap fără depășire orizontală și fiecare ecran are o captură înainte și după restart. |
| T175 | P2 | Alege vietnameza prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele vietnameze fixe cu diacritice și vi persistă; etichetele verificate încap, ecranele nu depășesc orizontal viewport-ul și fiecare primește o captură în ambele faze. |
| T176 | P2 | Alege chineza simplificată prin UI, parcurge General, Aspect, Proiecte și Taskuri și repetă după restart. | Etichetele simplificate fixe și zh-Hans persistă cu dir=ltr; etichetele verificate nu sunt tăiate, nu apare depășire orizontală și capturile se atașează per ecran în ambele faze. |
| T177 | P2 | Alege chineza tradițională prin UI, parcurge cele patru ecrane și repornește EXE. | Etichetele tradiționale fixe și zh-Hant persistă cu dir=ltr; etichetele verificate încap fără depășire orizontală și fiecare ecran primește o captură în ambele faze. |
| T178 | P2 | Selectează întâi Light, apoi Dark în Aspect; parcurge cele patru ecrane, repornește EXE și repetă. | Dark este bifat, modul și varianta sunt dark; starea completă a temei din localStorage coincide cu oglinda durabilă și rămâne identică după navigare și restart; fiecare ecran primește o captură în ambele faze. |
| T179 | P2 | Activează Dark și verifică textul real din General, Aspect, Proiecte și Taskuri. | Șapte etichete explicite au contrast CSS compus de minimum 4,5:1 pentru text normal sau 3:1 pentru text mare; raportul și culorile măsurate se atașează, împreună cu o captură per ecran. |
| T180 | P3 | Setează viewport-ul rendererului la 960×720, activează Dark în germană și parcurge cele patru ecrane; repetă în arabă. | Etichetele fixe germane LTR și arabe RTL verificate rămân integral în element și în strămoșii care taie conținutul; ecranele nu depășesc orizontal viewport-ul, Dark rămâne bifat și se atașează opt capturi. |

## Maparea celor 17 limbi livrate

Sursa inventarului citit este `lib/localization/codevalancheLocaleCatalog.ts`, `CODEVALANCHE_UI_LOCALE_TAGS`. `system` este o politică separată a selectorului, nu a optsprezecea limbă. Nu sunt inventate locale regionale.

| Cod | Tag salvat | Limbă | Direcție |
|---|---|---|---|
| T161 | ar | Arabă standard modernă | rtl |
| T162 | de | Germană | ltr |
| T163 | en | Engleză | ltr |
| T164 | es | Spaniolă | ltr |
| T165 | fr | Franceză | ltr |
| T166 | hi | Hindi | ltr |
| T167 | id | Indoneziană | ltr |
| T168 | it | Italiană | ltr |
| T169 | ja | Japoneză | ltr |
| T170 | ko | Coreeană | ltr |
| T171 | pt-BR | Portugheză braziliană | ltr |
| T172 | ro | Română | ltr |
| T173 | ru | Rusă | ltr |
| T174 | tr | Turcă | ltr |
| T175 | vi | Vietnameză | ltr |
| T176 | zh-Hans | Chineză simplificată | ltr |
| T177 | zh-Hant | Chineză tradițională | ltr |

## Starea probelor

| Cod | Stare |
|---|---|
| T161 | nerulat încă |
| T162 | nerulat încă |
| T163 | nerulat încă |
| T164 | nerulat încă |
| T165 | nerulat încă |
| T166 | nerulat încă |
| T167 | nerulat încă |
| T168 | nerulat încă |
| T169 | nerulat încă |
| T170 | nerulat încă |
| T171 | nerulat încă |
| T172 | nerulat încă |
| T173 | nerulat încă |
| T174 | nerulat încă |
| T175 | nerulat încă |
| T176 | nerulat încă |
| T177 | nerulat încă |
| T178 | nerulat încă |
| T179 | nerulat încă |
| T180 | nerulat încă |

## Precondiții, oracole și limite

- Windows și EXE instalat, profilul izolat `creator-desktop-test`, fixture-ul existent `installed`, baseline real cu bara nouă. `installed` cere deja ambele CLI oficiale Codex și Claude autentificate chiar dacă probele G nu trimit mesaje agenților. Nu se introduc secrete și nu se pornește autentificarea.
- Probele sunt selectabile normal prin `-Set Tot`, fără opt-in sau credențiale suplimentare pentru traduceri. Fixture-ul comun verifică aplicația, profilul și CLI-urile reale. Numai rularea în afara Windows produce skip explicit înaintea pornirii fixture-ului, deoarece probele folosesc EXE instalat pentru Windows; skip nu înseamnă PASS.
- Fiecare limbă este aleasă prin selectorul real General → Limbă. Pregătirea normalizează mai întâi engleza prin UI, dacă era selectată altă limbă. Proba engleză trece efectiv prin română înainte de a selecta English. Nu se scrie limba prin API, localStorage, evenimente sintetice sau fișier.
- Persistența limbii se citește prin GET real `/api/codevalanche-desktop/settings`, câmpul `settings.localization.uiLocale`; după salvare se așteaptă valoarea exactă. Se compară din nou după restartul real al fixture-ului, împreună cu `html.lang`, `html.dir`, numele selectat și etichetele celor patru ecrane.
- Oracolele de text sunt literale fixe în `g.ts`, verificate față de resursele statice citite `bundles/{locale}.ts`, `{locale}Settings.ts`, `{locale}Studio.ts` și utilizările lor reale în componente. La rulare nu se importă catalogul, bundle-urile, selectorul ori traducătorul aplicației pentru a calcula rezultatul așteptat. Se verifică titlul limbă/oră, eticheta limbii, eticheta ceasului, numele propriu al limbii, titlul Aspect, opțiunea Dark, titlurile și acțiunile New din Proiecte și Taskuri și placeholder-ele de căutare. Fallback-ul englez pe aceste etichete eșuează prin nepotrivire exactă; nu există interdicții generale ASCII/engleză și nume ca Studio, Claude sau ChatGPT sunt permise.
- Cele patru ecrane sunt componente reale: `CodevalancheDesktopSettingsGeneralSection`, `CodevalancheAppearanceSettingsPanel`, `CodevalancheStudioProjectsBoard`, `CodevalancheStudioConversationsBoard`. Nu se inventează URL-uri și nu se pretinde acoperirea tuturor dialogurilor, mesajelor ori a textelor din conversații.
- Layout-ul verifică numai etichetele explicite de mai sus: dreptunghiurile textului real din DOM trebuie să încapă în element, viewport și strămoșii cu overflow care îl taie, cu toleranță de 2 CSS px. Sunt necesare dreptunghiuri de text efectiv randat; o listă goală nu poate trece. Se așteaptă `document.fonts.ready`. Se verifică și `scrollWidth <= clientWidth + 2` pentru fiecare suprafață și document. Testele nu folosesc sleeps.
- Capturile sunt planificate ca atașamente Playwright PNG la rulare: opt pentru fiecare caz de limbă, opt pentru T178, patru pentru T179 și opt pentru T180. Aceasta înseamnă 156 de capturi viitoare, fără a include dovezile automate ale fixture-ului. Verificarea DOM nu dovedește absența glyph-urilor tofu; capturile trebuie inspectate pentru calitatea fontului și detalii vizuale pe care geometria nu le poate stabili.
- T178 citește cheia reală `codevalanche-appearance-v1`, atât din localStorage, cât și din `studioUiState.rendererPreferences` prin GET `/api/codevalanche/studio-ui-state`. Se alege Light, apoi Dark prin controalele reale și se compară exact starea serializată înainte/după navigare și restart. Nu se injectează tema și nu se suprascrie profilul direct.
- T179 compune culorile CSS efectiv randate, inclusiv transparența fundalurilor și a textului, apoi aplică luminanța sRGB. Prag: 4,5:1; 3:1 numai la minimum 24px sau 18,6667px bold. Sunt măsurate explicit titlul General, titlul Limbă și oră, titlul Aspect, titlul Proiecte, New din Proiecte, titlul Taskuri și New din Taskuri. Fundalurile imagine și grupurile opacity diferit de 1 produc eroare explicită; nu se pretinde un contrast aproximativ. Nu se pretinde verificarea contrastului iconurilor sau al întregii aplicații.
- T180 schimbă viewport-ul WebView prin API-ul Playwright la 960×720 CSS px; nu pretinde redimensionarea ramei native Windows. Verifică separat germana LTR și araba RTL, păstrând Dark. Celelalte cazuri folosesc 1280×800 CSS px.

## ID-uri de test lipsă și fallback-uri justificate de sursă

- Butonul global Settings din `CodevalancheStudioSidebarAccountMenu.tsx` nu are `data-testid`. Fallback: `button` în sidebar-ul existent, nume accesibil exact din lista celor 17 etichete fixe reale. Nu se folosește un ID fictiv și nu se deschide Settings printr-un eveniment sintetizat.
- Taburile General și Appearance din `CodevalancheDesktopSettingsPanel.tsx` nu au `data-testid`. Se folosesc ID-urile DOM reale `codevalanche-settings-tab-general` și `codevalanche-settings-tab-appearance` și textul tradus exact.
- Selectorul limbii și opțiunile nu au `data-testid` individual. Secțiunea are ID-ul de test real `codevalanche-language-settings`; se folosesc `combobox` cu aria-label tradus și `option` cu numele exact al limbii, publicate de Select/Radix. Spanul afișat se identifică prin atributul real `data-slot="select-value"` pentru geometria textului.
- Tema și modurile nu au `data-testid` propriu. `CodevalancheAppearanceSettingsPanel.tsx` publică ID-ul DOM `codevalanche-appearance-title`, atributul real `data-appearance-row="mode"`, rolurile `radio`, `data-value="light"/"dark"` și `aria-checked`. Se folosesc acestea și numele accesibil tradus Dark; `data-appearance-mode-label` restrânge geometria textului.
- Dialogul Settings și butonul înapoi nu au un testid dedicat. Se folosesc rolul `dialog`, butonul cu aria-label tradus exact Back to studio și închiderea efectivă a dialogului. Suprafeței Settings i se verifică overflow prin clasa reală `codevalanche-desktop-settings-panel`.
- Proiecte și Taskuri au deja testid-uri reale pentru suprafețe, navigarea din sidebar, căutare și New (`board-projects`, `board-conversations`, `sidebar-board-conversations`, `board-search`, `board-new`). Titlurile au rol `heading` și regiunea are aria-label tradus. Nu s-au cerut schimbări de aplicație pentru aceste controale.

## Mapare exactă pentru instrumentarea ulterioară de către root

Aceasta este numai o propunere de instrumentare, citită din surse; ID-urile de mai jos nu au fost adăugate în aplicație sau în helperul G. Butonul global Settings, furnizorii și modelele locale rămân în maparea agentului A. Cele 20 de probe G rămân **nerulat încă**.

Propuneri canonice de adăugat ulterior în obiectul existent `PLAYLIST_TEST_IDS` din `components/ui/test-ids.ts`:

```ts
settingsTab: (section: string) => `playlist-settings-tab-${section}`,
settingsLanguageTrigger: "playlist-settings-language-trigger",
settingsLanguageOption: (selection: string) => `playlist-settings-language-option-${selection}`,
settingsThemeMode: (mode: string) => `playlist-settings-theme-mode-${mode}`,
settingsDialog: "playlist-settings-dialog",
settingsBack: "playlist-settings-back",
```

Parametrii provin din inventarele existente ale UI, niciodată din etichetele traduse: `general`/`appearance` pentru cazurile G, selecția limbii `system` sau unul dintre cele 17 taguri BCP 47, respectiv modul `light`/`dark`/`system`. Funcția `settingsTab` poate deservi toate secțiunile Settings în aceeași mapare existentă. Nu se schimbă ID-urile DOM actuale, aria-label-urile, handler-ele sau navigarea.

| Control | Fișier și componentă exacte | Elementul existent și punctul de transmitere propus |
|---|---|---|
| Tab General | `app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx`, `CodevalancheDesktopSettingsPanel`, maparea `navGroups → group.items`, în jurul liniilor 497–505 la citire | Pe `Button variant="native" size="unstyled"` cu `key={item.id}`, ID-ul DOM generat `codevalanche-settings-tab-general` / `codevalanche-settings-tab-appearance` și `onClick={() => handleSectionSelect(item.id)}`: `data-testid={PLAYLIST_TEST_IDS.settingsTab(item.id)}`. Pentru `item.id === "general"` rezultă `playlist-settings-tab-general`. ID-ul se pune pe buton, nu pe spanul etichetei. |
| Tab Appearance | Același fișier, componentă și `Button` ca General | Aceeași atribuire în mapare produce `playlist-settings-tab-appearance` pentru `item.id === "appearance"`; nu se adaugă un al doilea control sau o condiție specială de limbă. `aria-current="page"` rămâne martorul selecției. |
| Selector limbă | `app/studio/settings/_components/CodevalancheDesktopSettingsLanguageSection.tsx`, `CodevalancheDesktopSettingsLanguageSection`, în jurul liniilor 117–130 | Primul `Select`, legat la `value={input.settings.uiLocale}` și la `patch({ uiLocale: ... })`: pe `SelectTrigger presentation="caption" size="default"` cu aria-label `settings.language.label`, adăugat `data-testid={PLAYLIST_TEST_IDS.settingsLanguageTrigger}`. Nu pe al doilea SelectTrigger, care aparține formatului orei, și nu pe rădăcina Radix `Select`, care nu este butonul vizibil. |
| Opțiuni limbă | Același fișier și componentă, `localeOptions.map`, în jurul liniilor 131–136 | Pe `SelectItem key={option.value} value={option.value}`: `data-testid={PLAYLIST_TEST_IDS.settingsLanguageOption(option.value)}`. Astfel opțiunea persistată `zh-Hans` se identifică prin `playlist-settings-language-option-zh-Hans`, indiferent de limba în care îi este afișat numele. `system` rămâne o selecție separată, nu o limbă nouă. |
| Radio Light / Dark / System | `app/studio/settings/_components/CodevalancheAppearanceSettingsPanel.tsx`, `AppearanceModeControl`, maparea `CODEVALANCHE_APPEARANCE_MODE_OPTIONS` din `AppearanceOptionGroup<CodevalancheThemePreference>`, în jurul liniilor 437–445 | În obiectul fiecărei opțiuni, alături de `value`, `label` și `title`, se transmite `attributes: { "data-testid": PLAYLIST_TEST_IDS.settingsThemeMode(option.value) }`. Componenta locală existentă `AppearanceOptionGroup` aplică deja `{...option.attributes}` pe butonul HTML `role="radio"`, după `data-value={option.value}`, în jurul liniilor 391–405. Acesta este passthrough-ul existent; nu se instrumentează generic toate grupurile Appearance și nu se schimbă componenta comună SegmentedControl. Dark produce `playlist-settings-theme-mode-dark`; `aria-checked` păstrează semantica reală. |
| Dialog Settings | `app/studio/_components/CodevalancheStudioSettingsDialog.tsx`, `CodevalancheStudioSettingsDialog`, returul `Dialog → DialogContent`, în jurul liniilor 872–889 | Pe `DialogContent` existent cu `showCloseButton={false}`, `aria-describedby={undefined}` și `DialogTitle` tradus, se transmite `data-testid={PLAYLIST_TEST_IDS.settingsDialog}`. Nu pe rădăcina `Dialog`, overlay sau DialogTitle. Acesta identifică suprafața dialogului pe care testele verifică deschiderea și închiderea. |
| Înapoi la Studio / închidere Settings | `app/studio/settings/_components/CodevalancheDesktopSettingsPanel.tsx`, `CodevalancheDesktopSettingsPanel`, bara sticky a secțiunii active, în jurul liniilor 528–541 | Pe `Button type="button" variant="ghost"`, randat numai când există `input.onClose`, cu aria-label `settings.common.backToStudio`, `onClick={input.onClose}` și iconul `X`: `data-testid={PLAYLIST_TEST_IDS.settingsBack}`. Acesta este controlul efectiv folosit de G; dialogul dezactivează butonul close automat prin `showCloseButton={false}`. |

Passthrough-urile au fost citite în implementările existente: `components/ui/button.tsx` transmite props pe controlul randat; `components/ui/select.tsx`, `SelectTrigger`, transmite props către `SelectPrimitive.Trigger`, iar `SelectItem` către `SelectPrimitive.Item`; `components/ui/dialog.tsx`, `DialogContent`, transmite props către `DialogPrimitive.Content`. Pentru radio nu este necesar un prop nou: `AppearanceOption.attributes` este deja `Readonly<Record<string, string>>` în același fișier Appearance. Instrumentarea poate fi limitată la componentele de produs enumerate și la importul constantei canonice, fără schimbarea bibliotecilor UI comune.

Numerele de linie sunt repere ale surselor citite și se pot deplasa la integrare; componenta, elementul, handlerul și inventarul de opțiuni de mai sus sunt punctele de identificare. Această revizie a modificat exclusiv `teste/propuneri/G.md`; niciun ID propus nu este prezentat drept selector deja implementat sau testat.

## Verificare efectuată

Parsare statică TypeScript pentru cele 20 de spec-uri și helper: 21 de fișiere, zero diagnostice de sintaxă, zero importuri locale lipsă și exact un apel `test()` în fiecare spec. Parserul a citit sursele fără importarea sau evaluarea fixture-ului. Nu s-au rulat EXE, Playwright, servere, builduri, suite ori typecheck complet. Parsarea nu produce PASS pentru probe și nu generează capturi.
