-- =====================================================================
-- Personal AI Sales Agent — initial schema
-- Target: Supabase PostgreSQL 15+ (uses UNIQUE NULLS NOT DISTINCT)
--
-- Design notes
-- * Single private owner. Every table has RLS enabled; the only policy
--   allows the authenticated owner (listed in app_owner). Server code uses
--   the service-role key after verifying the owner session.
-- * Business isolation: business-scoped tables carry business_id and
--   UNIQUE (business_id, id). Cross-table references use composite
--   foreign keys (business_id, x_id) so a row can never point at a row
--   that belongs to a different business.
-- * background_jobs is a PostgreSQL-backed queue: claim with
--   FOR UPDATE SKIP LOCKED, lease-based locks, retries with exponential
--   backoff, idempotency keys.
-- =====================================================================

create extension if not exists pgcrypto;
create extension if not exists citext;

-- ---------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------
create or replace function public.set_updated_at() returns trigger
language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------------------------
-- Owner + application settings
-- ---------------------------------------------------------------------
create table public.app_owner (
  user_id uuid primary key,
  email citext not null unique,
  created_at timestamptz not null default now()
);

create or replace function public.is_owner() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.app_owner where user_id = auth.uid());
$$;

create table public.application_settings (
  id smallint primary key default 1 check (id = 1),
  -- model routing by task complexity; editable in Settings
  models jsonb not null default '{
    "complex": "claude-opus-5-5",
    "standard": "claude-sonnet-5-5",
    "light": "claude-haiku-5-5"
  }'::jsonb,
  task_tiers jsonb not null default '{
    "business_intel": "complex",
    "icp": "complex",
    "competitor_research": "standard",
    "discovery_parser": "light",
    "person_extractor": "light",
    "prospect_research": "standard",
    "email_writer": "standard",
    "reply_classifier": "light",
    "reply_drafter": "standard",
    "command": "standard"
  }'::jsonb,
  max_output_tokens integer not null default 8000 check (max_output_tokens between 256 and 64000),
  monthly_ai_budget_usd numeric(10,2) not null default 25.00,
  research_cache_days integer not null default 30,
  crawl_cache_days integer not null default 14,
  default_timezone text not null default 'Europe/London',
  global_emergency_stop boolean not null default false,
  last_cron_at timestamptz,
  last_cron_summary jsonb,
  updated_at timestamptz not null default now()
);
insert into public.application_settings (id) values (1) on conflict do nothing;
create trigger trg_settings_updated before update on public.application_settings
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------
-- Integrations (Gmail identities, Calendar, API-key providers)
-- business_id NULL = shared/global integration
-- ---------------------------------------------------------------------
create table public.integrations (
  id uuid primary key default gen_random_uuid(),
  business_id uuid,
  provider text not null,           -- gmail | google_calendar | companies_house | tavily | firecrawl | hunter | zerobounce | overpass | builtin_crawler
  kind text not null check (kind in ('oauth','api_key','none')),
  label text,
  account_email citext,
  status text not null default 'requires_configuration'
    check (status in ('requires_configuration','pending_approval','active','disabled','error')),
  is_paid boolean not null default false,
  enabled boolean not null default false,
  approved_at timestamptz,
  encrypted_secret text,            -- AES-256-GCM (app-level) JSON of tokens or api key
  token_expires_at timestamptz,
  scopes text[] not null default '{}',
  config jsonb not null default '{}'::jsonb,
  sync_state jsonb not null default '{}'::jsonb,
  last_sync_at timestamptz,
  last_error text,
  daily_send_cap integer check (daily_send_cap is null or daily_send_cap between 1 and 2000),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index integrations_provider_email_uq
  on public.integrations (provider, account_email) where account_email is not null;
create unique index integrations_provider_singleton_uq
  on public.integrations (provider) where kind = 'api_key';
create trigger trg_integrations_updated before update on public.integrations
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------
-- Businesses
-- ---------------------------------------------------------------------
create table public.businesses (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  slug text not null unique,
  website text,
  description text,
  services jsonb not null default '[]'::jsonb,       -- [{name, description}]
  pricing text,
  target_market text,
  target_countries text[] not null default '{}',
  brand_voice text,
  unique_selling_points text[] not null default '{}',
  competitive_advantages text[] not null default '{}',
  company_info jsonb not null default '{}'::jsonb,    -- {legal_name, registration_number, address, founded}
  contact_details jsonb not null default '{}'::jsonb, -- {email, phone, address}
  sender_name text,
  sender_signature text,
  postal_address text,                                -- shown in email footer (PECR/CAN-SPAM)
  default_sender_integration_id uuid references public.integrations(id) on delete set null,
  calendar_integration_id uuid references public.integrations(id) on delete set null,
  booking_link text,
  timezone text not null default 'Europe/London',
  monthly_ai_budget_usd numeric(10,2),
  status text not null default 'active' check (status in ('active','archived')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger trg_businesses_updated before update on public.businesses
  for each row execute function public.set_updated_at();

alter table public.integrations
  add constraint integrations_business_fk foreign key (business_id)
  references public.businesses(id) on delete cascade;

create table public.business_knowledge (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  kind text not null check (kind in ('service','product','pricing','faq','case_study','page','note','customer_problem','target_customer')),
  title text not null,
  content text not null,
  source_url text,
  created_at timestamptz not null default now(),
  unique (business_id, id)
);
create index on public.business_knowledge (business_id, kind);

-- ---------------------------------------------------------------------
-- Crawl cache (public web data, shared; avoids repeat crawling)
-- ---------------------------------------------------------------------
create table public.crawl_cache (
  url text primary key,
  domain text not null,
  provider text not null,
  http_status integer,
  title text,
  content_text text,
  links jsonb not null default '[]'::jsonb,
  emails text[] not null default '{}',
  phones text[] not null default '{}',
  content_hash text,
  fetched_at timestamptz not null default now()
);
create index on public.crawl_cache (domain);

-- ---------------------------------------------------------------------
-- Research
-- ---------------------------------------------------------------------
create table public.research_reports (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  report_type text not null check (report_type in ('business_intelligence','competitor','market')),
  status text not null default 'pending' check (status in ('pending','running','completed','failed')),
  title text,
  summary text,
  content jsonb not null default '{}'::jsonb,
  sources jsonb not null default '[]'::jsonb,         -- [{url, title, fetched_at}]
  input_hash text,
  manually_edited boolean not null default false,
  job_id uuid,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id)
);
create index on public.research_reports (business_id, report_type, created_at desc);
create trigger trg_reports_updated before update on public.research_reports
  for each row execute function public.set_updated_at();

create table public.competitors (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  website text,
  domain text,
  description text,
  positioning text,
  strengths text[] not null default '{}',
  weaknesses text[] not null default '{}',
  source_url text,
  report_id uuid,
  created_at timestamptz not null default now(),
  unique (business_id, id),
  unique nulls not distinct (business_id, domain)
);

create table public.icp_segments (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  industry text,
  company_type text,
  geography text,
  company_size text,
  decision_maker_titles text[] not null default '{}',
  business_needs text[] not null default '{}',
  suitability_score integer check (suitability_score between 0 and 100),
  rationale text,
  evidence jsonb not null default '[]'::jsonb,        -- [{claim, source_url}]
  sources jsonb not null default '[]'::jsonb,
  search_keywords text[] not null default '{}',
  sic_codes text[] not null default '{}',
  osm_tags jsonb not null default '[]'::jsonb,         -- [{key, value}] OpenStreetMap tags for local businesses
  status text not null default 'suggested' check (status in ('suggested','approved','rejected')),
  request_text text,
  job_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id)
);
create index on public.icp_segments (business_id, status);
create trigger trg_icp_updated before update on public.icp_segments
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------
-- Companies, people, contacts
-- ---------------------------------------------------------------------
create table public.companies (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  normalized_name text not null,
  website text,
  domain text,
  address text,
  city text,
  region text,
  postcode text,
  country text,
  latitude double precision,
  longitude double precision,
  industry text,
  description text,
  company_size text,
  employee_count integer,
  registry_source text,
  registry_number text,
  registry_status text,
  incorporated_on date,
  phone text,
  discovery_source text not null,        -- companies_house | overpass | tavily | firecrawl | csv | manual
  discovery_query text,
  discovered_at timestamptz not null default now(),
  icp_segment_id uuid,
  icp_match integer check (icp_match between 0 and 100),
  sources jsonb not null default '[]'::jsonb,
  raw jsonb not null default '{}'::jsonb,
  website_crawled_at timestamptz,
  discovery_job_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id),
  foreign key (business_id, icp_segment_id) references public.icp_segments(business_id, id)
);
-- Deterministic deduplication within a business
create unique index companies_business_domain_uq on public.companies (business_id, domain) where domain is not null;
create unique index companies_business_registry_uq on public.companies (business_id, registry_source, registry_number) where registry_number is not null;
create unique index companies_business_name_loc_uq on public.companies (business_id, normalized_name, coalesce(postcode, city, ''))
  where domain is null and registry_number is null;
create index on public.companies (business_id, created_at desc);
create index on public.companies (business_id, industry);
create trigger trg_companies_updated before update on public.companies
  for each row execute function public.set_updated_at();

create table public.decision_makers (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  company_id uuid not null,
  full_name text not null,
  first_name text,
  last_name text,
  title text,
  seniority text,
  department text,
  profile_url text,           -- public professional profile; never scraped from private sources
  source text not null,       -- companies_house_officers | website | csv | manual | tavily
  source_url text,
  confidence numeric(3,2) not null default 0.5 check (confidence between 0 and 1),
  created_at timestamptz not null default now(),
  unique (business_id, id),
  foreign key (business_id, company_id) references public.companies(business_id, id) on delete cascade
);
create unique index decision_makers_uq on public.decision_makers (business_id, company_id, lower(full_name));

create table public.contacts (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  company_id uuid not null,
  decision_maker_id uuid,
  contact_type text not null check (contact_type in ('email','phone')),
  value citext not null,
  is_generic boolean not null default false,   -- info@, hello@ ...
  source text not null,
  source_url text,
  confidence numeric(3,2) not null default 0.5 check (confidence between 0 and 1),
  verification_status text not null default 'unverified'
    check (verification_status in ('unverified','syntax_invalid','no_mx','mx_found','valid','invalid','risky','catch_all','unknown')),
  verified_at timestamptz,
  created_at timestamptz not null default now(),
  unique (business_id, id),
  unique (business_id, contact_type, value),
  foreign key (business_id, company_id) references public.companies(business_id, id) on delete cascade,
  foreign key (business_id, decision_maker_id) references public.decision_makers(business_id, id) on delete cascade
);
create index on public.contacts (business_id, company_id);

create table public.contact_verifications (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  contact_id uuid not null,
  provider text not null,       -- builtin_dns | zerobounce | hunter
  status text not null,
  sub_status text,
  raw jsonb not null default '{}'::jsonb,
  checked_at timestamptz not null default now(),
  foreign key (business_id, contact_id) references public.contacts(business_id, id) on delete cascade
);
create index on public.contact_verifications (contact_id, checked_at desc);

-- ---------------------------------------------------------------------
-- Leads + scoring + research
-- ---------------------------------------------------------------------
create table public.leads (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  company_id uuid not null,
  decision_maker_id uuid,
  primary_contact_id uuid,
  icp_segment_id uuid,
  status text not null default 'new'
    check (status in ('new','qualified','disqualified','in_campaign','contacted','replied','meeting','won','lost','do_not_contact')),
  score integer check (score between 0 and 100),
  scored_at timestamptz,
  notes text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id),
  unique nulls not distinct (business_id, company_id, decision_maker_id),
  foreign key (business_id, company_id) references public.companies(business_id, id) on delete cascade,
  foreign key (business_id, decision_maker_id) references public.decision_makers(business_id, id) on delete cascade,
  foreign key (business_id, primary_contact_id) references public.contacts(business_id, id) on delete set null (primary_contact_id),
  foreign key (business_id, icp_segment_id) references public.icp_segments(business_id, id) on delete set null (icp_segment_id)
);
create index on public.leads (business_id, score desc nulls last);
create index on public.leads (business_id, status);
create trigger trg_leads_updated before update on public.leads
  for each row execute function public.set_updated_at();

create table public.lead_scores (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  lead_id uuid not null,
  icp_segment_id uuid,
  total integer not null check (total between 0 and 100),
  breakdown jsonb not null,      -- [{factor, weight, score, max, reason}]
  model_version text not null,
  created_at timestamptz not null default now(),
  foreign key (business_id, lead_id) references public.leads(business_id, id) on delete cascade
);
create index on public.lead_scores (lead_id, created_at desc);

create table public.prospect_research (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  lead_id uuid not null,
  company_id uuid not null,
  summary text,
  business_model text,
  services_observed text[] not null default '{}',
  opportunities jsonb not null default '[]'::jsonb,   -- [{opportunity, relevance, evidence_url}]
  evidence jsonb not null default '[]'::jsonb,        -- [{fact, source_url, quote}]
  sufficient_information boolean not null default false,
  input_hash text,
  agent_run_id uuid,
  created_at timestamptz not null default now(),
  unique (business_id, id),
  foreign key (business_id, lead_id) references public.leads(business_id, id) on delete cascade,
  foreign key (business_id, company_id) references public.companies(business_id, id) on delete cascade
);
create index on public.prospect_research (lead_id, created_at desc);

-- ---------------------------------------------------------------------
-- Templates + sequences
-- ---------------------------------------------------------------------
create table public.email_templates (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  purpose text not null default 'initial' check (purpose in ('initial','follow_up','reply','meeting')),
  tone text not null default 'professional',
  subject text not null,
  body text not null,
  instructions text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id)
);
create trigger trg_templates_updated before update on public.email_templates
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------
-- Campaigns
-- ---------------------------------------------------------------------
create table public.campaigns (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  name text not null,
  objective text not null,
  icp_segment_id uuid,
  status text not null default 'draft'
    check (status in ('draft','researching','awaiting_approval','ready','active','paused','completed','failed')),
  target_geography text,
  industry text,
  company_size text,
  target_prospect_count integer not null default 50 check (target_prospect_count between 1 and 5000),
  decision_maker_titles text[] not null default '{}',
  sender_integration_id uuid references public.integrations(id) on delete set null,
  daily_send_limit integer not null default 20 check (daily_send_limit between 1 and 500),
  approved_daily_send_limit integer,          -- the limit the owner approved; increases need re-approval
  timezone text not null default 'Europe/London',
  send_days smallint[] not null default '{1,2,3,4,5}',   -- ISO weekday 1=Mon
  send_window_start time not null default '09:00',
  send_window_end time not null default '17:00',
  tone text not null default 'professional',
  start_date date,
  end_date date,
  approved_objective text,
  approved_at timestamptz,
  initial_batch_approved_at timestamptz,
  launched_at timestamptz,
  paused_at timestamptz,
  completed_at timestamptz,
  emergency_stopped_at timestamptz,
  status_reason text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id),
  foreign key (business_id, icp_segment_id) references public.icp_segments(business_id, id) on delete set null (icp_segment_id),
  check (end_date is null or start_date is null or end_date >= start_date),
  check (send_window_end > send_window_start)
);
create index on public.campaigns (business_id, status);
create trigger trg_campaigns_updated before update on public.campaigns
  for each row execute function public.set_updated_at();

create table public.campaign_settings (
  campaign_id uuid primary key,
  business_id uuid not null,
  auto_send_followups boolean not null default true,
  min_lead_score integer not null default 0 check (min_lead_score between 0 and 100),
  require_verified_email boolean not null default false,
  allow_generic_emails boolean not null default true,
  allow_unverified_emails boolean not null default true,
  max_contacts_per_company integer not null default 1 check (max_contacts_per_company between 1 and 5),
  include_unsubscribe_link boolean not null default true,
  extra jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now(),
  foreign key (business_id, campaign_id) references public.campaigns(business_id, id) on delete cascade
);

create table public.email_sequences (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  campaign_id uuid not null,
  name text not null default 'Default sequence',
  created_at timestamptz not null default now(),
  unique (business_id, id),
  unique (campaign_id),
  foreign key (business_id, campaign_id) references public.campaigns(business_id, id) on delete cascade
);

create table public.email_sequence_steps (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  sequence_id uuid not null,
  step_number integer not null check (step_number between 1 and 10),
  delay_days integer not null default 0 check (delay_days between 0 and 60),
  template_id uuid,
  instructions text,          -- e.g. "short bump referencing first email"
  created_at timestamptz not null default now(),
  unique (sequence_id, step_number),
  foreign key (business_id, sequence_id) references public.email_sequences(business_id, id) on delete cascade,
  foreign key (business_id, template_id) references public.email_templates(business_id, id) on delete set null (template_id)
);

create table public.campaign_leads (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  campaign_id uuid not null,
  lead_id uuid not null,
  contact_id uuid,
  status text not null default 'pending'
    check (status in ('pending','researching','drafted','approved','active','completed','stopped','failed','excluded')),
  current_step integer not null default 0,
  hold boolean not null default false,        -- set on inbound mail until classified
  next_send_at timestamptz,
  stop_reason text,
  last_error text,
  added_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id),
  unique (campaign_id, lead_id),
  foreign key (business_id, campaign_id) references public.campaigns(business_id, id) on delete cascade,
  foreign key (business_id, lead_id) references public.leads(business_id, id) on delete cascade,
  foreign key (business_id, contact_id) references public.contacts(business_id, id) on delete set null (contact_id)
);
create index on public.campaign_leads (campaign_id, status);
create index on public.campaign_leads (status, next_send_at) where status = 'active';
create trigger trg_campaign_leads_updated before update on public.campaign_leads
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------
-- Email threads + messages
-- ---------------------------------------------------------------------
create table public.email_threads (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  campaign_id uuid,
  campaign_lead_id uuid,
  integration_id uuid not null references public.integrations(id) on delete cascade,
  gmail_thread_id text,
  subject text,
  contact_email citext,
  last_message_at timestamptz,
  created_at timestamptz not null default now(),
  unique (business_id, id),
  unique (integration_id, gmail_thread_id),
  foreign key (business_id) references public.businesses(id) on delete cascade,
  foreign key (business_id, campaign_id) references public.campaigns(business_id, id) on delete set null (campaign_id),
  foreign key (business_id, campaign_lead_id) references public.campaign_leads(business_id, id) on delete set null (campaign_lead_id)
);

create table public.email_messages (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  campaign_id uuid,
  campaign_lead_id uuid,
  thread_id uuid,
  integration_id uuid references public.integrations(id) on delete set null,
  direction text not null check (direction in ('outbound','inbound')),
  kind text not null default 'sequence' check (kind in ('sequence','reply','manual','inbound')),
  step_number integer,
  subject text,
  body_text text,
  body_html text,
  to_email citext,
  from_email citext,
  status text not null default 'draft'
    check (status in ('draft','approved','sending','sent','failed','cancelled','received')),
  personalization_rationale text,
  personalization_evidence jsonb not null default '[]'::jsonb,
  cta text,
  tone text,
  ai_generated boolean not null default false,
  agent_run_id uuid,
  approved_at timestamptz,
  scheduled_for timestamptz,
  sent_at timestamptz,
  received_at timestamptz,
  gmail_message_id text,
  rfc822_message_id text,
  in_reply_to text,
  send_attempts integer not null default 0,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (business_id, id),
  foreign key (business_id) references public.businesses(id) on delete cascade,
  foreign key (business_id, campaign_id) references public.campaigns(business_id, id) on delete cascade,
  foreign key (business_id, campaign_lead_id) references public.campaign_leads(business_id, id) on delete cascade,
  foreign key (business_id, thread_id) references public.email_threads(business_id, id) on delete set null (thread_id),
  check (direction = 'inbound' or to_email is not null)
);
-- one outbound sequence email per lead per step
create unique index email_messages_seq_step_uq on public.email_messages (campaign_lead_id, step_number)
  where kind = 'sequence' and status <> 'cancelled';
create unique index email_messages_gmail_uq on public.email_messages (integration_id, gmail_message_id)
  where gmail_message_id is not null;
create index on public.email_messages (business_id, status, direction);
create index on public.email_messages (integration_id, sent_at) where status = 'sent';
create index on public.email_messages (campaign_id, status);
create trigger trg_email_messages_updated before update on public.email_messages
  for each row execute function public.set_updated_at();

create table public.inbox_replies (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  thread_id uuid,
  message_id uuid not null,
  campaign_lead_id uuid,
  from_email citext,
  subject text,
  snippet text,
  received_at timestamptz not null,
  status text not null default 'new' check (status in ('new','classified','awaiting_approval','responded','archived')),
  created_at timestamptz not null default now(),
  unique (business_id, id),
  unique (message_id),
  foreign key (business_id, message_id) references public.email_messages(business_id, id) on delete cascade,
  foreign key (business_id, thread_id) references public.email_threads(business_id, id) on delete set null (thread_id),
  foreign key (business_id, campaign_lead_id) references public.campaign_leads(business_id, id) on delete set null (campaign_lead_id)
);
create index on public.inbox_replies (business_id, received_at desc);

create table public.reply_classifications (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  reply_id uuid not null,
  category text not null check (category in (
    'interested','pricing_request','more_information','meeting_requested','not_interested',
    'referral','wrong_person','out_of_office','unsubscribe','bounce','automatic_response','other')),
  confidence numeric(3,2) not null check (confidence between 0 and 1),
  explanation text,
  method text not null check (method in ('rule','ai','manual')),
  recommended_action text,
  suggested_subject text,
  suggested_response text,
  draft_message_id uuid,
  agent_run_id uuid,
  created_at timestamptz not null default now(),
  foreign key (business_id, reply_id) references public.inbox_replies(business_id, id) on delete cascade
);
create index on public.reply_classifications (reply_id, created_at desc);
create index on public.reply_classifications (business_id, category);

-- ---------------------------------------------------------------------
-- Meetings
-- ---------------------------------------------------------------------
create table public.meetings (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null,
  lead_id uuid,
  campaign_id uuid,
  reply_id uuid,
  title text not null,
  description text,
  start_at timestamptz not null,
  end_at timestamptz not null,
  timezone text not null,
  attendee_email citext not null,
  status text not null default 'proposed' check (status in ('proposed','booked','cancelled','failed')),
  calendar_integration_id uuid references public.integrations(id) on delete set null,
  google_event_id text,
  meet_link text,
  html_link text,
  approved_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (end_at > start_at),
  foreign key (business_id) references public.businesses(id) on delete cascade,
  foreign key (business_id, lead_id) references public.leads(business_id, id) on delete set null (lead_id),
  foreign key (business_id, campaign_id) references public.campaigns(business_id, id) on delete set null (campaign_id),
  foreign key (business_id, reply_id) references public.inbox_replies(business_id, id) on delete set null (reply_id)
);
create index on public.meetings (business_id, start_at);
create trigger trg_meetings_updated before update on public.meetings
  for each row execute function public.set_updated_at();

-- ---------------------------------------------------------------------
-- Suppression (business_id NULL = applies to every business)
-- ---------------------------------------------------------------------
create table public.suppression_list (
  id uuid primary key default gen_random_uuid(),
  business_id uuid references public.businesses(id) on delete cascade,
  email citext,
  domain citext,
  reason text not null check (reason in ('unsubscribe','bounce','complaint','manual','stop_request','wrong_person')),
  source text,
  created_at timestamptz not null default now(),
  check (email is not null or domain is not null),
  unique nulls not distinct (business_id, email, domain)
);
create index on public.suppression_list (email);
create index on public.suppression_list (domain);

create or replace function public.is_suppressed(p_business_id uuid, p_email text) returns boolean
language sql stable as $$
  select exists (
    select 1 from public.suppression_list s
    where (s.business_id is null or s.business_id = p_business_id)
      and (
        (s.email is not null and s.email = p_email::citext)
        or (s.domain is not null and s.domain = split_part(p_email, '@', 2)::citext)
      )
  );
$$;

-- ---------------------------------------------------------------------
-- Activity log + agent runs (token usage / cost)
-- ---------------------------------------------------------------------
create table public.activity_logs (
  id bigint generated always as identity primary key,
  business_id uuid references public.businesses(id) on delete cascade,
  actor text not null check (actor in ('owner','system','ai','cron')),
  action text not null,
  entity_type text,
  entity_id uuid,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index on public.activity_logs (business_id, created_at desc);
create index on public.activity_logs (entity_type, entity_id);

create table public.agent_runs (
  id uuid primary key default gen_random_uuid(),
  business_id uuid references public.businesses(id) on delete cascade,
  job_id uuid,
  agent text not null,
  model text not null,
  status text not null default 'running' check (status in ('running','completed','failed','refused','skipped_budget')),
  input_tokens integer not null default 0,
  output_tokens integer not null default 0,
  cache_read_tokens integer not null default 0,
  cache_write_tokens integer not null default 0,
  cost_usd numeric(12,6) not null default 0,
  duration_ms integer,
  input_hash text,
  request_summary text,
  output jsonb,
  error text,
  created_at timestamptz not null default now()
);
create index on public.agent_runs (business_id, created_at desc);
create index on public.agent_runs (agent, input_hash) where status = 'completed';

-- ---------------------------------------------------------------------
-- Background jobs (PostgreSQL-backed queue)
-- ---------------------------------------------------------------------
create table public.background_jobs (
  id uuid primary key default gen_random_uuid(),
  job_type text not null,
  business_id uuid references public.businesses(id) on delete cascade,
  campaign_id uuid,
  payload jsonb not null default '{}'::jsonb,
  status text not null default 'pending' check (status in ('pending','processing','completed','failed','cancelled')),
  priority integer not null default 0,
  attempts integer not null default 0,
  max_attempts integer not null default 5 check (max_attempts between 1 and 20),
  run_at timestamptz not null default now(),
  locked_by text,
  locked_at timestamptz,
  locked_until timestamptz,
  idempotency_key text,
  last_error text,
  error_details jsonb,
  result jsonb,
  progress jsonb not null default '{}'::jsonb,   -- {done, total, message}
  parent_job_id uuid references public.background_jobs(id) on delete set null,
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  updated_at timestamptz not null default now(),
  foreign key (business_id, campaign_id) references public.campaigns(business_id, id) on delete cascade
);
create unique index background_jobs_idem_uq on public.background_jobs (idempotency_key) where idempotency_key is not null;
create index background_jobs_ready_idx on public.background_jobs (priority desc, run_at) where status = 'pending';
create index background_jobs_lease_idx on public.background_jobs (locked_until) where status = 'processing';
create index on public.background_jobs (business_id, created_at desc);
create trigger trg_jobs_updated before update on public.background_jobs
  for each row execute function public.set_updated_at();

-- Enqueue with idempotency (returns existing job id when key already used)
create or replace function public.enqueue_job(
  p_job_type text,
  p_business_id uuid,
  p_payload jsonb default '{}'::jsonb,
  p_campaign_id uuid default null,
  p_priority integer default 0,
  p_run_at timestamptz default now(),
  p_max_attempts integer default 5,
  p_idempotency_key text default null,
  p_parent_job_id uuid default null
) returns uuid
language plpgsql as $$
declare v_id uuid;
begin
  insert into public.background_jobs (job_type, business_id, campaign_id, payload, priority, run_at, max_attempts, idempotency_key, parent_job_id)
  values (p_job_type, p_business_id, p_campaign_id, coalesce(p_payload, '{}'::jsonb), p_priority, coalesce(p_run_at, now()), p_max_attempts, p_idempotency_key, p_parent_job_id)
  on conflict (idempotency_key) where idempotency_key is not null do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.background_jobs where idempotency_key = p_idempotency_key;
  end if;
  return v_id;
end $$;

-- Claim a batch: pending & due, or processing with an expired lease (crash recovery).
-- Short transaction; the caller does the slow work outside it.
create or replace function public.claim_jobs(
  p_worker text,
  p_limit integer default 5,
  p_lease_seconds integer default 150,
  p_job_types text[] default null
) returns setof public.background_jobs
language plpgsql as $$
begin
  -- jobs whose lease expired after exhausting attempts are failed, not re-run
  update public.background_jobs
     set status = 'failed', completed_at = now(), locked_by = null, locked_until = null,
         last_error = coalesce(last_error, 'lease expired after final attempt')
   where status = 'processing' and locked_until < now() and attempts >= max_attempts;

  return query
  with candidates as (
    select j.id from public.background_jobs j
     where ((j.status = 'pending' and j.run_at <= now())
         or (j.status = 'processing' and j.locked_until < now()))
       and (p_job_types is null or j.job_type = any(p_job_types))
     order by j.priority desc, j.run_at
     limit greatest(p_limit, 0)
     for update skip locked
  )
  update public.background_jobs b
     set status = 'processing',
         locked_by = p_worker,
         locked_at = now(),
         locked_until = now() + make_interval(secs => p_lease_seconds),
         attempts = b.attempts + 1,
         started_at = coalesce(b.started_at, now())
    from candidates c
   where b.id = c.id
  returning b.*;
end $$;

create or replace function public.complete_job(p_id uuid, p_worker text, p_result jsonb default null) returns boolean
language plpgsql as $$
declare v_count integer;
begin
  update public.background_jobs
     set status = 'completed', result = p_result, completed_at = now(),
         locked_by = null, locked_until = null, last_error = null
   where id = p_id and status = 'processing' and locked_by = p_worker;
  get diagnostics v_count = row_count;
  return v_count = 1;
end $$;

-- Fail with exponential backoff: base * 2^(attempts-1), capped at 6h, plus jitter.
create or replace function public.fail_job(
  p_id uuid, p_worker text, p_error text, p_details jsonb default null,
  p_retryable boolean default true, p_base_seconds integer default 30
) returns text
language plpgsql as $$
declare v_job public.background_jobs; v_delay numeric; v_status text;
begin
  select * into v_job from public.background_jobs where id = p_id and locked_by = p_worker and status = 'processing' for update;
  if not found then return 'not_owner'; end if;
  if p_retryable and v_job.attempts < v_job.max_attempts then
    v_delay := least(p_base_seconds * power(2, greatest(v_job.attempts - 1, 0)), 21600) * (0.85 + random() * 0.3);
    update public.background_jobs
       set status = 'pending', run_at = now() + make_interval(secs => v_delay),
           last_error = left(p_error, 4000), error_details = p_details,
           locked_by = null, locked_until = null
     where id = p_id;
    v_status := 'retry_scheduled';
  else
    update public.background_jobs
       set status = 'failed', completed_at = now(), last_error = left(p_error, 4000), error_details = p_details,
           locked_by = null, locked_until = null
     where id = p_id;
    v_status := 'failed';
  end if;
  return v_status;
end $$;

-- Re-queue a job to run again later without counting it as a failure (e.g. rate limit / outside send window)
create or replace function public.defer_job(p_id uuid, p_worker text, p_run_at timestamptz, p_note text default null) returns boolean
language plpgsql as $$
declare v_count integer;
begin
  update public.background_jobs
     set status = 'pending', run_at = p_run_at, attempts = greatest(attempts - 1, 0),
         locked_by = null, locked_until = null,
         progress = progress || jsonb_build_object('deferred_note', p_note)
   where id = p_id and locked_by = p_worker and status = 'processing';
  get diagnostics v_count = row_count;
  return v_count = 1;
end $$;

-- ---------------------------------------------------------------------
-- Deterministic campaign safety rules
-- ---------------------------------------------------------------------

-- Inbound mail on a campaign thread holds the sequence until the reply is classified.
create or replace function public.hold_on_inbound() returns trigger
language plpgsql as $$
begin
  if new.direction = 'inbound' and new.campaign_lead_id is not null then
    update public.campaign_leads set hold = true where id = new.campaign_lead_id;
  end if;
  return new;
end $$;
create trigger trg_hold_on_inbound after insert on public.email_messages
  for each row execute function public.hold_on_inbound();

-- Applying a classification: genuine replies, unsubscribes and bounces stop the sequence;
-- out-of-office / automatic responses release the hold.
create or replace function public.apply_reply_classification() returns trigger
language plpgsql as $$
declare v_reply public.inbox_replies; v_cl public.campaign_leads; v_email text;
begin
  select * into v_reply from public.inbox_replies where id = new.reply_id;
  if v_reply.campaign_lead_id is null then return new; end if;
  select * into v_cl from public.campaign_leads where id = v_reply.campaign_lead_id;

  if new.category in ('out_of_office','automatic_response') then
    update public.campaign_leads set hold = false where id = v_cl.id and status = 'active';
  else
    update public.campaign_leads
       set status = 'stopped', hold = false, next_send_at = null,
           stop_reason = case new.category when 'bounce' then 'bounced' when 'unsubscribe' then 'unsubscribed' else 'replied' end
     where id = v_cl.id and status not in ('stopped','completed');
    update public.email_messages
       set status = 'cancelled', error = 'sequence stopped: ' || new.category
     where campaign_lead_id = v_cl.id and direction = 'outbound' and kind = 'sequence'
       and status in ('draft','approved');
    update public.leads
       set status = case when new.category in ('bounce','unsubscribe') then 'do_not_contact' else 'replied' end
     where id = (select lead_id from public.campaign_leads where id = v_cl.id);

    if new.category in ('unsubscribe','bounce') then
      select c.value into v_email from public.contacts c where c.id = v_cl.contact_id;
      v_email := coalesce(v_email, v_reply.from_email);
      if v_email is not null then
        insert into public.suppression_list (business_id, email, reason, source)
        values (v_reply.business_id,
                v_email, case when new.category = 'unsubscribe' then 'unsubscribe' else 'bounce' end,
                'reply_classification')
        on conflict do nothing;
      end if;
    end if;
  end if;
  return new;
end $$;
create trigger trg_apply_reply_classification after insert on public.reply_classifications
  for each row execute function public.apply_reply_classification();

-- Suppressing an address stops every active sequence to it.
create or replace function public.stop_on_suppression() returns trigger
language plpgsql as $$
begin
  update public.campaign_leads cl
     set status = 'stopped', next_send_at = null, stop_reason = 'suppressed:' || new.reason
    from public.contacts c
   where c.id = cl.contact_id
     and cl.status not in ('stopped','completed')
     and (new.business_id is null or cl.business_id = new.business_id)
     and ((new.email is not null and c.value = new.email) or (new.domain is not null and split_part(c.value, '@', 2)::citext = new.domain));
  update public.email_messages m
     set status = 'cancelled', error = 'recipient suppressed: ' || new.reason
   where m.direction = 'outbound' and m.status in ('draft','approved')
     and (new.business_id is null or m.business_id = new.business_id)
     and ((new.email is not null and m.to_email = new.email) or (new.domain is not null and split_part(m.to_email, '@', 2)::citext = new.domain));
  return new;
end $$;
create trigger trg_stop_on_suppression after insert on public.suppression_list
  for each row execute function public.stop_on_suppression();

-- Count emails sent through a sender identity since a given instant (daily cap enforcement)
create or replace function public.sent_count_since(p_integration_id uuid, p_since timestamptz) returns integer
language sql stable as $$
  select count(*)::int from public.email_messages
   where integration_id = p_integration_id and direction = 'outbound'
     and status in ('sent','sending') and coalesce(sent_at, updated_at) >= p_since;
$$;

create or replace function public.campaign_sent_since(p_campaign_id uuid, p_since timestamptz) returns integer
language sql stable as $$
  select count(*)::int from public.email_messages
   where campaign_id = p_campaign_id and direction = 'outbound'
     and status in ('sent','sending') and coalesce(sent_at, updated_at) >= p_since;
$$;

-- Atomically move one approved message to 'sending' (prevents double-sends)
create or replace function public.lock_message_for_send(p_message_id uuid) returns public.email_messages
language plpgsql as $$
declare v public.email_messages;
begin
  update public.email_messages
     set status = 'sending', send_attempts = send_attempts + 1
   where id = p_message_id and status = 'approved'
  returning * into v;
  return v;
end $$;

-- ---------------------------------------------------------------------
-- Daily analytics snapshots (written by the scheduled analytics job)
-- ---------------------------------------------------------------------
create table public.analytics_daily (
  id uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses(id) on delete cascade,
  day date not null,
  companies_added integer not null default 0,
  leads_added integer not null default 0,
  emails_sent integer not null default 0,
  replies integer not null default 0,
  positive_replies integer not null default 0,
  bounces integer not null default 0,
  unsubscribes integer not null default 0,
  meetings_booked integer not null default 0,
  ai_cost_usd numeric(12,6) not null default 0,
  created_at timestamptz not null default now(),
  unique (business_id, day)
);

-- ---------------------------------------------------------------------
-- Analytics view (actual database activity)
-- ---------------------------------------------------------------------
-- ---------------------------------------------------------------------
-- Direct business foreign keys (isolation + lets the API embed businesses(name))
-- ---------------------------------------------------------------------
alter table public.decision_makers add constraint decision_makers_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.contacts add constraint contacts_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.contact_verifications add constraint contact_verifications_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.leads add constraint leads_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.lead_scores add constraint lead_scores_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.prospect_research add constraint prospect_research_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.campaign_settings add constraint campaign_settings_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.email_sequences add constraint email_sequences_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.email_sequence_steps add constraint email_sequence_steps_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.campaign_leads add constraint campaign_leads_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.inbox_replies add constraint inbox_replies_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;
alter table public.reply_classifications add constraint reply_classifications_business_fk foreign key (business_id) references public.businesses(id) on delete cascade;

create or replace view public.campaign_stats with (security_invoker = true) as
select
  c.id as campaign_id,
  c.business_id,
  c.name,
  c.status,
  c.industry,
  (select count(*) from public.campaign_leads cl where cl.campaign_id = c.id) as leads,
  (select count(*) from public.campaign_leads cl where cl.campaign_id = c.id and cl.current_step >= 1) as contacted,
  (select count(*) from public.email_messages m where m.campaign_id = c.id and m.direction = 'outbound' and m.status = 'sent') as sent,
  (select count(*) from public.email_messages m where m.campaign_id = c.id and m.direction = 'outbound' and m.status in ('draft','approved')) as queued,
  (select count(distinct r.campaign_lead_id) from public.inbox_replies r
     join public.reply_classifications rc on rc.reply_id = r.id
     join public.campaign_leads cl on cl.id = r.campaign_lead_id
    where cl.campaign_id = c.id and rc.category not in ('out_of_office','automatic_response','bounce')) as replied,
  (select count(distinct r.campaign_lead_id) from public.inbox_replies r
     join public.reply_classifications rc on rc.reply_id = r.id
     join public.campaign_leads cl on cl.id = r.campaign_lead_id
    where cl.campaign_id = c.id and rc.category in ('interested','pricing_request','more_information','meeting_requested','referral')) as positive,
  (select count(*) from public.campaign_leads cl where cl.campaign_id = c.id and cl.stop_reason = 'bounced') as bounced,
  (select count(*) from public.campaign_leads cl where cl.campaign_id = c.id and cl.stop_reason = 'unsubscribed') as unsubscribed,
  (select count(*) from public.meetings mt where mt.campaign_id = c.id and mt.status = 'booked') as meetings
from public.campaigns c;

-- ---------------------------------------------------------------------
-- Row Level Security: owner only
-- ---------------------------------------------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'app_owner','application_settings','integrations','businesses','business_knowledge','crawl_cache',
    'research_reports','competitors','icp_segments','companies','decision_makers','contacts',
    'contact_verifications','leads','lead_scores','prospect_research','email_templates','campaigns',
    'campaign_settings','email_sequences','email_sequence_steps','campaign_leads','email_threads',
    'email_messages','inbox_replies','reply_classifications','meetings','suppression_list',
    'activity_logs','agent_runs','background_jobs','analytics_daily'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('alter table public.%I force row level security', t);
    execute format('create policy owner_all on public.%I for all to authenticated using (public.is_owner()) with check (public.is_owner())', t);
  end loop;
end $$;

-- OAuth tokens / API keys never leave the server: API roles get no access to integrations at all.
revoke all on public.integrations from anon, authenticated;
-- Queue / safety functions are for the service role only.
revoke execute on function public.enqueue_job(text, uuid, jsonb, uuid, integer, timestamptz, integer, text, uuid) from public, anon, authenticated;
revoke execute on function public.claim_jobs(text, integer, integer, text[]) from public, anon, authenticated;
revoke execute on function public.complete_job(uuid, text, jsonb) from public, anon, authenticated;
revoke execute on function public.fail_job(uuid, text, text, jsonb, boolean, integer) from public, anon, authenticated;
revoke execute on function public.defer_job(uuid, text, timestamptz, text) from public, anon, authenticated;
revoke execute on function public.lock_message_for_send(uuid) from public, anon, authenticated;
revoke execute on function public.is_suppressed(uuid, text) from public, anon, authenticated;
revoke execute on function public.sent_count_since(uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public.campaign_sent_since(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.enqueue_job(text, uuid, jsonb, uuid, integer, timestamptz, integer, text, uuid), public.claim_jobs(text, integer, integer, text[]),
  public.complete_job(uuid, text, jsonb), public.fail_job(uuid, text, text, jsonb, boolean, integer), public.defer_job(uuid, text, timestamptz, text),
  public.lock_message_for_send(uuid), public.is_suppressed(uuid, text), public.sent_count_since(uuid, timestamptz), public.campaign_sent_since(uuid, timestamptz)
  to service_role;
