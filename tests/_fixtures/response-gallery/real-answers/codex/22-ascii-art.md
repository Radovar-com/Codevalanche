```text
┌─────────────────────────────────────┐
│  1. Presentation Tier               │
│  Browser / Web UI                   │
└──────────────────┬──────────────────┘
                   │ HTTPS requests / responses
                   ▼
┌─────────────────────────────────────┐
│  2. Application Tier                │
│  API · Authentication · Business    │
│  Logic                              │
└──────────────────┬──────────────────┘
                   │ SQL queries / results
                   ▼
┌─────────────────────────────────────┐
│  3. Data Tier                       │
│  Database · Persistent Storage      │
└─────────────────────────────────────┘
```

```text
web-app/
├── frontend/                 # Presentation tier
│   ├── public/
│   └── src/
│       ├── components/
│       ├── pages/
│       └── api/
├── backend/                  # Application tier
│   └── src/
│       ├── routes/
│       ├── middleware/
│       ├── services/
│       └── repositories/
├── database/                 # Data tier
│   ├── migrations/
│   └── seeds/
└── README.md
```

**Legend:** Presentation renders the UI. Application handles requests and business rules. Data stores persistent records. Arrows show communication between adjacent tiers; responses return along the same paths.