# Optional error reports

With consent, the desktop submits batches of predefined error categories.
The page, native route and service each validate the payload. The report table
has no columns for user text, account IDs, installation IDs or IP addresses.
Usage statistics and user feedback follow separate paths. See
[the privacy policy](../../PRIVACY.md) for the differences.

Use a separate test environment. A project URL such as
`https://project.example.invalid` is illustrative. The server reads its own
credentials from its environment. Never place privileged credentials in client
configuration or commit them to source control.

The migration defines a 90-day age threshold. It schedules a daily purge when
pg_cron is installed. The function also tries a purge on about one in a hundred
accepted batches. Verify retention separately for each deployment.
