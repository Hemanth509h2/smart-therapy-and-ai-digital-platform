-- READ-ONLY safety check. Run as the admin (migration) role after 0001-0008 and 0900.
-- Returns one row per violation; an empty result means the role model is intact.
-- current_user (the migration role) is the only login allowed to be a graph_owner member.

SELECT 'graph group role can log in' AS violation, r.rolname AS subject
  FROM pg_roles r
 WHERE r.rolname IN ('graph_owner', 'graph_rw', 'graph_ro', 'graph_curator', 'graph_purge') AND r.rolcanlogin
UNION ALL
SELECT 'graph group role has BYPASSRLS', r.rolname
  FROM pg_roles r
 WHERE r.rolname IN ('graph_owner', 'graph_rw', 'graph_ro', 'graph_curator', 'graph_purge') AND r.rolbypassrls
UNION ALL
SELECT 'login role other than the migration role can act as graph_owner', r.rolname
  FROM pg_roles r
 WHERE r.rolcanlogin AND NOT r.rolsuper AND r.rolname <> current_user
   AND pg_has_role(r.oid, 'graph_owner', 'MEMBER')
UNION ALL
-- PostgreSQL 16+: a non-superuser CREATEROLE role that creates a role is automatically
-- given ADMIN OPTION on it, with INHERIT and SET both false. That row lets the migration
-- role administer the role (grant it in 0900) but not use its privileges, so it is not
-- exposure. Only that exact row, for current_user, is skipped. Any membership that
-- grants SET or INHERIT is reported, including the migration role's (for example when
-- createrole_self_grant is set). Before 16 the option columns do not exist (to_jsonb
-- yields NULL) and every membership is usable, so nothing is skipped.
SELECT 'member of an application graph role has BYPASSRLS, SUPERUSER or CREATEROLE', m.rolname
  FROM pg_auth_members am
  JOIN pg_roles g ON g.oid = am.roleid
  JOIN pg_roles m ON m.oid = am.member
 WHERE g.rolname IN ('graph_rw', 'graph_ro', 'graph_curator', 'graph_purge')
   AND (m.rolbypassrls OR m.rolsuper OR m.rolcreaterole)
   AND NOT (m.rolname = current_user
            AND am.admin_option
            AND (to_jsonb(am) ->> 'inherit_option') = 'false'
            AND (to_jsonb(am) ->> 'set_option') = 'false')
UNION ALL
SELECT 'client table without ENABLE and FORCE row level security', c.oid::regclass::text
  FROM pg_class c
 WHERE c.relnamespace = 'graph_client'::regnamespace AND c.relkind = 'r'
   AND NOT (c.relrowsecurity AND c.relforcerowsecurity)
UNION ALL
SELECT 'graph table not owned by graph_owner', c.oid::regclass::text
  FROM pg_class c
 WHERE c.relnamespace IN ('graph_meta'::regnamespace, 'graph_knowledge'::regnamespace, 'graph_client'::regnamespace)
   AND c.relkind IN ('r', 'p') AND pg_get_userbyid(c.relowner) <> 'graph_owner'
UNION ALL
SELECT 'graph function not owned by graph_owner', p.oid::regprocedure::text
  FROM pg_proc p
 WHERE p.pronamespace IN ('graph_meta'::regnamespace, 'graph_client'::regnamespace)
   AND pg_get_userbyid(p.proowner) <> 'graph_owner'
UNION ALL
SELECT 'graph_client function without a fixed search_path ending in pg_temp', p.oid::regprocedure::text
  FROM pg_proc p
 WHERE p.pronamespace = 'graph_client'::regnamespace
   AND NOT EXISTS (SELECT 1 FROM unnest(p.proconfig) cfg WHERE cfg LIKE 'search_path=%pg_temp')
ORDER BY 1, 2;
