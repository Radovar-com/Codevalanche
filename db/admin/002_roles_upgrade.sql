-- Codevalanche accounts - intentionally unsupported legacy in-place upgrade guard.
--
-- Databases that ran migrations 0001-0003 used an earlier role/membership
-- model. A role that previously inherited creator_owner could have changed
-- schema structure, planted expressions outside public, retained prepared
-- transactions, or kept cluster-wide sessions alive. Removing today's grants
-- cannot prove that historical database state is trustworthy.
--
-- Codevalanche is still pre-release/local-only, so the secure migration contract is
-- deliberately simple: export any business rows through a reviewed, data-only
-- process, create a fresh database with 001_roles.sql, apply the complete
-- migration chain, run 003_roles_finalize.sql, then import validated data.
--
-- This guard performs no SQL mutation. It exists so an operator following an
-- older runbook gets a deterministic refusal instead of a partially fenced or
-- falsely "repaired" database.

\set ON_ERROR_STOP on
\echo 'ERROR: in-place upgrade of a Codevalanche 0001-0003 database is not supported.'
\echo 'Create a fresh database via 001 -> migrations 0001..0004 -> 003.'
\echo 'Use only a reviewed data-only export/import if legacy local rows must be retained.'
\quit 3
