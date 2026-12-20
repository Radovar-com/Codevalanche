/**
 * PostgreSQL 16 semantic fingerprint for the public Codevalanche Accounts schema.
 *
 * This intentionally excludes ACLs and the migration ledger: both have their
 * own exact allowlist/checksum checks. It covers the object semantics that ACL
 * checks cannot see (columns/defaults, constraints, indexes, RLS expressions,
 * trigger definitions, and protected routine bodies/settings).
 *
 * Keep the catalog query byte-for-byte equivalent to the query embedded in
 * db/admin/003_roles_finalize.sql. The expected digest is generated only from a
 * fresh 001 -> 0001..0004 -> 003 PostgreSQL 16 cluster.
 */
export const CODEVALANCHE_ACCOUNTS_EXPECTED_SCHEMA_FINGERPRINT =
  "edf59ba6bfcb78a010da2d7c562b1a85bfbe2033847a97f90bf77b1555d68fb9"

export const CODEVALANCHE_ACCOUNTS_SCHEMA_FINGERPRINT_SQL = `
WITH public_relations AS (
  SELECT relation.oid,
         namespace.nspname,
         relation.relname,
         relation.relkind,
         relation.relowner,
         relation.relrowsecurity,
         relation.relforcerowsecurity,
         relation.relreplident,
         relation.relpersistence
  FROM pg_catalog.pg_class relation
  JOIN pg_catalog.pg_namespace namespace
    ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND relation.relkind IN ('r', 'p', 'S')
),
manifest(kind, identity, payload) AS (
  SELECT
    'relation'::text,
    pg_catalog.format('%I.%I', relation.nspname, relation.relname),
    pg_catalog.jsonb_build_object(
      'kind', relation.relkind::text,
      'owner', owner_role.rolname,
      'persistence', relation.relpersistence::text,
      'replica_identity', relation.relreplident::text,
      'rls_enabled', relation.relrowsecurity,
      'rls_forced', relation.relforcerowsecurity
    )
  FROM public_relations relation
  JOIN pg_catalog.pg_roles owner_role
    ON owner_role.oid = relation.relowner

  UNION ALL

  SELECT
    'column',
    pg_catalog.format(
      '%I.%I.%s',
      relation.nspname,
      relation.relname,
      attribute.attnum
    ),
    pg_catalog.jsonb_build_object(
      'name', attribute.attname,
      'type', pg_catalog.format_type(attribute.atttypid, attribute.atttypmod),
      'not_null', attribute.attnotnull,
      'identity', attribute.attidentity::text,
      'generated', attribute.attgenerated::text,
      'collation', CASE
        WHEN attribute.attcollation = 0 THEN NULL
        ELSE pg_catalog.format(
          '%I.%I',
          collation_namespace.nspname,
          collation_row.collname
        )
      END,
      'storage', attribute.attstorage::text,
      'compression', attribute.attcompression::text,
      'default', pg_catalog.pg_get_expr(
        attribute_default.adbin,
        attribute_default.adrelid,
        false
      )
    )
  FROM public_relations relation
  JOIN pg_catalog.pg_attribute attribute
    ON attribute.attrelid = relation.oid
   AND attribute.attnum > 0
   AND NOT attribute.attisdropped
  LEFT JOIN pg_catalog.pg_attrdef attribute_default
    ON attribute_default.adrelid = attribute.attrelid
   AND attribute_default.adnum = attribute.attnum
  LEFT JOIN pg_catalog.pg_collation collation_row
    ON collation_row.oid = attribute.attcollation
  LEFT JOIN pg_catalog.pg_namespace collation_namespace
    ON collation_namespace.oid = collation_row.collnamespace
  WHERE relation.relkind IN ('r', 'p')

  UNION ALL

  SELECT
    'sequence',
    pg_catalog.format('%I.%I', relation.nspname, relation.relname),
    pg_catalog.jsonb_build_object(
      'type', pg_catalog.format_type(sequence_row.seqtypid, -1),
      'start', sequence_row.seqstart,
      'increment', sequence_row.seqincrement,
      'minimum', sequence_row.seqmin,
      'maximum', sequence_row.seqmax,
      'cache', sequence_row.seqcache,
      'cycle', sequence_row.seqcycle
    )
  FROM public_relations relation
  JOIN pg_catalog.pg_sequence sequence_row
    ON sequence_row.seqrelid = relation.oid

  UNION ALL

  SELECT
    'constraint',
    pg_catalog.format(
      '%I.%I.%I',
      namespace.nspname,
      relation.relname,
      constraint_row.conname
    ),
    pg_catalog.jsonb_build_object(
      'type', constraint_row.contype::text,
      'definition', pg_catalog.pg_get_constraintdef(
        constraint_row.oid,
        false
      ),
      'deferrable', constraint_row.condeferrable,
      'initially_deferred', constraint_row.condeferred,
      'validated', constraint_row.convalidated,
      'no_inherit', constraint_row.connoinherit
    )
  FROM pg_catalog.pg_constraint constraint_row
  JOIN pg_catalog.pg_class relation
    ON relation.oid = constraint_row.conrelid
  JOIN pg_catalog.pg_namespace namespace
    ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'

  UNION ALL

  SELECT
    'index',
    pg_catalog.format('%I.%I', index_namespace.nspname, index_relation.relname),
    pg_catalog.jsonb_build_object(
      'table', pg_catalog.format(
        '%I.%I',
        table_namespace.nspname,
        table_relation.relname
      ),
      'owner', owner_role.rolname,
      'definition', pg_catalog.pg_get_indexdef(index_row.indexrelid, 0, false),
      'unique', index_row.indisunique,
      'primary', index_row.indisprimary,
      'exclusion', index_row.indisexclusion,
      'immediate', index_row.indimmediate,
      'valid', index_row.indisvalid,
      'ready', index_row.indisready,
      'live', index_row.indislive,
      'replica_identity', index_row.indisreplident
    )
  FROM pg_catalog.pg_index index_row
  JOIN pg_catalog.pg_class index_relation
    ON index_relation.oid = index_row.indexrelid
  JOIN pg_catalog.pg_namespace index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  JOIN pg_catalog.pg_class table_relation
    ON table_relation.oid = index_row.indrelid
  JOIN pg_catalog.pg_namespace table_namespace
    ON table_namespace.oid = table_relation.relnamespace
  JOIN pg_catalog.pg_roles owner_role
    ON owner_role.oid = index_relation.relowner
  WHERE table_namespace.nspname = 'public'

  UNION ALL

  SELECT
    'policy',
    pg_catalog.format(
      '%I.%I.%I',
      namespace.nspname,
      relation.relname,
      policy.polname
    ),
    pg_catalog.jsonb_build_object(
      'permissive', policy.polpermissive,
      'command', policy.polcmd::text,
      'roles', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          policy_role.role_name
          ORDER BY policy_role.role_name COLLATE "C"
        )
        FROM (
          SELECT CASE
            WHEN role_id.oid = 0 THEN 'PUBLIC'
            ELSE role_row.rolname
          END AS role_name
          FROM pg_catalog.unnest(policy.polroles) AS role_id(oid)
          LEFT JOIN pg_catalog.pg_roles role_row
            ON role_row.oid = role_id.oid
        ) policy_role
      ), '[]'::jsonb),
      'using', pg_catalog.pg_get_expr(
        policy.polqual,
        policy.polrelid,
        false
      ),
      'with_check', pg_catalog.pg_get_expr(
        policy.polwithcheck,
        policy.polrelid,
        false
      )
    )
  FROM pg_catalog.pg_policy policy
  JOIN pg_catalog.pg_class relation
    ON relation.oid = policy.polrelid
  JOIN pg_catalog.pg_namespace namespace
    ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'

  UNION ALL

  SELECT
    'trigger',
    pg_catalog.format(
      '%I.%I.%I',
      namespace.nspname,
      relation.relname,
      trigger_row.tgname
    ),
    pg_catalog.jsonb_build_object(
      'enabled', trigger_row.tgenabled::text,
      'definition', pg_catalog.pg_get_triggerdef(trigger_row.oid, false)
    )
  FROM pg_catalog.pg_trigger trigger_row
  JOIN pg_catalog.pg_class relation
    ON relation.oid = trigger_row.tgrelid
  JOIN pg_catalog.pg_namespace namespace
    ON namespace.oid = relation.relnamespace
  WHERE namespace.nspname = 'public'
    AND NOT trigger_row.tgisinternal

  UNION ALL

  SELECT
    'function',
    pg_catalog.format(
      '%I.%I(%s)',
      namespace.nspname,
      procedure_row.proname,
      pg_catalog.pg_get_function_identity_arguments(procedure_row.oid)
    ),
    pg_catalog.jsonb_build_object(
      'kind', procedure_row.prokind::text,
      'language', language_row.lanname,
      'arguments', pg_catalog.pg_get_function_arguments(procedure_row.oid),
      'returns', pg_catalog.pg_get_function_result(procedure_row.oid),
      'body', procedure_row.prosrc,
      'definition', pg_catalog.pg_get_functiondef(procedure_row.oid),
      'config', COALESCE((
        SELECT pg_catalog.jsonb_agg(
          setting
          ORDER BY setting COLLATE "C"
        )
        FROM pg_catalog.unnest(procedure_row.proconfig) configured(setting)
      ), '[]'::jsonb),
      'owner', owner_role.rolname,
      'security_definer', procedure_row.prosecdef,
      'volatility', procedure_row.provolatile::text,
      'strict', procedure_row.proisstrict,
      'leakproof', procedure_row.proleakproof,
      'parallel', procedure_row.proparallel::text,
      'cost', procedure_row.procost,
      'rows', procedure_row.prorows
    )
  FROM pg_catalog.pg_proc procedure_row
  JOIN pg_catalog.pg_namespace namespace
    ON namespace.oid = procedure_row.pronamespace
  JOIN pg_catalog.pg_language language_row
    ON language_row.oid = procedure_row.prolang
  JOIN pg_catalog.pg_roles owner_role
    ON owner_role.oid = procedure_row.proowner
  WHERE namespace.nspname = 'public'
    AND procedure_row.prokind IN ('f', 'p')
)
SELECT pg_catalog.encode(
  pg_catalog.sha256(
    pg_catalog.convert_to(
      COALESCE(
        pg_catalog.jsonb_agg(
          pg_catalog.jsonb_build_array(kind, identity, payload)
          ORDER BY
            kind COLLATE "C",
            identity COLLATE "C",
            payload::text COLLATE "C"
        )::text,
        '[]'
      ),
      'UTF8'
    )
  ),
  'hex'
) AS schema_fingerprint
FROM manifest
`.trim()
