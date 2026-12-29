-- INF-02: Admin action audit trail (login, settings, payments/invoices, admin/role changes).
-- Never stores secrets, tokens, passwords, TOTP secrets, or raw request bodies.
-- Run manually in Supabase Dashboard -> SQL Editor before deploy.

CREATE TABLE IF NOT EXISTS public.audit_logs (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  created_at  timestamptz NOT NULL DEFAULT now(),
  actor_email text,
  actor_type  text NOT NULL DEFAULT 'admin'
              CHECK (actor_type IN ('admin', 'system')),
  action      text NOT NULL,
  target_type text,
  target_id   text,
  status      text NOT NULL DEFAULT 'success'
              CHECK (status IN ('success', 'failure')),
  ip          text,
  user_agent  text,
  metadata    jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE INDEX IF NOT EXISTS audit_logs_created_at_idx
  ON public.audit_logs (created_at DESC);

CREATE INDEX IF NOT EXISTS audit_logs_actor_email_idx
  ON public.audit_logs (actor_email, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_logs_action_idx
  ON public.audit_logs (action, created_at DESC);

CREATE INDEX IF NOT EXISTS audit_logs_target_idx
  ON public.audit_logs (target_type, target_id)
  WHERE target_type IS NOT NULL;

-- RLS enabled with no anon/authenticated policies -> service_role only.
ALTER TABLE public.audit_logs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.audit_logs FROM anon, authenticated;
