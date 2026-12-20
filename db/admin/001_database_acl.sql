-- Fence the new database before opening it to its migration owner.
-- Pure SQL: execute as the same direct superuser, still connected to postgres.
REVOKE CONNECT, CREATE, TEMPORARY ON DATABASE creator_accounts FROM PUBLIC;
GRANT CONNECT ON DATABASE creator_accounts TO creator_owner;
ALTER DATABASE creator_accounts ALLOW_CONNECTIONS true;
