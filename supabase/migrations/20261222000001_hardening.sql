-- Hardening from Supabase security advisors.
-- 1. Keep extensions out of the exposed API schema.
create schema if not exists extensions;
alter extension citext set schema extensions;
-- 2. Fixed search_path on every function (prevents search_path hijacking).
alter function public.set_updated_at() set search_path = public, extensions, pg_temp;
alter function public.is_suppressed(uuid, text) set search_path = public, extensions, pg_temp;
alter function public.enqueue_job(text, uuid, jsonb, uuid, integer, timestamptz, integer, text, uuid) set search_path = public, extensions, pg_temp;
alter function public.claim_jobs(text, integer, integer, text[]) set search_path = public, extensions, pg_temp;
alter function public.complete_job(uuid, text, jsonb) set search_path = public, extensions, pg_temp;
alter function public.fail_job(uuid, text, text, jsonb, boolean, integer) set search_path = public, extensions, pg_temp;
alter function public.defer_job(uuid, text, timestamptz, text) set search_path = public, extensions, pg_temp;
alter function public.hold_on_inbound() set search_path = public, extensions, pg_temp;
alter function public.apply_reply_classification() set search_path = public, extensions, pg_temp;
alter function public.stop_on_suppression() set search_path = public, extensions, pg_temp;
alter function public.sent_count_since(uuid, timestamptz) set search_path = public, extensions, pg_temp;
alter function public.campaign_sent_since(uuid, timestamptz) set search_path = public, extensions, pg_temp;
alter function public.lock_message_for_send(uuid) set search_path = public, extensions, pg_temp;
-- 3. is_owner() is only needed by signed-in users (RLS policies); anonymous callers get nothing.
revoke execute on function public.is_owner() from public, anon;
grant execute on function public.is_owner() to authenticated, service_role;
