-- ============================================================================
-- OmniFlow — 0007: platform-level thinking (reasoning effort) for the AI
-- engine: 'low' | 'medium' | 'high'. The admin sets it once in
-- Settings → AI Model Control; every AI surface (coach, categorizer,
-- screenshot sync) follows it — replacing the coach's old per-user
-- fast/thinking toggle.
--
-- Run ONCE in the Supabase SQL editor, the same way 0001–0006 were run.
-- Pre-0007 databases keep working: the app treats a missing/unknown value
-- as 'medium'.
-- ============================================================================

alter table public.omniflow_llm_policy  add column if not exists thinking text not null default 'medium';
alter table public.omniflow_llm_default add column if not exists thinking text not null default 'medium';

alter table public.omniflow_llm_policy  drop constraint if exists omniflow_llm_policy_thinking_check;
alter table public.omniflow_llm_default drop constraint if exists omniflow_llm_default_thinking_check;

alter table public.omniflow_llm_policy  add constraint omniflow_llm_policy_thinking_check
  check (thinking in ('low','medium','high'));
alter table public.omniflow_llm_default add constraint omniflow_llm_default_thinking_check
  check (thinking in ('low','medium','high'));
