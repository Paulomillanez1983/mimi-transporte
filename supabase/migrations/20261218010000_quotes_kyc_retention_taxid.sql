-- 20261218010000_quotes_kyc_retention_taxid.sql
-- 1) Cotizaciones (modelo QUOTE): el prestador presupuesta, el cliente acepta,
--    y el pedido pasa a tener precio de prestador + 40% MIMIGO (postpago).
-- 2) CUIT/CUIL unico (kyc_tax_id_hash) entre cuentas de prestador.
-- 3) Retencion KYC: anonimiza OCR / resultado a los 90 dias (cron diario).

begin;

create table if not exists public.svc_service_quotes (
  id uuid primary key default gen_random_uuid(),
  request_id uuid not null references public.svc_requests(id) on delete cascade,
  provider_id uuid not null references public.svc_providers(id) on delete cascade,
  amount numeric(12,2) not null check (amount > 0),
  currency text not null default 'ARS',
  eta_text text,
  notes text,
  status text not null default 'SENT' check (status in ('SENT', 'ACCEPTED', 'DECLINED', 'EXPIRED')),
  expires_at timestamptz not null default (now() + interval '48 hours'),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create unique index if not exists svc_service_quotes_one_sent_per_request
  on public.svc_service_quotes (request_id) where status = 'SENT';
create index if not exists svc_service_quotes_request_idx on public.svc_service_quotes (request_id, created_at desc);

alter table public.svc_service_quotes enable row level security;

drop policy if exists svc_service_quotes_participants_read on public.svc_service_quotes;
create policy svc_service_quotes_participants_read
  on public.svc_service_quotes
  for select to authenticated
  using (
    exists (
      select 1 from public.svc_requests r
      where r.id = svc_service_quotes.request_id and r.client_user_id = auth.uid()
    )
    or exists (
      select 1 from public.svc_providers p
      where p.id = svc_service_quotes.provider_id and p.user_id = auth.uid()
    )
  );

revoke all on public.svc_service_quotes from anon;
grant select on public.svc_service_quotes to authenticated;

create unique index if not exists svc_providers_kyc_tax_id_hash_uniq
  on public.svc_providers (kyc_tax_id_hash) where kyc_tax_id_hash is not null;

create or replace function public.svc_purge_kyc_personal_data()
returns integer
language plpgsql security definer set search_path = public
as $fn$
declare v_count integer := 0;
begin
  update public.svc_provider_identity_checks
     set ocr_text = null,
         raw_result = null,
         dni_number_detected = null,
         updated_at = now()
   where created_at < now() - interval '90 days'
     and (ocr_text is not null or raw_result is not null or dni_number_detected is not null);
  get diagnostics v_count = row_count;
  return v_count;
end;
$fn$;

revoke all on function public.svc_purge_kyc_personal_data() from public, anon, authenticated;

do $$
begin
  perform cron.unschedule('mimi-purga-kyc');
exception when others then null;
end $$;

select cron.schedule('mimi-purga-kyc', '20 4 * * *', $$select public.svc_purge_kyc_personal_data()$$);

commit;
