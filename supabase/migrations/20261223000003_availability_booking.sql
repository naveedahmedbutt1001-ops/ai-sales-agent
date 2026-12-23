-- Booking without a connected calendar: each business sets its own available days and hours,
-- and approved meetings are sent as emailed calendar invites (.ics) from the business's mailbox.
alter table public.businesses add column if not exists booking_mode text not null default 'email_invite'
  check (booking_mode in ('email_invite', 'calendar'));
alter table public.businesses add column if not exists availability jsonb not null default
  '{"days":[1,2,3,4,5],"start":"09:00","end":"17:00","duration":30,"min_notice_hours":4,"horizon_days":14}'::jsonb;
-- Your own address, always invited to every meeting (e.g. the work calendar you use day to day).
alter table public.application_settings add column if not exists meeting_owner_email text;
alter table public.meetings add column if not exists booking_method text;
alter table public.meetings add column if not exists ics_uid text;
alter table public.meetings add column if not exists ics_sequence integer not null default 0;
alter table public.meetings add column if not exists invite_message_id text;
alter table public.meetings add column if not exists sender_integration_id uuid references public.integrations(id) on delete set null;
