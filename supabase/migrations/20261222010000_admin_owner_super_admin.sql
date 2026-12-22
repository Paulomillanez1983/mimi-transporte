-- 20261222010000_admin_owner_super_admin.sql
-- El dueño quedaba con rol ADMIN y las funciones de Finanzas (admin-payment-provider-config,
-- admin-provider-payout-accounts) exigen SUPERADMIN / SUPER_ADMIN / FINANCE_ADMIN, por lo que
-- el panel de Finanzas devolvia 403. Se promueve la cuenta dueña activa a SUPER_ADMIN.

update public.admin_users
set role = 'SUPER_ADMIN'
where user_id = 'deafab68-e75f-457d-a83b-b540b6a6ca35'
  and active = true
  and upper(role) = 'ADMIN';
