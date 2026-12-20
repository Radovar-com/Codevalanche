# Examples of Very Long Content

## 1. A 200-character URL without spaces

https://example.com/api/v2/resources/search?query=very-long-parameter-value&filter=category%3Delectronics%26brand%3Dacme&sort=price_desc&page=42&session=a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6&ref=newsletter

As inline code:

`https://example.com/api/v2/resources/search?query=very-long-parameter-value&filter=category%3Delectronics%26brand%3Dacme&sort=price_desc&page=42&session=a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6&ref=newsletter`

## 2. A very long hexadecimal hash

This is the SHA-512 hash of an empty string, which is 128 hex characters:

`cf83e1357eefb8bdf1542850d66d80007d620e4050b5715dc83f4a921d36ce9ce47d0d13c5d85f2b0ff8318d2877eec2f63b931bd47417a81a538327af927da3e`

## 3. A long file path

`C:\Users\dev\work\projects\frontend\src\components\dashboard\widgets\analytics\charts\TimeSeriesRevenueBreakdownChart.tsx`

POSIX equivalent:

`/home/developer/workspace/organization/monorepo/packages/backend-services/payment-gateway/src/main/java/com/example/payments/processors/international/StripeMultiCurrencySettlementProcessor.java`

## 4. A long single-line command in a code block

```bash
docker run --rm -it --name analytics-worker --network host -e DATABASE_URL="postgresql://admin:s3cr3t@db.internal.example.com:5432/analytics?sslmode=require" -e REDIS_URL="redis://cache.internal.example.com:6379/0" -e LOG_LEVEL=debug -v "$(pwd)/config:/app/config:ro" -v "$(pwd)/data:/app/data" --memory=4g --cpus=2 registry.example.com/team/analytics-worker:v3.14.159-build.2653 --mode=batch --input=/app/data/events-2026-10-13.jsonl --output=/app/data/report.parquet
```

```powershell
Get-ChildItem -Path "C:\Users\dev\Documents" -Recurse -File -Include *.log,*.tmp | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) -and $_.Length -gt 10MB } | Sort-Object Length -Descending | Select-Object FullName, @{Name="SizeMB";Expression={[math]::Round($_.Length / 1MB, 2)}}, LastWriteTime | Export-Csv -Path ".\old-large-files.csv" -NoTypeInformation
```

## 5. A table with 8 columns

| ID | Name | Email | Department | Role | Location | Start Date | Status |
|----|------|-------|------------|------|----------|------------|--------|
| 1001 | Alex Morgan | alex.morgan@example.com | Engineering | Senior Backend Developer | Helsinki, RO | 2021-03-15 | Active |
| 1002 | Sam Rivera | sam.rivera@example.com | Product | Product Manager | Berlin, DE | 2022-07-01 | Active |
| 1003 | Jordan Lee | jordan.lee@example.com | Design | UX Researcher | Remote | 2020-11-23 | On Leave |
| 1004 | Taylor Kim | taylor.kim@example.com | Engineering | DevOps Engineer | Turku, RO | 2023-01-09 | Active |
| 1005 | Casey Novak | casey.novak@example.com | Finance | Financial Analyst | London, UK | 2019-05-30 | Inactive |
| 1006 | Riley Chen | riley.chen@example.com | Support | Customer Success Lead | Toronto, CA | 2024-02-12 | Active |
