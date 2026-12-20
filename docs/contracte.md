# Contractele dintre componente

Tipurile pentru granițele Rust–TS se generează lângă `lib/generated/contracts`; nu se editează manual. Schemele exclusiv TS încep în `lib/contracts`, iar tipurile se deduc cu `z.infer`. Importurile publice vechi rămân reexporturi. Migrarea este incrementală, fără schimbarea datelor sau validărilor existente.

- `node scripts/contracts/inventory.mjs --out=test-results/contracts-inventory.json`: declarații TS/JS/Rust, scheme Zod, constante, rute și evenimente repetate, cu fișier/linie și diferențe.
- `npm run contracts:generate`: exportă efectiv DTO-urile Serde ale automatizărilor prin Schemars 1.2.2 și regenerează schema, tipurile și manifestul.
- `npm run verifica:schimbarea -- --suita contracts:check`: repetă exportul Rust și compară octeții; necesită Cargo și dependențele Rust instalate.
- `npm run verifica:schimbarea -- --suita test:contracts`: compatibilitate cu formele vechi înghețate, fixture-uri anonimizate și teste negative pentru unelte.
- `npm run ci:local -- --only=contracts --no-cache --jobs=1`: rulează testele de compatibilitate și verifică duplicatele noi, exporturile fără referințe detectabile, copiile de minimum 120 tokenuri pe minimum 20 de linii și deriva generării; **numai avertismente**.
- `npm run verifica:schimbarea -- --suita contracts:guard -- --report=test-results/contracts-findings.json`: include toate constatările și locațiile, inclusiv cele deja exceptate.

Verificarea rapidă încearcă și regenerarea reală Rust, offline, cu termen de 5 secunde; verifică separat amprentele surselor și regenerarea TS din schema salvată. Expirarea termenului sau lipsa Cargo se raportează **NERULAT**, nu drept compatibilitate demonstrată. Prima compilare se face cu `contracts:generate`, în afara lane-ului rapid.

`exceptions.json` conține ID-uri exacte grupate după motiv, nu wildcard-uri. Lista inițială vine din constatările deja existente pe main; două grupuri mai mici păstrează istoricul după eliminarea unor copii. După introducere, lista se compară cu `origin/main` (sau referința `CONTRACTS_BASE`) și poate doar să scadă. Nu există comandă care să accepte automat constatări noi. ID-urile se regăsesc în raportul complet al guard-ului. Numai proprietarul decide eventuala trecere la blocare.

Inventarul este analiză statică: același nume/sufix ori aceeași formă indică **BĂNUIALĂ**, nu identitate semantică. Nu dovedește toate transformările Serde/Zod, importurile calculate sau folosirile prin reflection. Detectorul de exporturi este deliberat conservator și numără referințele din teste, harness-uri și scripturi; Knip și cargo-machete completează auditul manual. Nu se șterge cod numai pe baza unui avertisment. Detectorul de clone păstrează numele și literalii, ignoră comentariile și verifică secvența după amprenta rulantă; nu urmărește stilul.

Aceste verificări sunt unelte de dezvoltare. Nu intră în produs și nu modifică posibilitățile modelelor, inclusiv ale modelelor locale. Projects și Conexiunile AI rămân în afara modificărilor; constatările aferente sunt numai în audit. Inventarul complet, justificarea celor zece migrări și planul pentru restul sunt în [auditul ASTRA-107](../audit/ASTRA-107.md).
