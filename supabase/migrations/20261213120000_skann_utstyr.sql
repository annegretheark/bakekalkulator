-- =====================================================================
-- Rett i lomma – Matkalkulator
-- Migrasjon 14: AI-skanning av typeskilt på ovner og utstyr
--
-- ai_usage.kind godtar 'utstyr' i tillegg til oppskrift, kvittering og
-- ingrediens. Kvote, hastighetsgrense og kostnadstak er de samme
-- (reserve_ai_scan teller alle skanninger uansett type).
-- Krever migrasjon 9 (fase 3).
-- =====================================================================

alter table public.ai_usage drop constraint if exists ai_usage_kind_check;
alter table public.ai_usage add constraint ai_usage_kind_check
  check (kind in ('oppskrift', 'kvittering', 'ingrediens', 'utstyr'));
