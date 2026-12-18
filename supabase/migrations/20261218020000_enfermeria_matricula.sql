-- 20261218020000_enfermeria_matricula.sql
-- Enfermeria: licencia/matricula verificada manualmente por un admin, con evidencia.
begin;

create table if not exists public.svc_provider_licenses (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references public.svc_providers(id) on delete cascade,
  license_type text not null default 'ENFERMERIA',
  license_number text not null,
  jurisdiction text not null default 'Cordoba',
  registry_source text,
  status text not null default 'PENDING' check (status in ('PENDING', 'VERIFIED', 'REJECTED')),
  provider_evidence_path text,
  admin_evidence_path text,
  registry_result_text text,
  registry_url text,
  review_notes text,
  verified_at timestamptz,
  verified_by uuid,
  verified_by_email text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists svc_provider_licenses_provider_idx on public.svc_provider_licenses (provider_id, created_at desc);

alter table public.svc_provider_licenses enable row level security;

drop policy if exists svc_provider_licenses_self_read on public.svc_provider_licenses;
create policy svc_provider_licenses_self_read
  on public.svc_provider_licenses
  for select to authenticated
  using (provider_id = public.svc_get_provider_id_by_user(auth.uid()));

revoke all on public.svc_provider_licenses from anon;
grant select on public.svc_provider_licenses to authenticated;
grant all on public.svc_provider_licenses to service_role;

update public.svc_categories
   set active = true,
       sort_order = 4,
       name = 'Enfermería a domicilio',
       description = 'Atención de enfermería en casa por hora. Requiere matrícula profesional verificada.',
       requires_professional_license = true,
       updated_at = now()
 where code = 'ENFERMERIA';

commit;
