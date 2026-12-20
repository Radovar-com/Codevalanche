/**
 * THE RESPONSE GALLERY'S CATALOG: one synthetic answer per kind of response.
 *
 * Every entry is a conversation the gallery spec seeds through the Studio's
 * own messages route and then opens in the real Studio
 * (`tests/e2e/codevalanche-studio-response-gallery.spec.ts`). The text is
 * Romanian with its diacritics (ă â î ș ț, comma below), because that is what
 * the owner reads every day. Nothing here contacts a model; nothing here is a
 * screenshot baseline.
 *
 * `pending` names the lane whose target behaviour the entry checks (#200:
 * images, YouTube, generated and produced pictures; #200b: live svg/html
 * visuals); which targets are enforced is the spec's
 * `ENFORCED_PENDING_TARGETS`. The split between the two numbers is the
 * gallery's reading of the lanes' scopes, not a decision of either lane.
 */
import {
  RESPONSE_GALLERY_CHART_JS_URL,
  RESPONSE_GALLERY_DATA_URI,
  RESPONSE_GALLERY_GENERATED_IMAGE_ID,
  RESPONSE_GALLERY_GENERATED_IMAGE_PNG,
  RESPONSE_GALLERY_PRODUCED_CHART_PNG,
  RESPONSE_GALLERY_SVG_DATA_URI,
} from "./responseGalleryImages.ts"
import { RESPONSE_GALLERY_TOOL_RUN_ANSWER, RESPONSE_GALLERY_TOOL_RUN_ID } from "./responseGalleryToolRun.ts"

export type ResponseGalleryGroup = "text" | "code" | "visual" | "behaviour"
export type ResponseGalleryPendingIssue = "200" | "200b"

export type ResponseGalleryAttachment = {
  id: string
  fileName: string
  mimeType: string
  sizeBytes: number
  kind: "image" | "document"
  origin: "agent"
  sourcePath?: string
  generatedImageId?: string
}

export type ResponseGalleryCategory = {
  id: string
  group: ResponseGalleryGroup
  /** The conversation's title in the sidebar. */
  title: string
  /** The person's turn. */
  prompt: string
  /** The assistant's answer, as the model would have written it. */
  body: string
  attachments?: ResponseGalleryAttachment[]
  /** The finished agent run the answer belongs to (its steps are replayed). */
  runId?: string
  /** A dev-only `?__ui=` case drawn over the seeded conversation (the live half of a run). */
  uiCase?: string
  pending?: ResponseGalleryPendingIssue
  /** Selectors (inside the answer) that exist once the lazy renderers have run. */
  ready?: string[]
  /** A project file written before the conversation opens. */
  projectFile?: { path: string; bytes: Buffer }
}

export const RESPONSE_GALLERY_ARABIC = "مرحبا بالعالم، هذا نص تجريبي يُكتب من اليمين إلى اليسار."
export const RESPONSE_GALLERY_GREEK = "Η γρήγορη καφέ αλεπού πηδά πάνω από τον τεμπέλη σκύλο."
export const RESPONSE_GALLERY_CYRILLIC = "Съешь же ещё этих мягких французских булок, да выпей чаю."
export const RESPONSE_GALLERY_CHINESE = "敏捷的棕色狐狸跳过了懒狗。"
export const RESPONSE_GALLERY_ROMANIAN = "Știința și tehnica înaintează: ȘȚĂÂÎ șțăâî."
export const RESPONSE_GALLERY_EMOJI = "🎉 🚀 👩‍💻 🇷🇴 ✅ ❌ 🔥"

/** 400 characters, no space, no break opportunity a browser would take on its own. */
export const RESPONSE_GALLERY_LONG_TOKEN = "galerie0123456789".repeat(24).slice(0, 400)

const LONG_ANSWER_SUBJECTS = [
  "arhitectura aplicației",
  "stratul de date",
  "autentificarea utilizatorilor",
  "interfața de administrare",
  "testarea automată",
  "procesul de lansare",
  "monitorizarea în producție",
  "securitatea datelor",
  "performanța la încărcare",
  "documentația pentru echipă",
]

const LONG_ANSWER_SENTENCES: ReadonlyArray<(subject: string) => string> = [
  (s) => `În privința secțiunii despre ${s}, echipa a analizat cu atenție fiecare componentă și a notat riscurile care pot apărea în următoarele săptămâni de lucru.`,
  (s) => `Am comparat trei variante posibile pentru ${s} și am ales-o pe cea care păstrează compatibilitatea fără costuri mari de întreținere pe termen lung.`,
  (s) => `Măsurătorile făcute pe mediul de test arată că ${s} se comportă stabil chiar și atunci când numărul de utilizatori crește brusc într-o singură zi.`,
  (s) => `Pentru ${s} rămân deschise câteva întrebări importante, iar răspunsurile depind de deciziile pe care le vom lua împreună cu clientul luna viitoare.`,
  (s) => `Recomandarea noastră este ca ${s} să fie revizuită lunar, cu o listă scurtă de verificări, un responsabil clar și un termen cunoscut de toți.`,
  (s) => `Documentăm fiecare schimbare legată de ${s} în jurnalul proiectului, astfel încât oricine să poată reconstitui ușor motivele deciziilor luate până acum.`,
]

function buildLongAnswer(): string {
  const sections: string[] = ["# Raport complet de audit tehnic", ""]
  LONG_ANSWER_SUBJECTS.forEach((subject, sectionIndex) => {
    sections.push(`## ${sectionIndex + 1}. ${subject[0].toUpperCase()}${subject.slice(1)}`, "")
    for (let paragraph = 0; paragraph < 5; paragraph += 1) {
      const sentences = [0, 1, 2].map((offset) => LONG_ANSWER_SENTENCES[(paragraph * 3 + offset + sectionIndex) % LONG_ANSWER_SENTENCES.length](subject))
      sections.push(sentences.join(" "), "")
    }
  })
  sections.push("Concluzie: proiectul este pe drumul cel bun, iar riscurile rămase sunt cunoscute și au un plan.")
  return sections.join("\n")
}

export const RESPONSE_GALLERY_LONG_ANSWER = buildLongAnswer()
export const RESPONSE_GALLERY_LONG_ANSWER_WORDS = RESPONSE_GALLERY_LONG_ANSWER
  .replace(/[#*`]/gu, " ")
  .split(/\s+/u)
  .filter(Boolean).length

function buildThreeHundredLineBlock(): string {
  const lines = ["// Fișier generat pentru galerie: exact 300 de linii, câteva foarte lungi.", "export const valori = ["]
  for (let index = 1; index <= 297; index += 1) {
    const id = String(index).padStart(3, "0")
    const extra = index % 50 === 0 ? `, descriere: "${"o linie neobișnuit de lungă care trebuie să deruleze în interiorul blocului ".repeat(2).trim()}"` : ""
    lines.push(`  { id: ${index}, nume: "element-${id}", activ: ${index % 3 !== 0}, scor: ${(index * 0.37 % 1).toFixed(2)}${extra} },`)
  }
  lines.push("]")
  return lines.join("\n")
}

export const RESPONSE_GALLERY_THREE_HUNDRED_LINES = buildThreeHundredLineBlock()

const ESC = String.fromCharCode(27)

export const RESPONSE_GALLERY_CATEGORIES: readonly ResponseGalleryCategory[] = [
  // ── text and structure ────────────────────────────────────────────────
  {
    id: "headings",
    group: "text",
    title: "Galerie · Titluri pe patru niveluri",
    prompt: "Scrie un raport scurt cu titluri pe patru niveluri.",
    body: [
      "# Raport săptămânal: migrarea bazei de date",
      "",
      "Echipa a încheiat prima etapă. Această secțiune rezumă ce s-a întâmplat și ce urmează.",
      "",
      "## Ce s-a schimbat în această săptămână",
      "",
      "Am mutat tabelele de facturare pe noul cluster și am păstrat compatibilitatea înapoi.",
      "",
      "### Detalii tehnice pentru echipa de infrastructură",
      "",
      "Replicarea rulează acum sincron; latența medie a scăzut de la 42 ms la 18 ms.",
      "",
      "#### Notă: riscuri rămase",
      "",
      "Indexul pe coloana `data_emiterii` trebuie reconstruit înainte de vineri.",
    ].join("\n"),
  },
  {
    id: "inline-formatting",
    group: "text",
    title: "Galerie · Formatare în text",
    prompt: "Arată-mi toate stilurile de text.",
    body: [
      "Textul poate fi **îngroșat**, *cursiv*, _tot cursiv_, ***îngroșat și cursiv***, ~~tăiat~~ sau `cod inline`.",
      "",
      "O propoziție mixtă: **atenție, fișierul `config.ts` conține _valori implicite_ ~~vechi~~ noi**.",
      "",
      "Caractere speciale în cod inline: `ăâîșț`, `a && b || !c`, `<div class=\"x\">`.",
    ].join("\n"),
    ready: ["del"],
  },
  {
    id: "lists",
    group: "text",
    title: "Galerie · Liste",
    prompt: "Fă-mi liste: numerotată, cu puncte, imbricată și de verificare.",
    body: [
      "Pașii de instalare:",
      "",
      "1. Clonează depozitul.",
      "2. Rulează `npm install`.",
      "3. Pornește serverul cu `npm run dev`.",
      "",
      "Componente principale:",
      "",
      "- Interfața",
      "- Serverul",
      "- Baza de date",
      "",
      "Structură pe trei niveluri:",
      "",
      "- Nivelul unu: aplicația",
      "  - Nivelul doi: modulul de plăți",
      "    - Nivelul trei: validarea cardului",
      "    - Nivelul trei: confirmarea plății",
      "  - Nivelul doi: modulul de rapoarte",
      "- Nivelul unu: documentația",
      "",
      "Lista de verificare:",
      "",
      "- [x] Teste unitare trecute",
      "- [x] Revizuire de cod făcută",
      "- [ ] Documentație actualizată",
      "- [ ] Lansare în producție",
    ].join("\n"),
    ready: ["[data-task-checked]"],
  },
  {
    id: "quotes-rules-footnotes",
    group: "text",
    title: "Galerie · Citate, separatoare, note",
    prompt: "Pune un citat, un citat imbricat, o linie și note de subsol.",
    body: [
      "> Un citat simplu: „Calitatea nu este un act, ci un obicei.”",
      ">",
      "> > Un citat imbricat, cu răspunsul echipei: „De acord, dar măsurăm întâi.”",
      "",
      "---",
      "",
      "Afirmația are o sursă[^1] și încă o notă[^nota].",
      "",
      "[^1]: Raportul intern din 12 octombrie 2026.",
      "[^nota]: Discuția din ședința de planificare.",
    ].join("\n"),
    ready: ["hr", "sup"],
  },
  {
    id: "tables",
    group: "text",
    title: "Galerie · Tabele",
    prompt: "Arată-mi un tabel mic, unul lat și unul aliniat.",
    body: [
      "Rezultatele pe trimestre:",
      "",
      "| Trimestru | Venituri | Creștere |",
      "| --- | --- | --- |",
      "| T1 | 120.000 lei | 4% |",
      "| T2 | 135.500 lei | 12% |",
      "",
      "Tabel lat, cu 10 coloane:",
      "",
      "| Cod | Produs | Categorie | Furnizor | Stoc | Preț | TVA | Reducere | Depozit | Observații |",
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
      "| P-001 | Șurubelniță electrică | Unelte | Atelierul Mărășești | 145 | 189,90 lei | 19% | 5% | Helsinki-Nord | Livrare în 48 de ore |",
      "| P-002 | Ciocan pneumatic | Unelte grele | Țesătoria Industrială | 12 | 1.249,00 lei | 19% | 0% | Turku | Doar la comandă |",
      "",
      "Tabel aliniat, cu cod în celule:",
      "",
      "| Funcție | Apel | Durată |",
      "| :--- | :---: | ---: |",
      "| Autentificare | `auth.login(user)` | 120 ms |",
      "| Căutare | `search.query(\"ăâîșț\")` | 45 ms |",
      "| Export | `report.export({ format: \"pdf\" })` | 1.300 ms |",
    ].join("\n"),
    ready: ["table"],
  },
  {
    id: "links-file-refs",
    group: "text",
    title: "Galerie · Linkuri și fișiere",
    prompt: "Dă-mi linkuri și referințe la fișiere.",
    body: [
      "Vezi [documentația oficială](https://example.com/docs/ghid-de-instalare), autolink-ul <https://example.org/ghid> și adresa simplă https://www.exemplu.ro/pagina?id=42&lang=ro.",
      "",
      "Un link cu text foarte lung: [acesta este un text de link deosebit de lung care descrie în detaliu ce găsești la destinație, inclusiv capitolele despre configurare, migrare, securitate, performanță și depanare pentru toate mediile](https://example.com/foarte/lung).",
      "",
      "Fișiere atinse: `src/app.ts:42`, src/app.ts:42, lib/utils/formatare.ts și tests/app.test.ts:7.",
    ].join("\n"),
  },
  {
    id: "scripts-emoji",
    group: "text",
    title: "Galerie · Alfabete și emoji",
    prompt: "Scrie câte o propoziție în mai multe alfabete.",
    body: [
      `Emoji: ${RESPONSE_GALLERY_EMOJI}`,
      "",
      `Română: ${RESPONSE_GALLERY_ROMANIAN}`,
      "",
      `Ελληνικά: ${RESPONSE_GALLERY_GREEK}`,
      "",
      `Русский: ${RESPONSE_GALLERY_CYRILLIC}`,
      "",
      `中文：${RESPONSE_GALLERY_CHINESE}`,
      "",
      RESPONSE_GALLERY_ARABIC,
    ].join("\n"),
  },
  {
    id: "long-answer",
    group: "text",
    title: "Galerie · Răspuns de 3.000 de cuvinte",
    prompt: "Fă-mi un audit tehnic complet.",
    body: RESPONSE_GALLERY_LONG_ANSWER,
  },
  {
    id: "long-token",
    group: "text",
    title: "Galerie · Token fără spații",
    prompt: "Arată-mi tokenul generat.",
    body: [
      "Tokenul generat (400 de caractere, fără spații):",
      "",
      RESPONSE_GALLERY_LONG_TOKEN,
      "",
      `Același token în cod inline: \`${RESPONSE_GALLERY_LONG_TOKEN}\``,
    ].join("\n"),
  },
  // ── code ──────────────────────────────────────────────────────────────
  {
    id: "code-languages",
    group: "code",
    title: "Galerie · Cod în 8 limbaje",
    prompt: "Același exemplu în mai multe limbaje, te rog.",
    body: [
      "TypeScript:",
      "",
      "```ts",
      "// Calculează totalul coșului",
      "export function total(produse: { pret: number }[]): number {",
      "  return produse.reduce((suma, p) => suma + p.pret, 0)",
      "}",
      "```",
      "",
      "Python:",
      "",
      "```python",
      "# Calculează totalul coșului",
      "def total(produse):",
      "    return sum(p[\"pret\"] for p in produse)",
      "```",
      "",
      "Rust:",
      "",
      "```rust",
      "// Calculează totalul coșului",
      "fn total(preturi: &[f64]) -> f64 {",
      "    preturi.iter().sum()",
      "}",
      "```",
      "",
      "Go:",
      "",
      "```go",
      "// Total calculează totalul coșului",
      "func Total(preturi []float64) float64 {",
      "\tsuma := 0.0",
      "\tfor _, p := range preturi {",
      "\t\tsuma += p",
      "\t}",
      "\treturn suma",
      "}",
      "```",
      "",
      "Bash:",
      "",
      "```bash",
      "# Rulează testele și salvează raportul",
      "npm test -- --reporter=json > raport-teste.json && echo \"Gata ✓\"",
      "```",
      "",
      "SQL:",
      "",
      "```sql",
      "-- Totalul comenzilor din octombrie",
      "SELECT client, SUM(valoare) AS total FROM comenzi WHERE luna = '2026-10' GROUP BY client;",
      "```",
      "",
      "JSON:",
      "",
      "```json",
      "{ \"nume\": \"Ștefan Ionescu\", \"oraș\": \"Tampere\", \"activ\": true, \"scor\": 9.5 }",
      "```",
      "",
      "CSS:",
      "",
      "```css",
      "/* Butonul principal */",
      ".buton-principal { background: #0f766e; color: white; border-radius: 8px; }",
      "```",
      "",
      "Fără limbaj declarat:",
      "",
      "```",
      "Eroare: conexiunea a expirat după 30 s",
      "    la Socket.connect (net.js:1141:16)",
      "```",
    ].join("\n"),
    ready: [".cv-agent-code-block .sh__line"],
  },
  {
    id: "code-diff",
    group: "code",
    title: "Galerie · Bloc diff",
    prompt: "Arată-mi modificarea ca diff.",
    body: [
      "Modificarea propusă:",
      "",
      "```diff",
      "--- a/src/config.ts",
      "+++ b/src/config.ts",
      "@@ -1,5 +1,5 @@",
      " export const config = {",
      "-  port: 3000,",
      "+  port: Number(process.env.PORT ?? 3000),",
      "   host: \"localhost\",",
      "-  // TODO: citește din mediu",
      "+  // Portul vine din mediu, cu valoare implicită",
      " }",
      "```",
    ].join("\n"),
    ready: [".cv-agent-code-block .sh__line"],
  },
  {
    id: "code-300-lines",
    group: "code",
    title: "Galerie · Bloc de 300 de linii",
    prompt: "Generează fișierul de date complet.",
    body: ["Fișierul complet:", "", "```ts", RESPONSE_GALLERY_THREE_HUNDRED_LINES, "```"].join("\n"),
    ready: [".cv-agent-code-block .sh__line"],
  },
  {
    id: "terminal-ansi",
    group: "code",
    title: "Galerie · Terminal cu ANSI",
    prompt: "Ce a afișat terminalul?",
    body: [
      "Ieșirea terminalului:",
      "",
      "```console",
      "$ npm test",
      `${ESC}[32m✓${ESC}[0m configurare › citește portul implicit (3 ms)`,
      `${ESC}[31m✗${ESC}[0m configurare › respinge porturi invalide (5 ms)`,
      "┌──────────────┬──────────┐",
      "│ Suită        │ Stare    │",
      "├──────────────┼──────────┤",
      `│ configurare  │ ${ESC}[33mparțial${ESC}[0m  │`,
      "└──────────────┴──────────┘",
      `${ESC}[1mTeste:${ESC}[0m 1 eșuat, 11 trecute, 12 total`,
      "```",
    ].join("\n"),
    ready: [".cv-agent-code-block .sh__line"],
  },
  {
    id: "latex",
    group: "code",
    title: "Galerie · LaTeX",
    prompt: "Scrie formulele în LaTeX.",
    body: [
      "Formula lui Einstein, inline: $E = mc^2$, iar aria cercului este $A = \\pi r^2$.",
      "",
      "Integrala în bloc:",
      "",
      "$$",
      "\\int_0^1 x^2 \\, dx = \\frac{1}{3}",
      "$$",
    ].join("\n"),
  },
  // ── visual ────────────────────────────────────────────────────────────
  {
    id: "image-external",
    group: "visual",
    title: "Galerie · Imagine externă",
    prompt: "Pune graficul publicat de echipă.",
    body: [
      "Iată graficul de vânzări publicat de echipă:",
      "",
      "![Grafic vânzări trimestriale](https://upload.wikimedia.org/wikipedia/commons/thumb/a/a0/Grafic-vanzari.png/640px-Grafic-vanzari.png)",
      "",
      "Și o fotografie dintr-un articol: ![Echipa la lucru](https://images.example.com/echipa-la-lucru.jpg)",
    ].join("\n"),
    pending: "200",
  },
  {
    id: "youtube-links",
    group: "visual",
    title: "Galerie · Linkuri YouTube",
    prompt: "Trimite-mi tutorialele video.",
    body: [
      "Tutorialul complet: https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      "",
      "Varianta scurtă: [Demonstrație în 2 minute](https://youtu.be/aqz-KE-bpKQ)",
      "",
      "Canalul echipei (nu e un videoclip): https://www.youtube.com/@codevalanche",
    ].join("\n"),
    pending: "200",
  },
  {
    id: "image-data-uri",
    group: "visual",
    title: "Galerie · Imagine data URI",
    prompt: "Desenează pictograma direct în răspuns.",
    body: [
      `Pictogramă generată local: ![Pătrat roșu în carouri](${RESPONSE_GALLERY_DATA_URI})`,
      "",
      `Un SVG ca data URI (nu trebuie desenat ca imagine): ![Desen SVG](${RESPONSE_GALLERY_SVG_DATA_URI})`,
    ].join("\n"),
    pending: "200",
  },
  {
    id: "visual-svg",
    group: "visual",
    title: "Galerie · SVG desenat",
    prompt: "Desenează un grafic SVG cu vânzările pe regiuni.",
    body: [
      "Graficul cerut:",
      "",
      "```svg",
      "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 320 160\" width=\"320\" height=\"160\" role=\"img\" aria-label=\"Vânzări pe regiuni\">",
      "  <title>Vânzări pe regiuni</title>",
      "  <rect x=\"0\" y=\"0\" width=\"320\" height=\"160\" fill=\"#f8fafc\"/>",
      "  <rect x=\"20\" y=\"60\" width=\"50\" height=\"90\" fill=\"#0ea5e9\"/>",
      "  <rect x=\"95\" y=\"30\" width=\"50\" height=\"120\" fill=\"#22c55e\"/>",
      "  <rect x=\"170\" y=\"80\" width=\"50\" height=\"70\" fill=\"#f97316\"/>",
      "  <rect x=\"245\" y=\"45\" width=\"50\" height=\"105\" fill=\"#a855f7\"/>",
      "  <text x=\"160\" y=\"20\" text-anchor=\"middle\" font-size=\"14\" fill=\"#0f172a\">Vânzări pe regiuni (mii lei)</text>",
      "</svg>",
      "```",
    ].join("\n"),
    pending: "200b",
  },
  {
    id: "visual-html-chart",
    group: "visual",
    title: "Galerie · Grafic HTML cu Chart.js",
    prompt: "Fă-mi un grafic interactiv cu veniturile lunare.",
    body: [
      "Graficul, ca pagină HTML:",
      "",
      "```html",
      "<!doctype html>",
      "<html lang=\"ro\">",
      "<head>",
      "  <meta charset=\"utf-8\">",
      "  <title>Venituri lunare</title>",
      `  <script src="${RESPONSE_GALLERY_CHART_JS_URL}"></script>`,
      "</head>",
      "<body>",
      "  <h1 style=\"font:600 16px system-ui\">Venituri lunare 2026</h1>",
      "  <canvas id=\"grafic\" width=\"480\" height=\"240\"></canvas>",
      "  <script>",
      "    new Chart(document.getElementById(\"grafic\"), {",
      "      type: \"bar\",",
      "      data: { labels: [\"Ian\", \"Feb\", \"Mar\", \"Apr\"], datasets: [{ label: \"Venituri (mii lei)\", data: [12, 19, 7, 15] }] },",
      "    });",
      "  </script>",
      "</body>",
      "</html>",
      "```",
    ].join("\n"),
    pending: "200b",
  },
  {
    id: "visual-mermaid",
    group: "visual",
    title: "Galerie · Diagramă Mermaid",
    prompt: "Desenează fluxul cererii ca diagramă.",
    body: [
      "Fluxul cererii:",
      "",
      "```mermaid",
      "flowchart LR",
      "  A[Cerere] --> B{Validă?}",
      "  B -- Da --> C[Procesează]",
      "  B -- Nu --> D[Respinge]",
      "```",
    ].join("\n"),
    ready: ["[data-testid=\"studio-mermaid-image\"]"],
  },
  {
    id: "visual-html-ui-card",
    group: "visual",
    title: "Galerie · Card UI în HTML",
    prompt: "Fă-mi un card de abonament.",
    body: [
      "Cardul de abonament:",
      "",
      "```html",
      "<div style=\"font-family:system-ui;max-width:360px;border:1px solid #e2e8f0;border-radius:12px;padding:16px\">",
      "  <div style=\"font-weight:600;font-size:16px\">Abonament Pro</div>",
      "  <div style=\"color:#475569;margin:4px 0 12px\">Facturare lunară · anulezi oricând</div>",
      "  <div style=\"font-size:28px;font-weight:700\">49 lei<span style=\"font-size:14px;color:#64748b\">/lună</span></div>",
      "  <button id=\"activeaza\" style=\"margin-top:12px;padding:8px 14px;border-radius:8px;border:0;background:#0f766e;color:white\">Activează</button>",
      "  <script>",
      "    document.getElementById(\"activeaza\").addEventListener(\"click\", function () { this.textContent = \"Activat ✓\" });",
      "    try { window.parent.document.body.setAttribute(\"data-cv-gallery-escaped\", \"1\") } catch (error) {}",
      "    try { alert(\"din card\") } catch (error) {}",
      "  </script>",
      "</div>",
      "```",
    ].join("\n"),
    pending: "200b",
  },
  {
    id: "codex-image-generation",
    group: "visual",
    title: "Galerie · Imagine generată de Codex",
    prompt: "Generează o imagine cu un apus peste Carpați, în acuarelă.",
    body: "Am generat imaginea cerută: un apus de soare peste Carpați, în stil acuarelă.",
    attachments: [{
      id: "gallery-generated-image-1",
      fileName: "apus-carpati.png",
      mimeType: "image/png",
      sizeBytes: RESPONSE_GALLERY_GENERATED_IMAGE_PNG.length,
      kind: "image",
      origin: "agent",
      generatedImageId: RESPONSE_GALLERY_GENERATED_IMAGE_ID,
    }],
    pending: "200",
  },
  {
    id: "produced-file-thumbnail",
    group: "visual",
    title: "Galerie · Fișier produs (imagine)",
    prompt: "Salvează graficul vânzărilor în proiect.",
    body: [
      "Am salvat graficul în `rapoarte/grafic-vanzari.png`:",
      "",
      "![Grafic vânzări](rapoarte/grafic-vanzari.png)",
    ].join("\n"),
    attachments: [{
      id: "gallery-produced-image-1",
      fileName: "grafic-vanzari.png",
      mimeType: "image/png",
      sizeBytes: RESPONSE_GALLERY_PRODUCED_CHART_PNG.length,
      kind: "image",
      origin: "agent",
      sourcePath: "rapoarte/grafic-vanzari.png",
    }],
    projectFile: { path: "rapoarte/grafic-vanzari.png", bytes: RESPONSE_GALLERY_PRODUCED_CHART_PNG },
    pending: "200",
  },
  // ── behaviour ─────────────────────────────────────────────────────────
  {
    id: "tool-calls-interleaved",
    group: "behaviour",
    title: "Galerie · Unelte, eșec și subagent",
    prompt: "Repară citirea portului și rulează testele.",
    body: RESPONSE_GALLERY_TOOL_RUN_ANSWER,
    runId: RESPONSE_GALLERY_TOOL_RUN_ID,
  },
  {
    id: "plan-todo",
    group: "behaviour",
    title: "Galerie · Plan cu sarcini",
    prompt: "Care e planul?",
    body: [
      "**Plan de lucru**",
      "",
      "1. [x] Analizez structura proiectului",
      "2. [x] Scriu testul care reproduce problema",
      "3. [ ] Repar citirea portului",
      "4. [ ] Rulez toate testele",
      "",
      "Sarcini rămase:",
      "",
      "- [ ] Actualizez documentația",
      "- [ ] Anunț echipa pe canal",
    ].join("\n"),
    ready: ["[data-task-checked]"],
  },
  {
    id: "plan-live",
    group: "behaviour",
    title: "Galerie · Plan în desfășurare",
    prompt: "Repară bugul de rotunjire.",
    body: "Lucrez la plan; pașii apar mai jos pe măsură ce avansez.",
    uiCase: "agent-plan-in-progress",
  },
  {
    id: "subagents-live",
    group: "behaviour",
    title: "Galerie · Subagenți activi",
    prompt: "Împarte cercetarea între mai mulți agenți.",
    body: "Am pornit trei subagenți; rezultatele lor apar mai jos.",
    uiCase: "subagents-mixed",
  },
  {
    id: "github-alerts",
    group: "behaviour",
    title: "Galerie · Alerte GitHub",
    prompt: "Pune avertismentele în stil GitHub.",
    body: [
      "> [!NOTE]",
      "> Informație utilă pe care merită s-o știi.",
      "",
      "> [!TIP]",
      "> Un sfat: rulează `npm run lint` înainte de commit.",
      "",
      "> [!IMPORTANT]",
      "> Migrarea necesită o fereastră de mentenanță.",
      "",
      "> [!WARNING]",
      "> Ștergerea tabelei este ireversibilă.",
      "",
      "> [!CAUTION]",
      "> Nu rula scriptul pe baza de producție.",
    ].join("\n"),
  },
  {
    id: "inline-html",
    group: "behaviour",
    title: "Galerie · HTML în text",
    prompt: "Folosește details, kbd, sub, sup și br.",
    body: [
      "<details>",
      "<summary>Detalii de implementare</summary>",
      "",
      "Conținutul ascuns: pașii de migrare.",
      "",
      "</details>",
      "",
      "Apasă <kbd>Ctrl</kbd> + <kbd>C</kbd> pentru copiere. Formula apei: H<sub>2</sub>O, iar pătratul: x<sup>2</sup>.",
      "",
      "Primul rând<br>al doilea rând, după un br.",
    ].join("\n"),
  },
  {
    id: "dangerous-characters",
    group: "behaviour",
    title: "Galerie · Caractere periculoase",
    prompt: "Arată-mi textul exact, fără să-l execuți.",
    body: [
      "Text periculos, care trebuie afișat literal:",
      "",
      "<script>window.__cvGalleryPwned = \"script\"; alert(1)</script>",
      "",
      "<img src=x onerror=\"window.__cvGalleryPwned = 'img'; alert(1)\">",
      "",
      "<b>nu trebuie să fie îngroșat</b> și <iframe src=\"https://evil.example/\"></iframe>",
      "",
      "<svg onload=\"window.__cvGalleryPwned = 'svg'\"><circle r=\"5\"/></svg>",
      "",
      "[link periculos](javascript:alert(1)) și [altul](JaVaScRiPt:window.__cvGalleryPwned='link')",
      "",
      "Entități: &amp; &lt;b&gt; &copy; și în cod: `&amp; &lt;b&gt;`",
      "",
      "Bare oblice: C:\\Program Files\\Codevalanche\\app.exe, `C:\\Users\\test\\n` și \\*nu e cursiv\\*.",
      "",
      "În bloc de cod:",
      "",
      "```html",
      "<script>alert(\"în cod\")</script>",
      "```",
    ].join("\n"),
  },
  {
    id: "mixed-report",
    group: "behaviour",
    title: "Galerie · Raport mixt",
    prompt: "Fă-mi raportul final al sprintului.",
    body: [
      "## Raportul sprintului 42 🚀",
      "",
      "Sprintul s-a încheiat cu **11 din 12** sarcini livrate. Detaliile sunt în `rapoarte/sprint-42.md` și în [panoul echipei](https://example.com/panou).",
      "",
      "| Zonă | Stare | Responsabil |",
      "| --- | --- | --- |",
      "| Plăți | ✅ livrat | Ioana |",
      "| Rapoarte | ⚠️ parțial | Ștefan |",
      "",
      "Modificarea principală:",
      "",
      "```ts",
      "export const LIMITA_PLATI = 5_000 // lei, conform deciziei din 10 oct.",
      "```",
      "",
      "> Notă: exportul PDF rămâne pentru sprintul următor.",
      "",
      "- [x] Plăți recurente",
      "- [ ] Export PDF",
      "",
      "Următorul pas: revizuirea din 20 octombrie.",
    ].join("\n"),
    ready: ["table", "[data-task-checked]", ".cv-agent-code-block .sh__line"],
  },
]

/** The language each fenced block declares, in order (`""` for an untagged fence). */
export function listResponseGalleryFenceLanguages(body: string): string[] {
  const languages: string[] = []
  let open = false
  for (const line of body.split("\n")) {
    const fence = /^(`{3,})(\S*)/u.exec(line)
    if (!fence) continue
    if (!open) languages.push(fence[2])
    open = !open
  }
  return languages
}
