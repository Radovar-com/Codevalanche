## CSV

```csv
id,name,category,price,in_stock,tags
1,Wireless Mouse,Electronics,24.99,true,"computer,accessory"
2,"Desk Lamp, LED",Home,39.50,true,"lighting,office"
3,Coffee Grinder,Kitchen,59.00,false,"coffee,appliance"
4,Yoga Mat,Sports,19.95,true,"fitness"
5,Noise-Cancelling Headphones,Electronics,149.00,false,"audio,travel"
6,Ceramic Mug,Kitchen,8.75,true,
```

## JSON

```json
[
  { "id": 1, "name": "Wireless Mouse", "category": "Electronics", "price": 24.99, "in_stock": true, "tags": ["computer", "accessory"] },
  { "id": 2, "name": "Desk Lamp, LED", "category": "Home", "price": 39.50, "in_stock": true, "tags": ["lighting", "office"] },
  { "id": 3, "name": "Coffee Grinder", "category": "Kitchen", "price": 59.00, "in_stock": false, "tags": ["coffee", "appliance"] },
  { "id": 4, "name": "Yoga Mat", "category": "Sports", "price": 19.95, "in_stock": true, "tags": ["fitness"] },
  { "id": 5, "name": "Noise-Cancelling Headphones", "category": "Electronics", "price": 149.00, "in_stock": false, "tags": ["audio", "travel"] },
  { "id": 6, "name": "Ceramic Mug", "category": "Kitchen", "price": 8.75, "in_stock": true, "tags": [] }
]
```

## Markdown table

| ID | Name | Category | Price | In stock | Tags |
|---:|------|----------|------:|:--------:|------|
| 1 | Wireless Mouse | Electronics | $24.99 | ✅ | computer, accessory |
| 2 | Desk Lamp, LED | Home | $39.50 | ✅ | lighting, office |
| 3 | Coffee Grinder | Kitchen | $59.00 | ❌ | coffee, appliance |
| 4 | Yoga Mat | Sports | $19.95 | ✅ | fitness |
| 5 | Noise-Cancelling Headphones | Electronics | $149.00 | ❌ | audio, travel |
| 6 | Ceramic Mug | Kitchen | $8.75 | ✅ | — |

## Differences

| Aspect | CSV | JSON | Markdown table |
|---|---|---|---|
| **Primary purpose** | Data exchange (spreadsheets, databases, bulk imports) | Data exchange between programs and APIs | Human-readable display in docs and READMEs |
| **Data types** | None. Everything is text, so `24.99` and `true` are just strings until a reader interprets them | Native numbers, booleans, strings, `null`, arrays, objects | None. Purely presentational text |
| **Structure** | Flat rows and columns; the header row defines the fields | Nested; each record is self-describing with its own keys | Flat rows and columns, plus an alignment row (`---:`, `:---:`) |
| **Multi-value fields** | Awkward. `tags` must be packed into one quoted string and split later | Natural. `tags` is a real array, and an empty one is `[]` | Shown as plain text; no real list semantics |
| **Escaping** | Commas inside values need quotes (`"Desk Lamp, LED"`) | Strings are always quoted; special characters use `\` escapes | Commas are fine; pipes (`\|`) must be escaped |
| **Verbosity** | Most compact, since field names appear once | Most verbose, since keys repeat for every record | Medium, with padding and separators for readability |
| **Missing values** | Empty field (`,` at the end of row 6), which is ambiguous between "empty" and "unknown" | Explicit: `[]`, `null`, or an omitted key | Any placeholder you choose (`—`), meaningful only to humans |
| **Formatting freedom** | None. Values should stay raw (`24.99`, not `$24.99`) | None. Values should stay raw | Full. Currency symbols, emoji, and column alignment are all fine |
| **Parsing** | Easy but dialect-dependent (delimiters, quoting, line endings vary) | Strict, well-specified grammar with universal library support | Not intended for machine parsing |

**In short:** CSV is the leanest choice for flat, tabular data headed into spreadsheets. JSON keeps types and nesting intact for programs and APIs. A Markdown table is for people reading rendered documentation, and gives up machine fidelity for presentation.
