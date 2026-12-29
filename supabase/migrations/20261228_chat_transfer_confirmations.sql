-- Potwierdzenia przelewów i prośby o wysyłkę z czatu "Edzio" (services/agent/transferConfirmations.js).
-- Uruchom RĘCZNIE w Supabase Dashboard → SQL Editor (projekt nie ma migratora).
create table if not exists public.chat_transfer_confirmations (
  id                bigint generated always as identity primary key,
  created_at        timestamptz not null default now(),
  kind              text not null check (kind in ('confirmation', 'shipping_reminder')),
  order_kind        text not null check (order_kind in ('book', 'course')),
  order_id          text not null,           -- book_orders.id albo payments.id
  order_number      text,
  confirmation_text text,                    -- treść wklejona przez klienta
  file_type         text check (file_type in ('application/pdf', 'image/png', 'image/jpeg')),
  file_base64       text,                    -- plik do 3 MB
  analysis          jsonb not null default '{}'::jsonb,
  status            text not null check (status in ('pending', 'approved', 'rejected', 'noted')),
  approved_at       timestamptz,
  approved_by       text,
  emails            jsonb not null default '[]'::jsonb  -- stan przypomnień do zespołu
);

create index if not exists chat_transfer_confirmations_order_idx
  on public.chat_transfer_confirmations (order_id, created_at desc);

-- Dane bankowe klientów: dostęp wyłącznie przez service key (panel).
alter table public.chat_transfer_confirmations enable row level security;
revoke all on table public.chat_transfer_confirmations from anon, authenticated;
