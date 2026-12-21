-- Database integrity tests. Run against a scratch database AFTER the migration:
--   psql -v ON_ERROR_STOP=1 -f supabase/tests/db_integrity_test.sql
-- Every check raises an exception on failure; the whole run is rolled back.
begin;

create or replace function pg_temp.assert(cond boolean, msg text) returns void language plpgsql as $$
begin if not coalesce(cond, false) then raise exception 'ASSERTION FAILED: %', msg; end if; end $$;

-- Fixtures: two businesses
insert into public.businesses (id, name, slug) values
  ('00000000-0000-0000-0000-0000000000a1', 'Biz A', 'biz-a'),
  ('00000000-0000-0000-0000-0000000000b1', 'Biz B', 'biz-b');
insert into public.companies (id, business_id, name, normalized_name, domain, discovery_source) values
  ('00000000-0000-0000-0000-00000000c0a1', '00000000-0000-0000-0000-0000000000a1', 'Acme', 'acme', 'acme.test', 'manual'),
  ('00000000-0000-0000-0000-00000000c0b1', '00000000-0000-0000-0000-0000000000b1', 'Beta', 'beta', 'beta.test', 'manual');

-- 1. Business isolation: a lead in Biz B cannot point at Biz A's company
do $$ begin
  begin
    insert into public.leads (business_id, company_id) values ('00000000-0000-0000-0000-0000000000b1', '00000000-0000-0000-0000-00000000c0a1');
    raise exception 'ASSERTION FAILED: cross-business lead was accepted';
  exception when foreign_key_violation then null;
  end;
end $$;

-- 2. Company dedupe by domain within a business, allowed across businesses
do $$ begin
  begin
    insert into public.companies (business_id, name, normalized_name, domain, discovery_source) values ('00000000-0000-0000-0000-0000000000a1', 'Acme Ltd', 'acme', 'acme.test', 'csv');
    raise exception 'ASSERTION FAILED: duplicate domain accepted';
  exception when unique_violation then null;
  end;
  insert into public.companies (business_id, name, normalized_name, domain, discovery_source) values ('00000000-0000-0000-0000-0000000000b1', 'Acme', 'acme', 'acme.test', 'csv');
end $$;

-- 3. Queue: idempotency, claim locking, backoff, final failure
do $$
declare j1 uuid; j2 uuid; n int; st text; r timestamptz;
begin
  j1 := public.enqueue_job('lead.score', '00000000-0000-0000-0000-0000000000a1', '{}'::jsonb, null, 0, now(), 2, 'test-key-1', null);
  j2 := public.enqueue_job('lead.score', '00000000-0000-0000-0000-0000000000a1', '{}'::jsonb, null, 0, now(), 2, 'test-key-1', null);
  perform pg_temp.assert(j1 = j2, 'idempotency key returns the same job');

  select count(*) into n from public.claim_jobs('w1', 10, 60, array['lead.score']);
  perform pg_temp.assert(n = 1, 'worker 1 claims the job');
  select count(*) into n from public.claim_jobs('w2', 10, 60, array['lead.score']);
  perform pg_temp.assert(n = 0, 'worker 2 cannot claim a leased job');
  perform pg_temp.assert(not public.complete_job(j1, 'w2', null), 'other worker cannot complete');

  st := public.fail_job(j1, 'w1', 'boom', null, true, 30);
  perform pg_temp.assert(st = 'retry_scheduled', 'first failure schedules a retry');
  select run_at into r from public.background_jobs where id = j1;
  perform pg_temp.assert(r > now() + interval '20 seconds', 'retry is delayed (backoff)');

  update public.background_jobs set run_at = now() where id = j1;
  select count(*) into n from public.claim_jobs('w1', 10, 60, array['lead.score']);
  perform pg_temp.assert(n = 1, 'retry is claimable once due');
  st := public.fail_job(j1, 'w1', 'boom again', null, true, 30);
  perform pg_temp.assert(st = 'failed', 'job fails permanently after max attempts');
end $$;

-- 4. Campaign flow triggers: inbound hold, reply classification stops sequence, unsubscribe suppresses
insert into public.integrations (id, provider, kind, account_email, status, daily_send_cap) values
  ('00000000-0000-0000-0000-0000000001e1', 'gmail', 'oauth', 'sender@a.test', 'active', 30);
insert into public.decision_makers (id, business_id, company_id, full_name, source) values
  ('00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000c0a1', 'Jane Doe', 'manual');
insert into public.contacts (id, business_id, company_id, decision_maker_id, contact_type, value, source) values
  ('00000000-0000-0000-0000-0000000000e1', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000c0a1', '00000000-0000-0000-0000-0000000000d1', 'email', 'jane@acme.test', 'manual');
insert into public.leads (id, business_id, company_id, decision_maker_id, primary_contact_id) values
  ('00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-00000000c0a1', '00000000-0000-0000-0000-0000000000d1', '00000000-0000-0000-0000-0000000000e1');
insert into public.campaigns (id, business_id, name, objective, status, sender_integration_id) values
  ('00000000-0000-0000-0000-0000000c0001', '00000000-0000-0000-0000-0000000000a1', 'C1', 'Book calls', 'active', '00000000-0000-0000-0000-0000000001e1');
insert into public.campaign_leads (id, business_id, campaign_id, lead_id, contact_id, status, current_step, next_send_at) values
  ('00000000-0000-0000-0000-00000000c111', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000c0001', '00000000-0000-0000-0000-0000000000f1', '00000000-0000-0000-0000-0000000000e1', 'active', 1, now());
insert into public.email_messages (id, business_id, campaign_id, campaign_lead_id, direction, kind, step_number, subject, body_text, to_email, status) values
  ('00000000-0000-0000-0000-0000000e0002', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000c0001', '00000000-0000-0000-0000-00000000c111', 'outbound', 'sequence', 2, 'Re: hi', 'follow-up', 'jane@acme.test', 'approved');

do $$
declare cl public.campaign_leads; m public.email_messages; lk public.email_messages;
begin
  -- double-send guard
  lk := public.lock_message_for_send('00000000-0000-0000-0000-0000000e0002');
  perform pg_temp.assert(lk.id is not null, 'first lock succeeds');
  lk := public.lock_message_for_send('00000000-0000-0000-0000-0000000e0002');
  perform pg_temp.assert(lk.id is null, 'second lock is refused (no double send)');
  update public.email_messages set status = 'approved' where id = '00000000-0000-0000-0000-0000000e0002';

  -- inbound mail holds the sequence
  insert into public.email_messages (id, business_id, campaign_id, campaign_lead_id, direction, kind, subject, body_text, from_email, status)
  values ('00000000-0000-0000-0000-0000000e0003', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000c0001', '00000000-0000-0000-0000-00000000c111', 'inbound', 'inbound', 'Re: hi', 'please remove me', 'jane@acme.test', 'received');
  select * into cl from public.campaign_leads where id = '00000000-0000-0000-0000-00000000c111';
  perform pg_temp.assert(cl.hold, 'inbound reply puts the sequence on hold');

  insert into public.inbox_replies (id, business_id, message_id, campaign_lead_id, from_email, received_at)
  values ('00000000-0000-0000-0000-0000000a0001', '00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000e0003', '00000000-0000-0000-0000-00000000c111', 'jane@acme.test', now());
  insert into public.reply_classifications (business_id, reply_id, category, confidence, method)
  values ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000a0001', 'unsubscribe', 0.95, 'rule');

  select * into cl from public.campaign_leads where id = '00000000-0000-0000-0000-00000000c111';
  perform pg_temp.assert(cl.status = 'stopped' and cl.stop_reason = 'unsubscribed', 'unsubscribe stops the sequence');
  select * into m from public.email_messages where id = '00000000-0000-0000-0000-0000000e0002';
  perform pg_temp.assert(m.status = 'cancelled', 'queued follow-up is cancelled');
  perform pg_temp.assert(public.is_suppressed('00000000-0000-0000-0000-0000000000a1', 'JANE@acme.test'), 'address suppressed (case-insensitive)');
  perform pg_temp.assert(not public.is_suppressed('00000000-0000-0000-0000-0000000000b1', 'jane@acme.test'), 'unsubscribe is scoped to the business');
  perform pg_temp.assert((select status from public.leads where id = '00000000-0000-0000-0000-0000000000f1') = 'do_not_contact', 'lead marked do not contact');
end $$;

-- 5. Out-of-office releases the hold without stopping
update public.campaign_leads set status = 'active', hold = true, stop_reason = null where id = '00000000-0000-0000-0000-00000000c111';
insert into public.reply_classifications (business_id, reply_id, category, confidence, method)
values ('00000000-0000-0000-0000-0000000000a1', '00000000-0000-0000-0000-0000000a0001', 'out_of_office', 0.9, 'rule');
do $$ begin
  perform pg_temp.assert((select status = 'active' and not hold from public.campaign_leads where id = '00000000-0000-0000-0000-00000000c111'), 'out-of-office resumes');
end $$;

-- 6. Domain suppression stops other sequences to that domain
insert into public.suppression_list (business_id, domain, reason) values (null, 'acme.test', 'manual');
do $$ begin
  perform pg_temp.assert((select status = 'stopped' from public.campaign_leads where id = '00000000-0000-0000-0000-00000000c111'), 'domain suppression stops sequence');
end $$;

-- 7. RLS: anonymous and non-owner users see nothing; owner sees rows; integrations never readable by clients
insert into auth.users (id, email) values ('00000000-0000-0000-0000-00000000aaaa', 'owner@test'), ('00000000-0000-0000-0000-00000000bbbb', 'other@test');
insert into public.app_owner (user_id, email) values ('00000000-0000-0000-0000-00000000aaaa', 'owner@test');
set local role anon;
do $$ begin perform pg_temp.assert((select count(*) from public.businesses) = 0, 'anon sees no businesses'); end $$;
reset role;
set local role authenticated;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000bbbb', true);
do $$ begin perform pg_temp.assert((select count(*) from public.businesses) = 0, 'non-owner sees no businesses'); end $$;
select set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-00000000aaaa', true);
do $$ begin perform pg_temp.assert((select count(*) from public.businesses) = 2, 'owner sees businesses'); end $$;
do $$ begin
  begin
    perform 1 from public.integrations;
    raise exception 'ASSERTION FAILED: client role could read integrations';
  exception when insufficient_privilege then null;
  end;
end $$;
reset role;

-- 8. Deleting a business cascades its data only
delete from public.businesses where id = '00000000-0000-0000-0000-0000000000a1';
do $$ begin
  perform pg_temp.assert((select count(*) from public.companies where business_id = '00000000-0000-0000-0000-0000000000a1') = 0, 'cascade removed Biz A companies');
  perform pg_temp.assert((select count(*) from public.companies where business_id = '00000000-0000-0000-0000-0000000000b1') = 2, 'Biz B untouched');
end $$;

select 'ALL DATABASE TESTS PASSED' as result;
rollback;
