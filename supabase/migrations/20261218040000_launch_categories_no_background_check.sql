-- 20261218040000_launch_categories_no_background_check.sql
-- Las 4 categorias del lanzamiento (por hora) no exigen antecedentes penales:
-- se limpia requires_background_check para que el servicio no quede marcado como
-- "Requiere validacion" en el panel del prestador. Enfermeria mantiene
-- requires_professional_license = true (se valida matricula manualmente).

update public.svc_categories
set requires_background_check = false, updated_at = now()
where code in ('LIMPIEZA', 'CUIDADO_ADULTOS', 'CUIDADO_NINOS', 'ENFERMERIA')
  and requires_background_check = true;
