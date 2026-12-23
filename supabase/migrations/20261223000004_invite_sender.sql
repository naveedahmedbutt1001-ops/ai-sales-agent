-- One mailbox sends meeting invites for every business (falls back to the business's own sender when unset).
alter table public.application_settings add column if not exists invite_sender_integration_id uuid references public.integrations(id) on delete set null;
