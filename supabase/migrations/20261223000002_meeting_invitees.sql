-- People from each business (e.g. its sales lead) who are invited to every meeting booked for that business.
alter table public.businesses add column if not exists meeting_invitees text[] not null default '{}';
