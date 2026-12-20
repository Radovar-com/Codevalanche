# Servicii conectate — machetă statică

[Deschide variantele](index.html) · [Raport, surse și plan](../../../audit/ASTRA-65.md)

Aceste pagini nu conectează servicii. Sunt stări ilustrative pentru review, cu câmpuri goale, fără JavaScript în browser sau stocare. Nu introduceți tokenuri reale. „Confirmă” navighează la o stare de exemplu; nu execută SQL, editări sau publicări. Linkurile rezultatelor deschid documentația oficială, fără rezultate inventate.

- Patru servicii propuse, plus Lovable ca exemplu al contractului A existent.
- B: Supabase și Notion au tokenuri și contexte distincte.
- C: Vercel și Cloudflare sunt propuneri condiționate de custodia criptată și controlul execuției; login-ul CLI nu garantează aceste lucruri.
- 17 limbi, ambele teme; en/ro/ar au capturi în raport.
- Numai controalele existente Button și Input; clase și teme importate din sursa aplicației, fără modificarea ei.
- Nicio rută de produs, dependență nouă sau serviciu nou găzduit.

## Regenerare

Node 24.18.1 / npm 11.16.0, dependențele clonei instalate. Din rădăcina repository-ului:

```sh
python docs/mockups/servicii-conectate/copy.py
node docs/mockups/servicii-conectate/build.mjs
```

`copy.py` este sursa textelor, `copy.json` este catalogul generat pentru randare și review. Generatorul importă componentele reale, generează HTML fără JavaScript și compilează CSS-ul cu dependențele existente. `layout.css` deține numai compoziția machetei. `manifest.json` înregistrează limbile, paginile și hashurile surselor comune.

Pentru capturi, porniți local serverul static într-un terminal:

```sh
python -m http.server 8765 --bind localhost --directory docs/mockups/servicii-conectate
```

În alt terminal:

```sh
npx playwright install chromium
node docs/mockups/servicii-conectate/capture.mjs
```

Serverul este numai instrumentul local de review al fișierelor statice, nu un server MCP sau infrastructură de produs. Capturile includ tot storyboard-ul, Setări și chatul în en/ro/ar, ambele teme. Scriptul verifică și toate celelalte limbi la viewport desktop 1440×1000. Verificarea Axe nu înlocuiește review-ul vizual, cititorul de ecran și validarea lingvistică.

## Revalidarea datelor publice

```sh
python -B tests/astra65/collect-public-evidence.py
node --test tests/astra65/public-services.test.mjs
python -B -m unittest discover -s tests/astra65 -p 'test_*.py'
```

Colectorul face numai GET-uri publice, păstrează documentele JSON de metadate, extrase limitate de documentație și hashuri; nu înregistrează clienți, nu autentifică și nu rulează tools. Nu este cod de produs. Testele sunt asupra observațiilor din 2026-10-26; după o recolectare în altă zi se revizuiesc data, concluziile și așteptările, nu se actualizează automat verdictele din aplicație.

Arhivele npm inspectate sunt versiuni exacte în `public-packages.json`. Au fost descărcate cu `npm pack <nume>@<versiune> --ignore-scripts`, citite ca arhive fără execuție sau extragere în produs. Se pot reverifica după URL-ul de tarball, integrity SHA-512, SHA-256 și entry-ul consemnat. Nu se instalează aceste pachete în dependențele Creator.
