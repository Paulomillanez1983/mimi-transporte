-- 20261222000000_expiry_cron_and_category_cleanup.sql
-- 1) Job de expiración: `svc_expire_stale_service_requests` existía desde septiembre pero
--    ningún cron la llamaba, así que las ofertas vencidas quedaban PENDING y la solicitud
--    activa del cliente no se liberaba (índice ux_svc_active_request_per_client).
-- 2) Limpieza de categorías basura creadas automáticamente desde texto libre por el viejo
--    buscador con IA (quedaron inactivas, con códigos como PROSTI o NECESITO). Solo se
--    borran las que nunca se usaron (sin ofertas ni pedidos asociados).

do $$
begin
  if not exists (select 1 from cron.job where jobname = 'mimi-expirar-solicitudes') then
    perform cron.schedule(
      'mimi-expirar-solicitudes',
      '*/10 * * * *',
      'select public.svc_expire_stale_service_requests(200)'
    );
  end if;
end
$$;

-- Algunas categorías basura son "madre" de otras: primero se corta ese vínculo.
update public.svc_categories
set parent_category_id = null
where parent_category_id in (
  select c.id
  from public.svc_categories c
  where c.active = false
    and c.auto_created = true
    and not exists (select 1 from public.svc_provider_service_offerings o where o.category_id = c.id)
    and not exists (select 1 from public.svc_requests r where r.category_id = c.id)
    and not exists (select 1 from public.svc_provider_pricing p where p.category_id = c.id)
);

delete from public.svc_categories c
where c.active = false
  and c.auto_created = true
  and not exists (
    select 1 from public.svc_provider_service_offerings o where o.category_id = c.id
  )
  and not exists (
    select 1 from public.svc_requests r where r.category_id = c.id
  )
  and not exists (
    select 1 from public.svc_provider_pricing p where p.category_id = c.id
  );
