# Modele locale — machetă statică (Astra 91)

[Deschide paginile](index.html) · [Inventar, probleme și plan](../../../audit/ASTRA-91.md)

Pagini statice, fără JavaScript: nimic nu se descarcă, nu pornește și nu se șterge. en și ro, temă deschisă și închisă. Construite cu `Button` și `Input` din aplicație, clasele setărilor și tokenurile temei.

Regenerare, din rădăcina repository-ului (Node 24.18.1, dependențele instalate):

```sh
node docs/mockups/modele-locale/build.mjs
node docs/mockups/modele-locale/capture.mjs
```

`copy.json` ține textele, `layout.css` doar așezarea machetei, `audit/ASTRA-91/macheta/` capturile și verificările automate.
