-- Partial unique indexes on public.invoices (supports BUG-01 / BUG-06 idempotency and 23505 handling).
-- Run manually in Supabase Dashboard -> SQL Editor before deploy.
-- Live table currently has non-unique indexes idx_invoices_payment and invoices_book_order_id_idx;
-- invoice_number already has UNIQUE constraint invoices_invoice_number_key.

CREATE UNIQUE INDEX IF NOT EXISTS invoices_payment_id_key
  ON public.invoices (payment_id)
  WHERE payment_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS invoices_book_order_id_key
  ON public.invoices (book_order_id)
  WHERE book_order_id IS NOT NULL;

-- Optional cleanup once the partial unique indexes above are created:
-- DROP INDEX IF EXISTS public.idx_invoices_payment;
-- DROP INDEX IF EXISTS public.invoices_book_order_id_idx;
