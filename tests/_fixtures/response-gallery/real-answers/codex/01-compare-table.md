| # | Criterion | PostgreSQL | MySQL | SQLite |
|---:|---|---|---|---|
| 1 | Licence | Permissive PostgreSQL Licence | Community edition: `GPLv2`; commercial licensing available | Public domain |
| 2 | Concurrency | `MVCC`, row-level locking; strong multi-user concurrency | `InnoDB` provides `MVCC` and row-level locking | `WAL` allows readers alongside a writer; one writer at a time |
| 3 | JSON support | `JSON`, indexable `JSONB`, rich querying | Native `JSON`, JSON functions; indexing through generated columns | JSON functions and `JSONB`; no dedicated JSON column type |
| 4 | Replication | Built-in streaming and logical replication | Built-in replication and `Group Replication` | No built-in server replication; external solutions available |
| 5 | Hosting | Managed database service or self-hosted server | Managed database service or self-hosted server | Embedded database file; needs persistent storage |
| 6 | Cost | No database licence fee; hosting and operations cost extra | Community edition has no licence fee; hosting and optional commercial offerings cost extra | No licence fee or separate database server; backups and storage still matter |
| 7 | Best for | SaaS with relational data, complex queries, and room to grow | Conventional SaaS, especially with existing MySQL expertise | Prototypes and small, single-instance apps with modest write traffic |
| 8 | Schema changes | Broad transactional `DDL` support | Many `DDL` statements cause implicit commits | Transactional schema changes; limited `ALTER TABLE` support |

**Verdict: PostgreSQL is the strongest default for a small SaaS. Choose MySQL for team familiarity, or SQLite for a simple deployment with low write concurrency.**