-- STAAD Phase 2C.3: READ-ONLY preflight for the disposable Neon project "staad-graph-validation".
--
-- Run as the project's initial owner role (the migration/admin role) BEFORE
-- test_fixtures/0000 and migrations 0001-0008. NOT a migration and never applied:
-- every statement is a SELECT against catalog views or built-in functions. It changes
-- nothing, needs no extension and contains no credentials.
--
-- Recommended: run it inside a read-only session (for example PGOPTIONS set to
-- "-c default_transaction_read_only=on") with psql's ON_ERROR_STOP enabled.
--
-- Every query returns rows of: section | item | observed | expected | status
--   status = OK       matches what the migrations need
--            BLOCKER  the migrations will fail (or the database is not disposable)
--            CHECK    needs a human decision
--            INFO     context only
--
-- Version-dependent catalog columns (PostgreSQL 16 membership options) are read through
-- to_jsonb(row) so the same script runs on any version from 12 up without errors.

-- ---------------------------------------------------------------------------
-- 1. Server version and current database
-- ---------------------------------------------------------------------------
SELECT '1 server' AS section, 'server_version' AS item,
       current_setting('server_version') AS observed, '>= 14 (README); >= 12 hard minimum' AS expected,
       CASE WHEN current_setting('server_version_num')::int >= 140000 THEN 'OK'
            WHEN current_setting('server_version_num')::int >= 120000 THEN 'CHECK'
            ELSE 'BLOCKER' END AS status
UNION ALL
SELECT '1 server', 'version()', version(), 'PostgreSQL build string', 'INFO'
UNION ALL
SELECT '1 server', 'current_database', current_database(), 'the disposable validation database', 'CHECK'
UNION ALL
SELECT '1 server', 'database owner', pg_get_userbyid(d.datdba), 'the migration role (current_user)',
       CASE WHEN pg_get_userbyid(d.datdba) = current_user THEN 'OK' ELSE 'CHECK' END
  FROM pg_database d WHERE d.datname = current_database()
UNION ALL
SELECT '1 server', 'pg_is_in_recovery', pg_is_in_recovery()::text, 'false (primary, not a read replica)',
       CASE WHEN pg_is_in_recovery() THEN 'BLOCKER' ELSE 'OK' END
UNION ALL
SELECT '1 server', 'transaction_read_only', current_setting('transaction_read_only'),
       'on during this preflight; must be off when migrations run', 'INFO'
UNION ALL
SELECT '1 server', 'row_security', current_setting('row_security'), 'on',
       CASE WHEN current_setting('row_security') = 'on' THEN 'OK' ELSE 'CHECK' END;

-- ---------------------------------------------------------------------------
-- 2. Current user and session authorization
-- ---------------------------------------------------------------------------
SELECT '2 identity' AS section, 'current_user' AS item, current_user::text AS observed,
       'the Neon initial owner role' AS expected, 'CHECK' AS status
UNION ALL
SELECT '2 identity', 'session_user', session_user::text, 'same as current_user (no SET ROLE in effect)',
       CASE WHEN session_user = current_user THEN 'OK' ELSE 'CHECK' END
UNION ALL
SELECT '2 identity', 'is_superuser', current_setting('is_superuser'), 'off on Neon (no true superuser)', 'INFO';

-- ---------------------------------------------------------------------------
-- 3. Role attributes of the current role
--    CREATEROLE is required (0007 creates five roles). BYPASSRLS on the admin role is
--    tolerated (admin only) but it means admin queries do not exercise RLS.
-- ---------------------------------------------------------------------------
SELECT '3 attributes' AS section, a.item, a.observed, a.expected, a.status
  FROM pg_roles r,
       LATERAL (VALUES
         ('rolsuper',      r.rolsuper::text,      'false expected on Neon', 'INFO'),
         ('rolcreaterole', r.rolcreaterole::text, 'true',
          CASE WHEN r.rolcreaterole OR r.rolsuper THEN 'OK' ELSE 'BLOCKER' END),
         ('rolbypassrls',  r.rolbypassrls::text,  'admin only; app logins must be false',
          CASE WHEN r.rolbypassrls THEN 'CHECK' ELSE 'OK' END),
         ('rolcreatedb',   r.rolcreatedb::text,   'not needed', 'INFO'),
         ('rolinherit',    r.rolinherit::text,    'true (inherits graph_owner privileges after 0007)',
          CASE WHEN r.rolinherit THEN 'OK' ELSE 'CHECK' END),
         ('rolcanlogin',   r.rolcanlogin::text,   'true', 'INFO')
       ) AS a(item, observed, expected, status)
 WHERE r.rolname = current_user;

-- Roles the current role belongs to, directly or indirectly (e.g. neon_superuser).
-- Attributes such as BYPASSRLS are NOT inherited through membership; this is context.
WITH RECURSIVE m(roleid, depth, path) AS (
  SELECT am.roleid, 1, ARRAY[am.roleid]
    FROM pg_auth_members am JOIN pg_roles me ON me.oid = am.member
   WHERE me.rolname = current_user
  UNION ALL
  SELECT am.roleid, m.depth + 1, m.path || am.roleid
    FROM pg_auth_members am JOIN m ON am.member = m.roleid
   WHERE NOT am.roleid = ANY (m.path)
)
SELECT DISTINCT '3 memberships' AS section, pg_get_userbyid(m.roleid) AS item,
       'depth ' || m.depth AS observed, 'context (neon_superuser is normal for the owner role)' AS expected,
       'INFO' AS status
  FROM m
 ORDER BY 2;

-- ---------------------------------------------------------------------------
-- 4. Database-level privileges
--    CREATE on the database is what allows CREATE SCHEMA (0001).
-- ---------------------------------------------------------------------------
SELECT '4 database' AS section, p.item, p.observed, p.expected, p.status
  FROM (VALUES
    ('CREATE on database',    has_database_privilege(current_database(), 'CREATE')::text, 'true',
     CASE WHEN has_database_privilege(current_database(), 'CREATE') THEN 'OK' ELSE 'BLOCKER' END),
    ('CONNECT on database',   has_database_privilege(current_database(), 'CONNECT')::text, 'true', 'INFO'),
    ('TEMPORARY on database', has_database_privilege(current_database(), 'TEMPORARY')::text, 'not needed', 'INFO')
  ) AS p(item, observed, expected, status);

-- ---------------------------------------------------------------------------
-- 5. Required roles: do they already exist?
--    0007 runs CREATE ROLE for each, so all must be ABSENT on a fresh database.
--    Roles are shared by every database on the Neon branch.
-- ---------------------------------------------------------------------------
SELECT '5 roles' AS section, w.name AS item,
       CASE WHEN r.oid IS NULL THEN 'absent'
            ELSE format('exists (login=%s, bypassrls=%s, super=%s)', r.rolcanlogin, r.rolbypassrls, r.rolsuper)
       END AS observed,
       'absent' AS expected,
       CASE WHEN r.oid IS NULL THEN 'OK' ELSE 'BLOCKER' END AS status
  FROM (VALUES ('graph_owner'), ('graph_rw'), ('graph_ro'), ('graph_curator'), ('graph_purge')) AS w(name)
  LEFT JOIN pg_roles r ON r.rolname = w.name
 ORDER BY 2;

-- Any other role whose name starts with graph_ or staad_graph_ (leftovers from earlier attempts).
SELECT '5 roles' AS section, r.rolname AS item, 'exists' AS observed, 'none' AS expected, 'CHECK' AS status
  FROM pg_roles r
 WHERE (r.rolname LIKE 'graph\_%' OR r.rolname LIKE 'staad\_graph\_%')
   AND r.rolname NOT IN ('graph_owner', 'graph_rw', 'graph_ro', 'graph_curator', 'graph_purge');

-- ---------------------------------------------------------------------------
-- 6. Current user's membership in graph_owner (only meaningful if it already exists)
--    admin_option / inherit_option / set_option exist only on PostgreSQL 16+; on older
--    versions they read as NULL.
-- ---------------------------------------------------------------------------
SELECT '6 graph_owner' AS section, 'graph_owner membership' AS item,
       CASE WHEN g.oid IS NULL THEN 'graph_owner absent'
            ELSE format('member=%s usage=%s', pg_has_role(current_user, g.oid, 'MEMBER'),
                        pg_has_role(current_user, g.oid, 'USAGE')) END AS observed,
       'graph_owner absent (0007 creates it and grants membership to the migration role)' AS expected,
       CASE WHEN g.oid IS NULL THEN 'OK' ELSE 'BLOCKER' END AS status
  FROM (VALUES (1)) AS one(x)
  LEFT JOIN pg_roles g ON g.rolname = 'graph_owner';

SELECT '6 graph_owner' AS section, 'direct grant row' AS item,
       format('grantor=%s admin_option=%s inherit_option=%s set_option=%s',
              pg_get_userbyid(am.grantor), to_jsonb(am) ->> 'admin_option',
              to_jsonb(am) ->> 'inherit_option', to_jsonb(am) ->> 'set_option') AS observed,
       'no rows on a fresh database' AS expected, 'CHECK' AS status
  FROM pg_auth_members am
  JOIN pg_roles g  ON g.oid = am.roleid AND g.rolname = 'graph_owner'
  JOIN pg_roles me ON me.oid = am.member AND me.rolname = current_user;

-- ---------------------------------------------------------------------------
-- 7. Can the migration role create what 0000-0008 create? (catalog-visible only)
-- ---------------------------------------------------------------------------
SELECT '7 capability' AS section, 'create schemas (0001)' AS item,
       has_database_privilege(current_database(), 'CREATE')::text AS observed, 'true' AS expected,
       CASE WHEN has_database_privilege(current_database(), 'CREATE') THEN 'OK' ELSE 'BLOCKER' END AS status
UNION ALL
SELECT '7 capability', 'create roles (0007)', (r.rolcreaterole OR r.rolsuper)::text, 'true',
       CASE WHEN r.rolcreaterole OR r.rolsuper THEN 'OK' ELSE 'BLOCKER' END
  FROM pg_roles r WHERE r.rolname = current_user
UNION ALL
SELECT '7 capability', 'language ' || w.lang || ' installed and usable (0001, 0005, 0008)',
       CASE WHEN l.oid IS NULL THEN 'not installed' ELSE has_language_privilege(l.oid, 'USAGE')::text END,
       'true',
       CASE WHEN l.oid IS NOT NULL AND has_language_privilege(l.oid, 'USAGE') THEN 'OK' ELSE 'BLOCKER' END
  FROM (VALUES ('plpgsql'), ('sql')) AS w(lang)
  LEFT JOIN pg_language l ON l.lanname = w.lang
UNION ALL
SELECT '7 capability', 'USAGE+CREATE on schema public (test_fixtures/0000 stand-ins)',
       CASE WHEN n.oid IS NULL THEN 'schema public absent'
            ELSE format('usage=%s create=%s', has_schema_privilege(n.oid, 'USAGE'), has_schema_privilege(n.oid, 'CREATE'))
       END,
       'usage=true create=true',
       CASE WHEN n.oid IS NOT NULL AND has_schema_privilege(n.oid, 'USAGE') AND has_schema_privilege(n.oid, 'CREATE')
            THEN 'OK' ELSE 'BLOCKER' END
  FROM (VALUES (1)) AS one(x)
  LEFT JOIN pg_namespace n ON n.nspname = 'public'
UNION ALL
-- Create-function privilege is the CREATE privilege on the target schema; the graph schemas
-- are created (and so owned) by the migration role in 0001, which therefore needs nothing more.
SELECT '7 capability', 'graph schemas already present', coalesce(string_agg(n.nspname, ', '), 'none'),
       'none (0001 runs CREATE SCHEMA without IF NOT EXISTS)',
       CASE WHEN count(n.oid) = 0 THEN 'OK' ELSE 'BLOCKER' END
  FROM pg_namespace n WHERE n.nspname IN ('graph_meta', 'graph_knowledge', 'graph_client')
UNION ALL
-- Disposable check: the stand-ins (0000) must not find real Prisma tables.
SELECT '7 capability', 'Prisma tables already present in public',
       coalesce(string_agg(c.relname, ', '), 'none'),
       'none (otherwise this is NOT a disposable validation database)',
       CASE WHEN count(c.oid) = 0 THEN 'OK' ELSE 'BLOCKER' END
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
 WHERE c.relname IN ('ProfileClient', 'Session', 'SessionReport', 'TherapistNote',
                     'ProgressNote', 'ProgressMetric', 'ProgressReport')
UNION ALL
SELECT '7 capability', 'other user tables in public', count(c.oid)::text, '0 on a fresh disposable database',
       CASE WHEN count(c.oid) = 0 THEN 'OK' ELSE 'CHECK' END
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
 WHERE c.relkind IN ('r', 'p', 'v', 'm');

-- ---------------------------------------------------------------------------
-- 8. Version-specific concerns for 0001-0008
-- ---------------------------------------------------------------------------
SELECT '8 version' AS section, f.feature AS item,
       'server ' || current_setting('server_version_num') AS observed,
       'needs >= ' || f.min_version || ' (' || f.used_in || ')' AS expected,
       CASE WHEN current_setting('server_version_num')::int >= f.min_version THEN 'OK' ELSE 'BLOCKER' END AS status
  FROM (VALUES
    (90500,  'CREATE POLICY, FORCE ROW LEVEL SECURITY',                  '0007'),
    (90600,  'num_nonnulls() in CHECK constraints',                      '0003, 0004'),
    (100000, 'GENERATED ALWAYS AS IDENTITY',                             '0003, 0004'),
    (100000, 'trigger transition table REFERENCING OLD TABLE',           '0005 orphan GC'),
    (110000, 'CREATE TRIGGER ... EXECUTE FUNCTION syntax',               '0005'),
    (120000, 'jsonb_path_query() with strict $.** (SQL/JSON path)',      '0008 client_text_overlap')
  ) AS f(min_version, feature, used_in)
UNION ALL
SELECT '8 version', 'PostgreSQL 16 role-membership rules',
       CASE WHEN current_setting('server_version_num')::int >= 160000 THEN 'applies' ELSE 'does not apply' END,
       'on 16+: ALTER ... OWNER TO graph_owner needs SET on graph_owner, and GRANT needs ADMIN OPTION; '
       || 'the creator of graph_owner gets ADMIN automatically, and 0007 runs GRANT graph_owner TO CURRENT_USER '
       || 'before any OWNER TO',
       CASE WHEN current_setting('server_version_num')::int >= 160000 THEN 'CHECK' ELSE 'INFO' END
UNION ALL
SELECT '8 version', 'createrole_self_grant (16+)',
       coalesce(nullif(current_setting('createrole_self_grant', true), ''), '(empty or not available)'),
       'empty is fine: 0007 grants the needed membership explicitly', 'INFO'
UNION ALL
SELECT '8 version', 'PostgreSQL 15 public-schema default',
       CASE WHEN current_setting('server_version_num')::int >= 150000 THEN 'applies' ELSE 'does not apply' END,
       'on 15+: PUBLIC no longer has CREATE on schema public; only test_fixtures/0000 creates there, '
       || 'as the database owner (see section 7)', 'INFO';
