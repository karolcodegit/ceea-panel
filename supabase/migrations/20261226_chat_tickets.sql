-- Zgłoszenia eskalowane z czatu "Edzio" na ceea.org.pl
-- (POST /ceea-poznan-admin/agent/escalate, obsługa w panelu: /zgloszenia).
-- Uruchom RĘCZNIE w Supabase Dashboard → SQL Editor (projekt nie ma migratora).
create table if not exists public.chat_tickets (
  id              bigint generated always as identity primary key,
  created_at      timestamptz not null default now(),
  contact         text,                    -- e-mail/telefon zostawiony przez użytkownika
  transcript      jsonb,                   -- rozmowa [{role, content}]
  escalate_reason text,                    -- powód eskalacji od AI (opcjonalnie)
  status          text not null default 'new'
                  check (status in ('new', 'assigned', 'resolved')),
  assigned_to     text,                    -- przydzielona osoba (CHAT_ESCALATION_EMAIL)
  assigned_at     timestamptz,
  resolved_at     timestamptz,
  resolution_note text
);

create index if not exists chat_tickets_status_idx
  on public.chat_tickets (status, created_at desc);

-- Dostęp wyłącznie przez service key (panel); anon key nie widzi zgłoszeń.
alter table public.chat_tickets enable row level security;
revoke all on table public.chat_tickets from anon, authenticated;
