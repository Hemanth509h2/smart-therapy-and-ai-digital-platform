-- TEST ONLY TEMPLATE. Creates the three application login roles for a DISPOSABLE
-- validation database. Run with psql as the admin (migration) role, AFTER 0001-0008:
--
--   psql "$ADMIN_URL" -v rw_login=staad_graph_test_rw \
--                     -v curator_login=staad_graph_test_curator \
--                     -v purge_login=staad_graph_test_purge \
--                     -f 0900_login_roles.template.sql
--
-- No passwords are stored here. Set them out of band (psql: \password <role>) and keep
-- them in your local environment only. Create these roles with SQL, not the Neon
-- console: console-created roles join neon_superuser.
--
-- Security rules this template follows (checked by tests and by 0903):
--   * every login is NOBYPASSRLS, NOSUPERUSER, NOCREATEDB, NOCREATEROLE;
--   * each login is granted exactly ONE graph group role;
--   * no login is ever granted graph_owner.

BEGIN;

CREATE ROLE :"rw_login"      LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT;
CREATE ROLE :"curator_login" LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT;
CREATE ROLE :"purge_login"   LOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE INHERIT;

GRANT graph_rw      TO :"rw_login";
GRANT graph_curator TO :"curator_login";
GRANT graph_purge   TO :"purge_login";

COMMIT;
