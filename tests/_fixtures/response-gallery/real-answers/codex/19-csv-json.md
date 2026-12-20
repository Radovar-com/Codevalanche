### CSV

```csv
id,name,price_usd,in_stock
1,Notebook,4.99,true
2,Pen,1.50,true
3,Backpack,39.99,false
4,Water Bottle,14.00,true
5,Desk Lamp,24.95,true
6,Headphones,59.99,false
```

### JSON

```json
[
  {"id": 1, "name": "Notebook", "price_usd": 4.99, "in_stock": true},
  {"id": 2, "name": "Pen", "price_usd": 1.50, "in_stock": true},
  {"id": 3, "name": "Backpack", "price_usd": 39.99, "in_stock": false},
  {"id": 4, "name": "Water Bottle", "price_usd": 14.00, "in_stock": true},
  {"id": 5, "name": "Desk Lamp", "price_usd": 24.95, "in_stock": true},
  {"id": 6, "name": "Headphones", "price_usd": 59.99, "in_stock": false}
]
```

### Markdown table

| id | name | price_usd | in_stock |
|---:|---|---:|---|
| 1 | Notebook | 4.99 | true |
| 2 | Pen | 1.50 | true |
| 3 | Backpack | 39.99 | false |
| 4 | Water Bottle | 14.00 | true |
| 5 | Desk Lamp | 24.95 | true |
| 6 | Headphones | 59.99 | false |

### Differences

- **CSV** is compact and convenient for spreadsheets. Values have no explicit data types; importing software interprets them.
- **JSON** explicitly represents strings, numbers, and booleans. It suits APIs and supports nested structures, but repeats field names.
- **Markdown tables** prioritize readability in documents. They display values clearly but do not encode data types.

All three contain the same six products and values. JSON parsers may display `1.50` as `1.5`, preserving the numeric value but dropping trailing zeros.