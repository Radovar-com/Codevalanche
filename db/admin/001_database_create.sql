-- Codevalanche accounts database creation.
-- Pure SQL, intentionally one statement: CREATE DATABASE cannot share a query
-- transaction with other statements when executed through node-postgres.
CREATE DATABASE creator_accounts
  WITH OWNER = creator_owner
       TEMPLATE = template0
       ENCODING = 'UTF8'
       ALLOW_CONNECTIONS = false;
