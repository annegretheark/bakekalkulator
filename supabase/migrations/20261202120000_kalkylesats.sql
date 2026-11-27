-- =====================================================================
-- Rett i lomma – Matkalkulator
-- Migrasjon 11: Lønn og timekostnad bare for eier og administrator,
-- med en felles kalkylesats for medlemmer
--
-- Etter migrasjon 10 kunne medlemmer fortsatt lese ferdig timekostnad per
-- rolle i cost_settings, og den røper timelønnen. Nå:
--  * cost_settings.staffRoles har bare id og navn.
--  * Timekostnad og lønnsdetaljer finnes bare i staff_wages (eier/admin).
--  * cost_settings.calculationRate: felles kalkylesats (kr/time) som
--    administrator setter. Medlemmer regner personalkostnad med denne, slik
--    at de ser totalkostnad og margin uten å kunne utlede den enkeltes lønn.
--    0 = personal tas ikke med for medlemmer.
-- Eksisterende data beholdes. Krever migrasjon 10.
-- =====================================================================

-- Roller slik medlemmer ser dem: bare id og navn
create or replace function public.staff_roles_public(roles jsonb)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
    'id', left(coalesce(x ->> 'id', ''), 100),
    'name', left(coalesce(x ->> 'name', ''), 200)
  )), '[]'::jsonb)
  from jsonb_array_elements(case when jsonb_typeof(roles) = 'array' then roles else '[]'::jsonb end) x
  where jsonb_typeof(x) = 'object';
$$;
revoke all on function public.staff_roles_public(jsonb) from public, anon, authenticated;

-- Kalkylesats: ikke-negativt tall, ellers 0
create or replace function public.clean_calculation_rate(v jsonb)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case when jsonb_typeof(v) = 'number' and (v #>> '{}')::numeric between 0 and 100000
              then round((v #>> '{}')::numeric, 2) else 0 end;
$$;
revoke all on function public.clean_calculation_rate(jsonb) from public, anon, authenticated;

-- Fjern timekostnad fra det medlemmer kan lese, og sett kalkylesats 0 der den mangler
update public.cost_settings c
   set settings = c.settings
     || jsonb_build_object('staffRoles', public.staff_roles_public(c.settings -> 'staffRoles'))
     || jsonb_build_object('calculationRate', public.clean_calculation_rate(c.settings -> 'calculationRate'));

create or replace function public.save_cost_settings(org uuid, settings jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_roles jsonb := case when jsonb_typeof(settings -> 'staffRoles') = 'array' then settings -> 'staffRoles' else '[]'::jsonb end;
begin
  if not public.has_org_role(org, array['owner', 'admin']::public.organization_role[]) then
    raise exception using errcode = '42501', message = 'FORBIDDEN: Bare eier eller administrator kan endre personal- og driftskostnader.';
  end if;
  if jsonb_typeof(coalesce(settings, 'null'::jsonb)) <> 'object' then
    raise exception using errcode = 'P0001', message = 'INVALID: Ugyldige kostnadsinnstillinger.';
  end if;
  insert into public.staff_wages (organization_id, roles)
  values (org, v_roles)
  on conflict (organization_id) do update set roles = excluded.roles;

  insert into public.cost_settings (organization_id, settings)
  values (org, settings
    || jsonb_build_object('staffRoles', public.staff_roles_public(v_roles))
    || jsonb_build_object('calculationRate', public.clean_calculation_rate(settings -> 'calculationRate')))
  on conflict (organization_id) do update set settings = excluded.settings;
end;
$$;

-- staff_role_hourly_cost brukes ikke lenger av databasen, men beholdes (ingen klienttilgang)
