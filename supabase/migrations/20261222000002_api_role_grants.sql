-- New Supabase projects no longer grant table privileges to the API roles by default.
-- The server uses service_role (after checking the owner); the signed-in owner gets RLS-guarded access.
grant usage on schema public to service_role, authenticated;
grant select, insert, update, delete on all tables in schema public to service_role;
grant usage, select on all sequences in schema public to service_role;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant usage, select on all sequences in schema public to authenticated;
-- OAuth tokens never leave the server.
revoke all on public.integrations from anon, authenticated;
-- Tables added later get the same treatment.
alter default privileges in schema public grant select, insert, update, delete on tables to service_role, authenticated;
alter default privileges in schema public grant usage, select on sequences to service_role, authenticated;
