-- 20261218030000_payments_context_commission.sql
-- Permitir pagos de comision del prestador (context_type = COMMISSION_PAYMENT).
begin;
alter table public.payments drop constraint if exists payments_context_type_check;
alter table public.payments add constraint payments_context_type_check
  check (context_type = any (array['SERVICE_REQUEST'::text, 'TRANSPORT_TRIP'::text, 'TRANSPORT_QUOTE'::text, 'COMMISSION_PAYMENT'::text]));
commit;
