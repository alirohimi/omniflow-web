-- ============================================================================
-- OmniFlow — 0006: 'openai-compat' LLM provider (custom OpenAI-compatible
-- endpoint: OpenRouter, Groq, DeepSeek, LM Studio, Ollama, vLLM, …).
--
-- Run ONCE in the Supabase SQL editor, the same way 0001–0005 were run.
--
-- What this adds:
--   * base_url column on omniflow_llm_default + omniflow_llm_policy — where
--     the endpoint's base URL (e.g. https://openrouter.ai/api/v1) is stored
--     next to the API key.
--   * the provider CHECK constraints now also accept 'openai-compat'.
-- Pre-0006 databases keep working: the app treats a missing base_url as ''.
-- ============================================================================

alter table public.omniflow_llm_policy  add column if not exists base_url text not null default '';
alter table public.omniflow_llm_default add column if not exists base_url text not null default '';

alter table public.omniflow_llm_policy  drop constraint if exists omniflow_llm_policy_provider_check;
alter table public.omniflow_llm_default drop constraint if exists omniflow_llm_default_provider_check;

alter table public.omniflow_llm_policy  add constraint omniflow_llm_policy_provider_check
  check (provider in ('none','openai','anthropic','gemini','adacode','openai-compat'));
alter table public.omniflow_llm_default add constraint omniflow_llm_default_provider_check
  check (provider in ('none','openai','anthropic','gemini','adacode','openai-compat'));
