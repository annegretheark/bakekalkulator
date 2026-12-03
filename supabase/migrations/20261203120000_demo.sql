-- =====================================================================
-- Rett i lomma – Matkalkulator
-- Migrasjon 12: Demobedrifter
--
-- * organizations.is_demo / demo_kind / demo_expires_at. Kan bare settes av
--   create_demo_organization (klienten har ikke oppdateringsrett på kolonnene).
-- * Én demo av hver type per bruker (unik indeks), så gjentatt innlasting
--   aldri gir dubletter.
-- * Demo får Business Plus i 30 dager (ingen betaling). Utløpte demoer slettes
--   av delete_expired_demos (pg_cron/service_role) og når brukeren lager en ny.
-- * load_demo_data tømmer og fyller BARE en demobedrift som brukeren selv har
--   laget. Data lagres gjennom de vanlige save_*-funksjonene, så de samme
--   valideringene gjelder.
-- * set_demo_role: bytt egen rolle i egen demo (se appen som ansatt). RLS-
--   policyene er uendret, så skjult lønn testes mot de ekte reglene.
-- * Sperret i demo: AI-skanning, medlemmer og Stripe-id-er.
-- * Admin-oversikten teller ikke demobedrifter.
-- * create_organization: egen tom bedrift på Free (ingen ny prøveperiode).
-- Ingen eksisterende RLS-policyer endres. Krever migrasjon 11.
-- =====================================================================

alter table public.organizations
  add column is_demo boolean not null default false,
  add column demo_kind text check (demo_kind in ('bakeri', 'restaurant')),
  add column demo_expires_at timestamptz,
  add constraint organizations_demo_consistent check (
    (is_demo and demo_kind is not null and demo_expires_at is not null)
    or (not is_demo and demo_kind is null and demo_expires_at is null)
  );

create unique index organizations_one_demo_per_kind
  on public.organizations (created_by, demo_kind) where is_demo;

-- ---------- Ingen betaling for demobedrifter ----------
create or replace function public.prevent_demo_billing()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if (new.external_customer_id is not null or new.external_subscription_id is not null)
     and exists (select 1 from public.organizations o where o.id = new.organization_id and o.is_demo) then
    raise exception using errcode = 'P0001', message = 'DEMO: Demobedrifter kan ikke kobles til betaling.';
  end if;
  return new;
end;
$$;
revoke all on function public.prevent_demo_billing() from public, anon, authenticated;
create trigger prevent_demo_billing before insert or update on public.subscriptions
  for each row execute function public.prevent_demo_billing();

-- Hjelpere (bare internt)
create or replace function public.org_is_demo(org uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select o.is_demo from public.organizations o where o.id = org), false);
$$;
revoke all on function public.org_is_demo(uuid) from public, anon, authenticated;

-- Demo som innlogget bruker selv har laget
create or replace function public.is_own_demo(org uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.organizations o
    join public.organization_members m on m.organization_id = o.id and m.user_id = (select auth.uid())
    where o.id = org and o.is_demo and o.created_by = (select auth.uid())
  );
$$;
revoke all on function public.is_own_demo(uuid) from public, anon, authenticated;

-- ---------- Eierkontroll: en demo kan ha brukeren som «ansatt» ----------
create or replace function public.ensure_org_has_owner()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_org uuid := old.organization_id;
  v_new uuid;
begin
  if not exists (select 1 from public.organizations o where o.id = v_org) then
    return null; -- organisasjonen slettes
  end if;
  -- I en demo kan den som laget den bytte til ansatt-rollen (set_demo_role).
  if public.org_is_demo(v_org) then
    return null;
  end if;
  if exists (select 1 from public.organization_members m where m.organization_id = v_org and m.role = 'owner') then
    return null;
  end if;
  select m.user_id into v_new from public.organization_members m
   where m.organization_id = v_org
   order by (m.role = 'admin') desc, m.created_at, m.user_id
   limit 1;
  if v_new is not null then
    update public.organization_members set role = 'owner' where organization_id = v_org and user_id = v_new;
  end if;
  return null;
end;
$$;

-- ---------- Utløpte demoer ----------
create or replace function public.delete_expired_demos()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare v_count integer;
begin
  delete from public.organizations where is_demo and demo_expires_at <= now();
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.delete_expired_demos() from public, anon, authenticated;
grant execute on function public.delete_expired_demos() to service_role;

-- ---------- Opprett demobedrift ----------
create or replace function public.create_demo_organization(kind text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_org uuid;
  v_expires timestamptz := now() + interval '30 days';
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'NOT_AUTHENTICATED';
  end if;
  if kind is null or kind not in ('bakeri', 'restaurant') then
    raise exception using errcode = 'P0001', message = 'INVALID: Ukjent demotype.';
  end if;
  -- Serialiser per bruker og type, så to samtidige kall ikke lager to demoer
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bakekalkulator.demo:' || v_uid::text || ':' || kind, 0));

  delete from public.organizations o
   where o.is_demo and o.created_by = v_uid and o.demo_expires_at <= now();

  select o.id into v_org from public.organizations o
   where o.is_demo and o.created_by = v_uid and o.demo_kind = kind;
  if v_org is not null then
    return v_org; -- finnes allerede: ingen duplikat
  end if;

  insert into public.organizations (name, type, created_by, business_type, is_demo, demo_kind, demo_expires_at)
  values (case kind when 'bakeri' then 'Lia Håndverksbakeri (demo)' else 'Lia Bistro (demo)' end,
          'business', v_uid, kind, true, kind, v_expires)
  returning id into v_org;

  insert into public.organization_members (organization_id, user_id, role) values (v_org, v_uid, 'owner');
  insert into public.subscriptions (organization_id, plan, status, current_period_end)
  values (v_org, 'business_plus', 'active', v_expires);
  insert into public.electricity_settings (organization_id, settings)
  values (v_org, jsonb_build_object('customerType', 'bedrift'));
  return v_org;
end;
$$;
revoke all on function public.create_demo_organization(text) from public, anon;
grant execute on function public.create_demo_organization(text) to authenticated;

-- ---------- Fyll (eller tilbakestill) demodata ----------
-- Nyttelasten lages av appen (src/demo) med appens egne beregningsfunksjoner.
-- Alt slettes og settes inn på nytt i én transaksjon.
create or replace function public.load_demo_data(org uuid, payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_expires timestamptz := now() + interval '30 days';
  it jsonb;
  p jsonb;
  n_hist integer;
  n_stock integer;
  n_waste integer;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'NOT_AUTHENTICATED';
  end if;
  if not public.is_own_demo(org) then
    raise exception using errcode = '42501', message = 'FORBIDDEN: Bare egne demobedrifter kan fylles med demodata.';
  end if;
  if jsonb_typeof(coalesce(payload, 'null'::jsonb)) <> 'object' then
    raise exception using errcode = 'P0001', message = 'INVALID: Ugyldige demodata.';
  end if;
  -- Øvre grenser: en demo skal ikke kunne brukes som gratis lagring
  if jsonb_array_length(coalesce(payload -> 'ingredients', '[]')) > 200
     or jsonb_array_length(coalesce(payload -> 'recipes', '[]')) > 100
     or jsonb_array_length(coalesce(payload -> 'equipment', '[]')) > 100
     or jsonb_array_length(coalesce(payload -> 'suppliers', '[]')) > 50
     or jsonb_array_length(coalesce(payload -> 'menus', '[]')) > 20
     or jsonb_array_length(coalesce(payload -> 'offers', '[]')) > 200
     or jsonb_array_length(coalesce(payload -> 'history', '[]')) > 5000
     or jsonb_array_length(coalesce(payload -> 'stock', '[]')) > 6000
     or jsonb_array_length(coalesce(payload -> 'waste', '[]')) > 3000 then
    raise exception using errcode = 'P0001', message = 'INVALID: For mye demodata.';
  end if;
  perform public.lock_organization(org);

  -- Brukeren er eier i egen demo når dataene lastes (save_cost_settings krever det)
  update public.organization_members set role = 'owner' where organization_id = org and user_id = v_uid;

  -- Tøm demobedriften. Bare rader med denne organization_id berøres.
  delete from public.baking_history where organization_id = org;
  delete from public.waste_logs where organization_id = org;
  delete from public.stock_movements where organization_id = org;
  delete from public.ingredient_prices where organization_id = org;
  delete from public.menus where organization_id = org;
  delete from public.recipe_ingredients where organization_id = org;
  delete from public.recipes where organization_id = org;
  delete from public.ingredients where organization_id = org;
  delete from public.equipment where organization_id = org;
  delete from public.suppliers where organization_id = org;
  delete from public.cost_settings where organization_id = org;
  delete from public.staff_wages where organization_id = org;
  delete from public.ai_usage where organization_id = org;

  update public.organizations
     set business_type = case when payload ->> 'business_type' in ('bakeri', 'restaurant') then payload ->> 'business_type' else business_type end,
         demo_expires_at = v_expires
   where id = org;
  update public.subscriptions set plan = 'business_plus', status = 'active', current_period_end = v_expires
   where organization_id = org;
  if jsonb_typeof(payload -> 'electricity') = 'object' then
    update public.electricity_settings set settings = payload -> 'electricity' where organization_id = org;
  end if;

  for it in select * from jsonb_array_elements(coalesce(payload -> 'suppliers', '[]')) loop
    insert into public.suppliers (id, organization_id, name, contact_person, phone, email, customer_number, comment)
    values ((it ->> 'id')::uuid, org, it ->> 'name', coalesce(it ->> 'contact_person', ''), coalesce(it ->> 'phone', ''),
            coalesce(it ->> 'email', ''), coalesce(it ->> 'customer_number', ''), coalesce(it ->> 'comment', ''));
  end loop;

  -- Ingredienser: første pris, deretter prisendringer (triggeren skriver prishistorikken)
  for it in select * from jsonb_array_elements(coalesce(payload -> 'ingredients', '[]')) loop
    perform public.save_ingredient(org, it);
    for p in select * from jsonb_array_elements(coalesce(it -> 'price_changes', '[]')) loop
      perform public.save_ingredient(org, it || jsonb_build_object('price', p -> 'price', 'price_updated', p ->> 'price_updated'));
    end loop;
  end loop;

  for it in select * from jsonb_array_elements(coalesce(payload -> 'equipment', '[]')) loop
    perform public.save_equipment(org, it);
  end loop;

  perform public.save_cost_settings(org, coalesce(payload -> 'costs', '{}'::jsonb));

  -- Underoppskrifter står først i nyttelasten
  for it in select * from jsonb_array_elements(coalesce(payload -> 'recipes', '[]')) loop
    perform public.save_recipe(org, it -> 'recipe', coalesce(it -> 'lines', '[]'::jsonb));
  end loop;

  for it in select * from jsonb_array_elements(coalesce(payload -> 'menus', '[]')) loop
    perform public.save_menu(org, it);
  end loop;

  insert into public.ingredient_prices (id, organization_id, ingredient_id, supplier_id, supplier_item_no, package_size, unit, price, vat_percent, priced_at, source)
  select x.id, org, x.ingredient_id, x.supplier_id, coalesce(x.supplier_item_no, ''), x.package_size, x.unit, x.price, x.vat_percent, x.priced_at, 'tilbud'
  from jsonb_populate_recordset(null::public.ingredient_prices, coalesce(payload -> 'offers', '[]')) x;

  insert into public.baking_history (id, organization_id, created_by, baked_at, recipe_id, recipe_name, type, count, kwh, price_per_kwh,
                                     electricity_cost, ingredient_cost, total_cost, cost_per_item, store_price_per_item, revenue, profit, note, snapshot)
  select x.id, org, v_uid, x.baked_at, x.recipe_id, x.recipe_name, x.type, x.count, x.kwh, x.price_per_kwh,
         x.electricity_cost, x.ingredient_cost, x.total_cost, x.cost_per_item, coalesce(x.store_price_per_item, 0), x.revenue, x.profit,
         coalesce(x.note, ''), coalesce(x.snapshot, '{}'::jsonb)
  from jsonb_populate_recordset(null::public.baking_history, coalesce(payload -> 'history', '[]')) x;
  get diagnostics n_hist = row_count;

  insert into public.stock_movements (id, organization_id, ingredient_id, quantity, kind, moved_at, unit_cost, note, created_by)
  select x.id, org, x.ingredient_id, x.quantity, x.kind, x.moved_at, x.unit_cost, coalesce(x.note, ''), v_uid
  from jsonb_populate_recordset(null::public.stock_movements, coalesce(payload -> 'stock', '[]')) x;
  get diagnostics n_stock = row_count;

  insert into public.waste_logs (id, organization_id, logged_at, ingredient_id, recipe_id, name, amount, unit, cost, reason, note, created_by)
  select x.id, org, x.logged_at, x.ingredient_id, x.recipe_id, x.name, x.amount, x.unit, x.cost, x.reason, coalesce(x.note, ''), v_uid
  from jsonb_populate_recordset(null::public.waste_logs, coalesce(payload -> 'waste', '[]')) x;
  get diagnostics n_waste = row_count;

  return jsonb_build_object(
    'ingredients', (select count(*) from public.ingredients where organization_id = org),
    'recipes', (select count(*) from public.recipes where organization_id = org),
    'history', n_hist, 'stock', n_stock, 'waste', n_waste,
    'expires_at', v_expires
  );
end;
$$;
revoke all on function public.load_demo_data(uuid, jsonb) from public, anon;
grant execute on function public.load_demo_data(uuid, jsonb) to authenticated;

-- ---------- Slett demobedrift ----------
create or replace function public.delete_demo_organization(org uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_own_demo(org) then
    raise exception using errcode = '42501', message = 'FORBIDDEN: Bare egne demobedrifter kan slettes her.';
  end if;
  perform public.lock_organization(org);
  -- Bare demobedriften. Data i andre organisasjoner berøres ikke (kaskade via organization_id).
  delete from public.organizations where id = org and is_demo;
end;
$$;
revoke all on function public.delete_demo_organization(uuid) from public, anon;
grant execute on function public.delete_demo_organization(uuid) to authenticated;

-- ---------- Se demoen som ansatt ----------
create or replace function public.set_demo_role(org uuid, new_role public.organization_role)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.is_own_demo(org) then
    raise exception using errcode = '42501', message = 'FORBIDDEN: Rollen kan bare byttes i egne demobedrifter.';
  end if;
  update public.organization_members set role = new_role
   where organization_id = org and user_id = (select auth.uid());
end;
$$;
revoke all on function public.set_demo_role(uuid, public.organization_role) from public, anon;
grant execute on function public.set_demo_role(uuid, public.organization_role) to authenticated;

-- ---------- Egen bedrift uten demodata ----------
create or replace function public.create_organization(org_name text, business text default 'annet')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_name text := left(btrim(coalesce(org_name, '')), 200);
  v_org uuid;
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'NOT_AUTHENTICATED';
  end if;
  if v_name = '' then
    raise exception using errcode = 'P0001', message = 'INVALID: Bedriften må ha et navn.';
  end if;
  if business is null or business not in ('bakeri', 'restaurant', 'kafe', 'catering', 'kantine', 'matprodusent', 'annet') then
    raise exception using errcode = 'P0001', message = 'INVALID: Ukjent virksomhetstype.';
  end if;
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bakekalkulator.neworg:' || v_uid::text, 0));
  if (select count(*) from public.organizations o where o.created_by = v_uid and not o.is_demo) >= 10 then
    raise exception using errcode = 'P0001', message = 'PLAN_LIMIT: Du kan opprette maks 10 bedrifter.';
  end if;

  insert into public.organizations (name, type, created_by, business_type)
  values (v_name, 'business', v_uid, business)
  returning id into v_org;
  insert into public.organization_members (organization_id, user_id, role) values (v_org, v_uid, 'owner');
  -- Free uten ny prøveperiode (prøven gis bare ved registrering)
  insert into public.subscriptions (organization_id, plan, status) values (v_org, 'free', 'active');
  insert into public.electricity_settings (organization_id, settings)
  values (v_org, jsonb_build_object('customerType', 'bedrift'));
  return v_org;
end;
$$;
revoke all on function public.create_organization(text, text) from public, anon;
grant execute on function public.create_organization(text, text) to authenticated;

-- ---------- Kontekst: demofelt ----------
create or replace function public.get_my_context()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    raise exception using errcode = '42501', message = 'NOT_AUTHENTICATED';
  end if;
  return jsonb_build_object(
    'profile', (select to_jsonb(p) from public.profiles p where p.id = v_uid),
    'settings', (select to_jsonb(s) from public.user_settings s where s.user_id = v_uid),
    'is_system_admin', public.is_system_admin(),
    'legal', jsonb_build_object(
      'current', coalesce((select jsonb_agg(jsonb_build_object('document', d.document, 'version', d.version, 'url', d.url))
                           from public.legal_documents d where d.is_current), '[]'::jsonb),
      'accepted', coalesce((select jsonb_agg(jsonb_build_object('document', a.document, 'version', a.version, 'accepted_at', a.accepted_at) order by a.accepted_at)
                            from public.legal_acceptances a where a.user_id = v_uid), '[]'::jsonb)
    ),
    'organizations', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', o.id,
        'name', o.name,
        'type', o.type,
        'business_type', o.business_type,
        'role', m.role,
        'is_demo', o.is_demo,
        'demo_kind', o.demo_kind,
        'demo_expires_at', o.demo_expires_at,
        'created_by_me', o.created_by = v_uid,
        'member_count', (select count(*) from public.organization_members mm where mm.organization_id = o.id),
        'subscription', jsonb_build_object(
          'plan', s.plan,
          'status', s.status,
          'trial_started_at', s.trial_started_at,
          'trial_ends_at', s.trial_ends_at,
          'current_period_end', s.current_period_end,
          'effective_plan', public.effective_plan_internal(o.id)
        ),
        'features', (select to_jsonb(f) - 'updated_at' from public.plan_features f where f.plan = public.effective_plan_internal(o.id))
      ) order by o.is_demo, m.created_at)
      from public.organization_members m
      join public.organizations o on o.id = m.organization_id
      left join public.subscriptions s on s.organization_id = o.id
      where m.user_id = v_uid
    ), '[]'::jsonb)
  );
end;
$$;

-- ---------- AI-skanning sperret i demo ----------
create or replace function public.reserve_ai_scan(org uuid, uid uuid, scan_kind text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.ai_settings;
  v_month timestamptz := date_trunc('month', now());
  v_limit integer;
  v_used integer;
  v_recent integer;
  v_cost numeric;
  v_pending integer;
  v_id uuid;
begin
  if not exists (select 1 from public.organization_members m where m.organization_id = org and m.user_id = uid) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  if public.org_is_demo(org) then
    raise exception using errcode = 'P0001', message = 'AI_DISABLED';
  end if;
  select * into s from public.ai_settings where id;
  if not coalesce(s.enabled, false) or coalesce(s.monthly_cost_limit_usd, 0) <= 0 then
    raise exception using errcode = 'P0001', message = 'AI_DISABLED';
  end if;

  -- Én reservasjon om gangen per organisasjon (kvoten), og globalt for kostnadstaket
  perform public.lock_organization(org);
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('bakekalkulator.ai_cost', 0));

  select f.ai_scans_per_month into v_limit from public.plan_features f where f.plan = public.effective_plan_internal(org);
  v_used := public.ai_scans_used(org, v_month);
  if v_used >= coalesce(v_limit, 0) then
    raise exception using errcode = 'P0001', message = 'QUOTA_EXCEEDED';
  end if;

  select count(*) into v_recent from public.ai_usage u
   where u.user_id = uid and u.created_at > now() - interval '1 minute';
  if v_recent >= s.max_scans_per_minute then
    raise exception using errcode = 'P0001', message = 'RATE_LIMITED';
  end if;

  select coalesce(sum(u.cost_usd), 0),
         count(*) filter (where u.status = 'reservert' and u.created_at > now() - interval '10 minutes')
    into v_cost, v_pending
    from public.ai_usage u where u.created_at >= v_month;
  if v_cost + (v_pending + 1) * s.estimated_cost_per_scan_usd > s.monthly_cost_limit_usd then
    raise exception using errcode = 'P0001', message = 'COST_LIMIT';
  end if;

  insert into public.ai_usage (organization_id, user_id, kind, model)
  values (org, uid, scan_kind, s.model)
  returning id into v_id;

  return jsonb_build_object(
    'id', v_id, 'model', s.model, 'max_image_bytes', s.max_image_bytes,
    'used', v_used + 1, 'limit', v_limit
  );
end;
$$;

-- ---------- Ingen ekte brukere i en demo ----------
create or replace function public.add_member_by_email(org uuid, member_email text, member_role public.organization_role default 'member')
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_target uuid;
  v_max integer;
  v_count integer;
  v_type public.organization_type;
begin
  if not public.has_org_role(org, array['owner', 'admin']::public.organization_role[]) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  if public.org_is_demo(org) then
    raise exception using errcode = 'P0001', message = 'DEMO: Du kan ikke legge til medlemmer i en demobedrift.';
  end if;
  perform public.lock_organization(org);
  -- Ny kontroll etter låsen: rollen kan ha blitt endret av en samtidig transaksjon
  if not public.has_org_role(org, array['owner', 'admin']::public.organization_role[]) then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  if member_role = 'owner' and not public.has_org_role(org, array['owner']::public.organization_role[]) then
    raise exception using errcode = '42501', message = 'FORBIDDEN: Kun eier kan legge til eiere.';
  end if;
  select type into v_type from public.organizations where id = org;
  if v_type <> 'business' then
    raise exception using errcode = 'P0001', message = 'BUSINESS_ONLY: Kun bedrifter kan ha flere medlemmer.';
  end if;

  select f.max_members into v_max from public.plan_features f where f.plan = public.effective_plan_internal(org);
  select count(*) into v_count from public.organization_members where organization_id = org;
  if v_count >= coalesce(v_max, 1) then
    raise exception using errcode = 'P0001', message = 'PLAN_LIMIT: Planen tillater ikke flere medlemmer.';
  end if;

  select u.id into v_target from auth.users u where lower(u.email) = lower(btrim(member_email));
  if v_target is null then
    raise exception using errcode = 'P0002', message = 'USER_NOT_FOUND: Brukeren må registrere seg før hen kan legges til.';
  end if;
  if v_target = v_uid then
    raise exception using errcode = 'P0001', message = 'INVALID: Du er allerede medlem.';
  end if;

  insert into public.organization_members (organization_id, user_id, role)
  values (org, v_target, member_role)
  on conflict (organization_id, user_id) do nothing;
  return v_target;
end;
$$;

-- ---------- Admin: demobedrifter telles ikke som kunder ----------
create or replace function public.admin_overview()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_system_admin() then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  return jsonb_build_object(
    'customers', (select count(*) from public.organizations where not is_demo),
    'private_customers', (select count(*) from public.organizations where type = 'private' and not is_demo),
    'business_customers', (select count(*) from public.organizations where type = 'business' and not is_demo),
    'demo_organizations', (select count(*) from public.organizations where is_demo),
    'users', (select count(*) from public.profiles),
    'active_trials', (select count(*) from public.subscriptions s join public.organizations o on o.id = s.organization_id
                       where not o.is_demo and s.status = 'trialing' and s.trial_ends_at > now()),
    'expired_trials', (select count(*) from public.subscriptions s join public.organizations o on o.id = s.organization_id
                        where not o.is_demo and ((s.status = 'trialing' and s.trial_ends_at <= now()) or s.status = 'expired')),
    'paid_active', (select count(*) from public.subscriptions s join public.organizations o on o.id = s.organization_id
                     where not o.is_demo and s.status = 'active' and s.plan <> 'free'),
    'effective_plans', (
      select coalesce(jsonb_object_agg(p, n), '{}'::jsonb) from (
        select public.effective_plan_internal(o.id)::text as p, count(*) as n
        from public.organizations o where not o.is_demo group by 1
      ) x
    )
  );
end;
$$;

create or replace function public.admin_list_subscriptions(max_rows integer default 200, skip_rows integer default 0)
returns table (
  organization_id uuid, organization_name text, organization_type public.organization_type,
  member_count bigint, plan public.subscription_plan, status public.subscription_status,
  effective_plan public.subscription_plan, trial_ends_at timestamptz, current_period_end timestamptz, created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.is_system_admin() then
    raise exception using errcode = '42501', message = 'FORBIDDEN';
  end if;
  return query
    select o.id, o.name, o.type,
           (select count(*) from public.organization_members m where m.organization_id = o.id),
           s.plan, s.status, public.effective_plan_internal(o.id), s.trial_ends_at, s.current_period_end, o.created_at
    from public.organizations o
    left join public.subscriptions s on s.organization_id = o.id
    where not o.is_demo
    order by o.created_at desc
    limit least(greatest(max_rows, 1), 1000) offset greatest(skip_rows, 0);
end;
$$;

-- Systemadmin kan ikke gi en demobedrift et betalt abonnement
create or replace function public.prevent_demo_subscription_change()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.org_is_demo(new.organization_id) and public.is_system_admin()
     and (new.plan is distinct from old.plan or new.status is distinct from old.status) then
    raise exception using errcode = 'P0001', message = 'DEMO: Abonnementet til en demobedrift kan ikke endres.';
  end if;
  return new;
end;
$$;
revoke all on function public.prevent_demo_subscription_change() from public, anon, authenticated;
create trigger prevent_demo_subscription_change before update on public.subscriptions
  for each row execute function public.prevent_demo_subscription_change();
