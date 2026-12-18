-- 20261218000000_commission_debt_postpaid.sql
-- Modelo postpago: comision 40% sobre la tarifa del prestador.
-- El cliente paga al prestador (efectivo / transferencia / MP directo) y el prestador
-- acumula deuda de comision. Tolerancia: 2 trabajos impagos; al segundo, queda bloqueado
-- para nuevas solicitudes hasta pagar.
-- Aplicada en vivo el 18/12/2026 via Management API (SQL editor) por no estar registrada
-- la version anterior en supabase_migrations.schema_migrations.

begin;

alter table public.svc_providers
  add column if not exists commission_balance numeric(12,2) not null default 0,
  add column if not exists commission_unpaid_jobs integer not null default 0,
  add column if not exists commission_blocked boolean not null default false,
  add column if not exists commission_updated_at timestamptz;

comment on column public.svc_providers.commission_balance is 'Comision adeudada a MIMIGO (40% de la tarifa del prestador por trabajos completados).';
comment on column public.svc_providers.commission_unpaid_jobs is 'Trabajos completados con comision impaga. Tope de tolerancia: 2.';
comment on column public.svc_providers.commission_blocked is 'true = no recibe nuevas solicitudes hasta pagar la comision.';

create or replace function public.svc_provider_add_commission_debt(p_provider_id uuid, p_amount numeric)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_balance numeric;
  v_jobs integer;
  v_block boolean;
  v_tolerance constant integer := 2;
begin
  if p_amount is null or p_amount <= 0 then
    return jsonb_build_object('ok', false, 'error', 'invalid_amount');
  end if;

  update public.svc_providers
     set commission_balance = coalesce(commission_balance, 0) + round(p_amount, 2),
         commission_unpaid_jobs = coalesce(commission_unpaid_jobs, 0) + 1,
         commission_updated_at = now()
   where id = p_provider_id
   returning commission_balance, commission_unpaid_jobs into v_balance, v_jobs;

  if not found then
    return jsonb_build_object('ok', false, 'error', 'provider_not_found');
  end if;

  v_block := v_jobs >= v_tolerance;
  if v_block then
    update public.svc_providers
       set commission_blocked = true,
           commission_updated_at = now()
     where id = p_provider_id;
  end if;

  return jsonb_build_object('ok', true, 'balance', v_balance, 'unpaid_jobs', v_jobs, 'blocked', v_block);
end;
$function$;

revoke all on function public.svc_provider_add_commission_debt(uuid, numeric) from public, anon, authenticated;
grant execute on function public.svc_provider_add_commission_debt(uuid, numeric) to service_role;

create or replace function public.svc_provider_settle_commission(p_provider_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_prev numeric;
begin
  select commission_balance into v_prev from public.svc_providers where id = p_provider_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'provider_not_found');
  end if;

  update public.svc_providers
     set commission_balance = 0,
         commission_unpaid_jobs = 0,
         commission_blocked = false,
         commission_updated_at = now()
   where id = p_provider_id;

  return jsonb_build_object('ok', true, 'settled', coalesce(v_prev, 0));
end;
$function$;

revoke all on function public.svc_provider_settle_commission(uuid) from public, anon, authenticated;
grant execute on function public.svc_provider_settle_commission(uuid) to service_role;

-- El prestador que recibio la oferta puede leer el pedido (direccion, notas, precio, metadata)
-- para poder decidir y para ver las fotos. Antes solo lo veia aceptado o admin.
drop policy if exists svc_requests_provider_offer_read on public.svc_requests;
create policy svc_requests_provider_offer_read
  on public.svc_requests
  for select to authenticated
  using (
    exists (
      select 1
      from public.svc_request_offers o
      where o.request_id = svc_requests.id
        and o.provider_id = public.svc_get_provider_id_by_user(auth.uid())
    )
  );

-- Fotos del pedido: ademas del dueno, el prestador que recibio la oferta puede leerlas.
drop policy if exists "svc_request_photos: dueno y destinatarios" on public.svc_request_photos;
create policy "svc_request_photos: dueno y destinatarios"
  on public.svc_request_photos for select to authenticated
  using (
    created_by = auth.uid()
    or exists (
      select 1
      from public.svc_request_offers o
      join public.svc_providers p on p.id = o.provider_id
      where o.request_id = svc_request_photos.request_id
        and p.user_id = auth.uid()
    )
  );

drop policy if exists "fotos pedido: destinatarios leen" on storage.objects;
create policy "fotos pedido: destinatarios leen"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'service-request-photos'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or exists (
        select 1
        from public.svc_request_offers o
        join public.svc_providers p on p.id = o.provider_id
        where o.request_id::text = (storage.foldername(name))[2]
          and p.user_id = auth.uid()
      )
    )
  );

commit;
