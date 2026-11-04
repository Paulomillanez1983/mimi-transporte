-- 20261104150000_provider_commission_debt_and_blocking.sql
-- Control de saldo deudor de comisiones para cobro en mano y bloqueo automático de prestadores morosos.
--
-- REGLA DE NEGOCIO:
-- 1. Cuando el cliente le paga al prestador en mano (efectivo / transferencia directa), la plataforma
--    computa la comisión devengada (platform_fee) como deuda del prestador.
-- 2. Si la deuda acumulada del prestador supera su límite (debt_limit, por defecto $5.000 ARS),
--    la cuenta del prestador se bloquea automáticamente (blocked = true, status = 'OFFLINE').
-- 3. Cuando el prestador abona su comisión a la plataforma, se descuenta la deuda y,
--    si queda por debajo del límite, se desbloquea automáticamente.

begin;

-- 1. Columnas de deuda de comisión en svc_providers
alter table public.svc_providers
  add column if not exists commission_debt numeric(12,2) not null default 0.00,
  add column if not exists debt_limit numeric(12,2) not null default 5000.00,
  add column if not exists debt_blocked_at timestamptz,
  add column if not exists last_commission_payment_at timestamptz;

-- 2. Función atómica para acumular comisión de un servicio completado en efectivo
create or replace function public.svc_accumulate_provider_commission_debt(
  p_provider_id uuid,
  p_fee_amount numeric,
  p_request_id uuid default null
)
returns record
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_provider public.svc_providers%rowtype;
  v_new_debt numeric(12,2);
  v_was_blocked boolean;
  v_res record;
begin
  if p_provider_id is null or p_fee_amount is null or p_fee_amount <= 0 then
    select false as blocked, 0.00::numeric as current_debt into v_res;
    return v_res;
  end if;

  select * into v_provider
  from public.svc_providers
  where id = p_provider_id
  for update;

  if not found then
    raise exception 'PROVIDER_NOT_FOUND';
  end if;

  v_new_debt := v_provider.commission_debt + p_fee_amount;
  v_was_blocked := v_provider.blocked;

  if v_new_debt > v_provider.debt_limit then
    update public.svc_providers
    set commission_debt = v_new_debt,
        blocked = true,
        debt_blocked_at = coalesce(debt_blocked_at, now()),
        status = case when status in ('ONLINE_IDLE', 'OFFLINE') then 'OFFLINE' else status end,
        updated_at = now()
    where id = p_provider_id;

    select true as blocked, v_new_debt as current_debt into v_res;
  else
    update public.svc_providers
    set commission_debt = v_new_debt,
        updated_at = now()
    where id = p_provider_id;

    select v_was_blocked as blocked, v_new_debt as current_debt into v_res;
  end if;

  return v_res;
end;
$$;

-- 3. Función atómica para registrar el pago de comisión del prestador y desbloquearlo
create or replace function public.svc_settle_provider_commission_debt(
  p_provider_id uuid,
  p_amount_paid numeric,
  p_payment_reference text default null
)
returns record
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_provider public.svc_providers%rowtype;
  v_new_debt numeric(12,2);
  v_unblocked boolean := false;
  v_res record;
begin
  if p_provider_id is null or p_amount_paid is null or p_amount_paid <= 0 then
    raise exception 'INVALID_PAYMENT_AMOUNT';
  end if;

  select * into v_provider
  from public.svc_providers
  where id = p_provider_id
  for update;

  if not found then
    raise exception 'PROVIDER_NOT_FOUND';
  end if;

  v_new_debt := greatest(0.00, v_provider.commission_debt - p_amount_paid);

  -- Si estaba bloqueado por deuda y ahora la deuda está dentro del límite permitido
  if v_provider.blocked = true and v_new_debt <= v_provider.debt_limit and v_provider.debt_blocked_at is not null then
    update public.svc_providers
    set commission_debt = v_new_debt,
        blocked = false,
        debt_blocked_at = null,
        last_commission_payment_at = now(),
        updated_at = now()
    where id = p_provider_id;
    v_unblocked := true;
  else
    update public.svc_providers
    set commission_debt = v_new_debt,
        last_commission_payment_at = now(),
        updated_at = now()
    where id = p_provider_id;
  end if;

  select v_new_debt as remaining_debt, v_unblocked as was_unblocked into v_res;
  return v_res;
end;
$$;

-- 4. Permisos de seguridad (solo service_role puede mutar la deuda)
revoke all on function public.svc_accumulate_provider_commission_debt(uuid, numeric, uuid) from public, anon, authenticated;
grant execute on function public.svc_accumulate_provider_commission_debt(uuid, numeric, uuid) to service_role;

revoke all on function public.svc_settle_provider_commission_debt(uuid, numeric, text) from public, anon, authenticated;
grant execute on function public.svc_settle_provider_commission_debt(uuid, numeric, text) to service_role;

commit;
