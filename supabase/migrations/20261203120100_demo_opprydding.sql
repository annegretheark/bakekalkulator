-- =====================================================================
-- Rett i lomma – Matkalkulator
-- Migrasjon 13: Daglig sletting av utløpte demobedrifter
--
-- Kjører public.delete_expired_demos() hver natt kl. 03:15 (UTC) med pg_cron.
-- Sletter bare organisasjoner med is_demo = true og demo_expires_at passert.
-- Der pg_cron ikke finnes (lokale testdatabaser), gjør migrasjonen ingenting.
-- Krever migrasjon 12.
-- =====================================================================

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
    -- Samme jobbnavn oppdaterer jobben i stedet for å lage en ny
    execute $cmd$ select cron.schedule('slett-utlopte-demoer', '15 3 * * *', 'select public.delete_expired_demos()') $cmd$;
  end if;
end;
$$;
