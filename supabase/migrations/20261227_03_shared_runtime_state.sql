-- INF-01: Shared runtime state for multi-instance deployment (no Redis required).
-- Covers:
--   1. admin_users.last_totp_step       -> cross-instance TOTP replay protection (routes/auth.js)
--   2. public.runtime_state             -> shared EmailQueue cooldown state (services/emailQueue.js)
--   3. public.agent_daily_budget + RPCs -> shared AI daily spend & escalation cap (services/agent/budget.js)
--   4. public.invoice_sequences + RPC   -> cross-instance invoice sequence allocation (services/payments.js)
-- Run manually in Supabase Dashboard -> SQL Editor before deploy.

-- 1. Cross-instance TOTP replay protection
ALTER TABLE public.admin_users
  ADD COLUMN IF NOT EXISTS last_totp_step bigint;

-- 2. Shared key-value runtime state (EmailQueue cooldown, etc.)
CREATE TABLE IF NOT EXISTS public.runtime_state (
  key        text PRIMARY KEY,
  value      jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.runtime_state ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.runtime_state FROM anon, authenticated;

-- 3. Shared AI agent daily budget & escalation counter (Europe/Warsaw day key)
CREATE TABLE IF NOT EXISTS public.agent_daily_budget (
  day         text PRIMARY KEY,
  spent_usd   numeric(12,6) NOT NULL DEFAULT 0 CHECK (spent_usd >= 0),
  escalations integer NOT NULL DEFAULT 0 CHECK (escalations >= 0),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.agent_daily_budget ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.agent_daily_budget FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.agent_budget_add_spend(
  p_day text,
  p_delta_usd numeric
)
RETURNS numeric
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_total numeric(12,6);
BEGIN
  INSERT INTO public.agent_daily_budget (day, spent_usd, updated_at)
  VALUES (p_day, GREATEST(0, COALESCE(p_delta_usd, 0)), now())
  ON CONFLICT (day) DO UPDATE
    SET spent_usd = public.agent_daily_budget.spent_usd + GREATEST(0, COALESCE(p_delta_usd, 0)),
        updated_at = now()
  RETURNING spent_usd INTO v_total;
  RETURN v_total;
END;
$$;

CREATE OR REPLACE FUNCTION public.agent_budget_consume_escalation(
  p_day text,
  p_limit integer,
  p_floor integer DEFAULT 0
)
RETURNS TABLE(allowed boolean, current_count integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_count integer;
BEGIN
  INSERT INTO public.agent_daily_budget (day, escalations, updated_at)
  VALUES (p_day, GREATEST(0, COALESCE(p_floor, 0)), now())
  ON CONFLICT (day) DO UPDATE
    SET escalations = GREATEST(public.agent_daily_budget.escalations, GREATEST(0, COALESCE(p_floor, 0))),
        updated_at = now();

  SELECT escalations INTO v_count
  FROM public.agent_daily_budget
  WHERE day = p_day
  FOR UPDATE;

  IF v_count >= p_limit THEN
    RETURN QUERY SELECT false, v_count;
    RETURN;
  END IF;

  UPDATE public.agent_daily_budget
  SET escalations = v_count + 1,
      updated_at = now()
  WHERE day = p_day
  RETURNING escalations INTO v_count;

  RETURN QUERY SELECT true, v_count;
END;
$$;

REVOKE ALL ON FUNCTION public.agent_budget_add_spend(text, numeric) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.agent_budget_consume_escalation(text, integer, integer) FROM PUBLIC, anon, authenticated;

-- 4. Shared per-year invoice sequence allocation (advisory-locked in Postgres)
CREATE TABLE IF NOT EXISTS public.invoice_sequences (
  year       integer PRIMARY KEY,
  last_seq   integer NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.invoice_sequences ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.invoice_sequences FROM anon, authenticated;

CREATE OR REPLACE FUNCTION public.allocate_invoice_sequence(p_year integer)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_db_max integer;
  v_next   integer;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('ceea_invoice_seq:' || p_year::text));

  SELECT COALESCE(MAX(
    CASE
      WHEN invoice_number ~ ('^FV/' || p_year::text || '/[0-9]+$')
      THEN NULLIF(split_part(invoice_number, '/', 3), '')::integer
      ELSE NULL
    END
  ), 0)
  INTO v_db_max
  FROM public.invoices;

  INSERT INTO public.invoice_sequences (year, last_seq, updated_at)
  VALUES (p_year, v_db_max + 1, now())
  ON CONFLICT (year) DO UPDATE
    SET last_seq = GREATEST(public.invoice_sequences.last_seq, v_db_max) + 1,
        updated_at = now()
  RETURNING last_seq INTO v_next;

  RETURN v_next;
END;
$$;

REVOKE ALL ON FUNCTION public.allocate_invoice_sequence(integer) FROM PUBLIC, anon, authenticated;
