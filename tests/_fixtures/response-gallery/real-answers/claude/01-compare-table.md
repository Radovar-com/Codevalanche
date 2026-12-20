| Aspect | PostgreSQL | MySQL | SQLite | Weight for small SaaS (1–5) |
|---|---|---|---|---:|
| **Licence** | PostgreSQL Licence (permissive, BSD-like) | GPLv2 Community Edition, commercial licence from Oracle | Public domain | 2 |
| **Concurrency** | `MVCC` with row-level locking; many concurrent writers | `InnoDB` `MVCC` with row-level locking; many concurrent writers | One writer at a time; `WAL` mode allows concurrent readers | 5 |
| **JSON support** | `JSONB` binary type, `GIN` indexes, `jsonpath` queries | `JSON` type, `JSON_TABLE`, indexing through generated columns | `json_extract` and the other `json_*` functions; `JSONB` storage since 3.45 | 4 |
| **Replication** | Built-in streaming and `logical replication` | Built-in `binlog` replication and `Group Replication` | None built in; needs external tools like `Litestream` or `LiteFS` | 3 |
| **Hosting** | RDS, Cloud SQL, Azure, Supabase, Neon | RDS, Cloud SQL, Azure, PlanetScale | Embedded in the app process; edge options like Turso and Cloudflare D1 | 4 |
| **Cost** | Free to self-host; managed plans have free tiers, then roughly $15–$50/month | Free to self-host; managed pricing similar to PostgreSQL | Free; you pay only for app storage or edge service usage | 4 |
| **Extensibility** | Rich extensions: `PostGIS`, `pgvector`, `pg_trgm` | Fewer extensions; plugin model is limited | `loadable extensions`, mostly small ones | 3 |
| **Best for** | General-purpose SaaS that will grow, mixed relational and JSON data | Read-heavy web apps and teams with existing MySQL experience | Prototypes, single-server apps, local-first and edge apps | 5 |

**Verdict: choose PostgreSQL by default for a small SaaS. It has the strongest JSON support, extensions and replication, and it has free managed tiers. Pick SQLite only if you run on a single server or at the edge with modest write volume, and pick MySQL if your team or stack already uses it.**
