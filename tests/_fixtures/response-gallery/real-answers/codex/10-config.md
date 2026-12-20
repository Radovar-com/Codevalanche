This example assumes your web app has a `Dockerfile`, listens on port `8000`, and reads the environment variables below. Credentials are for local development.

**docker-compose.yml**

```yaml
services:
  web:
    build: .
    ports:
      - "8000:8000"
    environment:
      APP_ENV: development
      PORT: "8000"
      DATABASE_URL: postgresql://app:devpassword@postgres:5432/appdb
      REDIS_URL: redis://redis:6379/0
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy

  postgres:
    image: postgres:17
    environment:
      POSTGRES_USER: app
      POSTGRES_PASSWORD: devpassword
      POSTGRES_DB: appdb
    volumes:
      - postgres_data:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U app -d appdb"]
      interval: 5s
      timeout: 3s
      retries: 10

  redis:
    image: redis:7
    command: ["redis-server", "--appendonly", "yes"]
    volumes:
      - redis_data:/data
    healthcheck:
      test: ["CMD", "redis-cli", "ping"]
      interval: 5s
      timeout: 3s
      retries: 10

volumes:
  postgres_data:
  redis_data:
```

**.env**

```dotenv
APP_ENV=development
PORT=8000
DATABASE_URL=postgresql://app:devpassword@postgres:5432/appdb
REDIS_URL=redis://redis:6379/0

POSTGRES_USER=app
POSTGRES_PASSWORD=devpassword
POSTGRES_DB=appdb
```

**settings.json**

```json
{
  "APP_ENV": "development",
  "PORT": "8000",
  "DATABASE_URL": "postgresql://app:devpassword@postgres:5432/appdb",
  "REDIS_URL": "redis://redis:6379/0",
  "POSTGRES_USER": "app",
  "POSTGRES_PASSWORD": "devpassword",
  "POSTGRES_DB": "appdb"
}
```

The `.env` and JSON blocks represent the same configuration values. The Compose example defines them inline; using either external file requires wiring it into Compose or your application. The hostnames `postgres` and `redis` resolve inside the Compose network.

| Service | Purpose |
|---|---|
| `web` | Builds your application, exposes port `8000`, and waits for both dependencies to become healthy. |
| `postgres` | Stores relational data in a persistent named volume. |
| `redis` | Provides caching or queue storage, with append-only persistence in a named volume. |