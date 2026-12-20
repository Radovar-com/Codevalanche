## docker-compose.yml

```yaml
services:
  web:
    build: .
    ports:
      - "8000:8000"
    env_file:
      - .env
    depends_on:
      db:
        condition: service_healthy
      cache:
        condition: service_started
    restart: unless-stopped

  db:
    image: postgres:16-alpine
    environment:
      POSTGRES_USER: ${POSTGRES_USER}
      POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}
      POSTGRES_DB: ${POSTGRES_DB}
    volumes:
      - pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]
      interval: 5s
      timeout: 3s
      retries: 10
    restart: unless-stopped

  cache:
    image: redis:7-alpine
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - redisdata:/data
    restart: unless-stopped

volumes:
  pgdata:
  redisdata:
```

## .env

```dotenv
# Web app
APP_ENV=development
APP_PORT=8000
SECRET_KEY=change-me-to-a-long-random-string

# Postgres
POSTGRES_USER=app
POSTGRES_PASSWORD=app_password
POSTGRES_DB=app_db
POSTGRES_HOST=db
POSTGRES_PORT=5432
DATABASE_URL=postgresql://app:app_password@db:5432/app_db

# Redis
REDIS_HOST=cache
REDIS_PORT=6379
REDIS_URL=redis://cache:6379/0
```

## settings.json

```json
{
  "app": {
    "env": "development",
    "port": 8000,
    "secretKey": "change-me-to-a-long-random-string"
  },
  "postgres": {
    "user": "app",
    "password": "app_password",
    "database": "app_db",
    "host": "db",
    "port": 5432,
    "url": "postgresql://app:app_password@db:5432/app_db"
  },
  "redis": {
    "host": "cache",
    "port": 6379,
    "url": "redis://cache:6379/0"
  }
}
```

## Services

| Service | Image / Source | Port | Purpose | Persistence |
|---------|----------------|------|---------|-------------|
| `web`   | Built from local `Dockerfile` | 8000 (published to host) | Runs the application; reads config from `.env` and starts once Postgres passes its healthcheck | None (stateless) |
| `db`    | `postgres:16-alpine` | 5432 (internal only) | Primary relational database; `pg_isready` healthcheck gates `web` startup | `pgdata` volume |
| `cache` | `redis:7-alpine` | 6379 (internal only) | In-memory cache, session store, or job queue; AOF enabled for durability | `redisdata` volume |

**Notes:**
- Inside the Compose network, services reach each other by service name (`db`, `cache`), which is why the hosts are set that way rather than `localhost`.
- Compose substitutes `${...}` values in `docker-compose.yml` from a `.env` file in the same directory automatically. `env_file` also passes those variables into the `web` container.
- Before using this outside local development, replace the placeholder secrets and keep `.env` and `settings.json` out of version control.
