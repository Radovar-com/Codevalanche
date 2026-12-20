## Architecture

```
                         ┌──────────────────────┐
                         │       Clients        │
                         │  Browser / Mobile    │
                         └──────────┬───────────┘
                                    │ HTTPS
                                    ▼
                         ┌──────────────────────┐
                         │    Load Balancer     │
                         │   (TLS termination)  │
                         └──────────┬───────────┘
                                    │
╔═══════════════════════════════════╪═══════════════════════════════════╗
║ TIER 1 · PRESENTATION             │                                   ║
║                  ┌────────────────┴────────────────┐                  ║
║                  ▼                                 ▼                  ║
║        ┌──────────────────┐              ┌──────────────────┐         ║
║        │   Web Server 1   │              │   Web Server 2   │         ║
║        │ static + SPA/SSR │              │ static + SPA/SSR │         ║
║        └────────┬─────────┘              └────────┬─────────┘         ║
╚═════════════════╪═════════════════════════════════╪═══════════════════╝
                  │          REST / JSON            │
╔═════════════════╪═════════════════════════════════╪═══════════════════╗
║ TIER 2 · APPLICATION                              │                   ║
║                  └────────────────┬───────────────┘                   ║
║                                   ▼                                   ║
║        ┌──────────────────────────────────────────────────┐           ║
║        │                  API Service                     │           ║
║        │  ┌────────────┐  ┌────────────┐  ┌────────────┐  │           ║
║        │  │    Auth    │  │  Business  │  │ Validation │  │           ║
║        │  │ Middleware │─▶│   Logic    │◀─│   Layer    │  │           ║
║        │  └────────────┘  └─────┬──────┘  └────────────┘  │           ║
║        └────────────────────────┼─────────────────────────┘           ║
║                    ┌────────────┴────────────┐                        ║
║                    ▼                         ▼                        ║
║          ┌──────────────────┐      ┌──────────────────┐               ║
║          │   Cache (Redis)  │      │  Message Queue   │──▶ Workers    ║
║          └──────────────────┘      └──────────────────┘               ║
╚═══════════════════════════════════╪═══════════════════════════════════╝
                                    │ SQL (connection pool)
╔═══════════════════════════════════╪═══════════════════════════════════╗
║ TIER 3 · DATA                     ▼                                   ║
║        ┌──────────────────┐  replication  ┌──────────────────┐        ║
║        │  Primary DB (RW) │──────────────▶│  Replica DB (RO) │        ║
║        └────────┬─────────┘               └──────────────────┘        ║
║                 │ nightly                                             ║
║                 ▼                                                     ║
║        ┌──────────────────┐                                           ║
║        │  Backup Storage  │                                           ║
║        └──────────────────┘                                           ║
╚═══════════════════════════════════════════════════════════════════════╝
```

## Project Layout

```
three-tier-app/
├── frontend/
│   ├── public/
│   │   ├── favicon.ico
│   │   └── index.html
│   ├── src/
│   │   ├── components/
│   │   │   ├── Header.tsx
│   │   │   └── LoginForm.tsx
│   │   ├── pages/
│   │   │   ├── Dashboard.tsx
│   │   │   └── Home.tsx
│   │   ├── services/
│   │   │   └── api.ts
│   │   └── main.tsx
│   ├── Dockerfile
│   └── package.json
├── backend/
│   ├── src/
│   │   ├── controllers/
│   │   │   ├── authController.ts
│   │   │   └── userController.ts
│   │   ├── middleware/
│   │   │   ├── auth.ts
│   │   │   └── validate.ts
│   │   ├── models/
│   │   │   └── user.ts
│   │   ├── routes/
│   │   │   └── index.ts
│   │   ├── services/
│   │   │   ├── cache.ts
│   │   │   └── userService.ts
│   │   └── server.ts
│   ├── tests/
│   │   └── user.test.ts
│   ├── Dockerfile
│   └── package.json
├── database/
│   ├── migrations/
│   │   ├── 001_create_users.sql
│   │   └── 002_add_indexes.sql
│   └── seeds/
│       └── dev_data.sql
├── infra/
│   ├── nginx.conf
│   └── docker-compose.yml
├── .env.example
└── README.md

18 directories, 30 files
```

## Legend

| Symbol | Meaning |
|---|---|
| `┌─┐ └─┘` | Component or service |
| `╔═╗ ╚═╝` | Tier boundary |
| `▼ ▶ ◀` | Direction of request or data flow |
| `│ ─` | Connection between components |
| **Tier 1 · Presentation** | UI served to clients (`frontend/`) |
| **Tier 2 · Application** | API, business rules, auth, caching (`backend/`) |
| **Tier 3 · Data** | Persistent storage, replication, backups (`database/`) |
