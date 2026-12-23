-- Standard SMTP/IMAP mailboxes (e.g. Hostinger mail on your own domain) as sender identities.
-- The password lives encrypted in encrypted_secret; host settings in config.
alter table public.integrations drop constraint if exists integrations_kind_check;
alter table public.integrations add constraint integrations_kind_check check (kind in ('oauth','api_key','password','none'));
comment on column public.integrations.provider is 'gmail | mailbox | google_calendar | companies_house | tavily | firecrawl | hunter | zerobounce | overpass | builtin_crawler';

-- One campaign can spread its sends over several approved mailboxes.
-- Each lead keeps the mailbox that sent its first email, so follow-ups stay in the same thread.
alter table public.campaigns add column if not exists sender_pool uuid[] not null default '{}';
alter table public.campaign_leads add column if not exists sender_integration_id uuid references public.integrations(id) on delete set null;
create index if not exists campaign_leads_sender_idx on public.campaign_leads (sender_integration_id);

-- citext lives in the extensions schema; the API roles need to resolve its type (already true on hosted Supabase).
grant usage on schema extensions to anon, authenticated, service_role;
