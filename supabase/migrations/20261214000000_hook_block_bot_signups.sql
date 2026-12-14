-- Before-user-created auth hook: block the dotted-Gmail bot pattern.
-- See docs/SECURITY_FAKE_SIGNUPS_2026-12-14.md. 61 bot accounts (Jul–Dec 2026)
-- all used Gmail addresses with dots scattered through the local part
-- (Gmail ignores dots, so each one is a variant of one mailbox).
--
-- Applies to email/password signups only. OAuth (Google proves mailbox
-- ownership) and anonymous signups (no email) pass straight through.
--
-- ENABLE IT: Supabase dashboard → Authentication → Hooks → "Before User Created"
-- → Postgres → public.hook_block_bot_signups. Creating the function alone
-- does nothing.

create or replace function public.hook_block_bot_signups(event jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  email text := lower(coalesce(event->'user'->>'email', ''));
  provider text := coalesce(event->'user'->'app_metadata'->>'provider', 'email');
  local_part text;
  domain text;
  canonical text;
begin
  if email = '' or provider <> 'email' then
    return '{}'::jsonb;
  end if;

  local_part := split_part(email, '@', 1);
  domain := split_part(email, '@', 2);

  if domain not in ('gmail.com', 'googlemail.com') then
    return '{}'::jsonb;
  end if;

  -- 3+ dots in a Gmail local part: no real signup in the DB has more than 1.
  if length(local_part) - length(replace(local_part, '.', '')) >= 3 then
    return jsonb_build_object('error', jsonb_build_object(
      'message', 'Please sign up with your email address exactly as you normally write it, or continue with Google.',
      'http_code', 400));
  end if;

  -- Same mailbox already registered under a dot/plus variant.
  canonical := replace(split_part(local_part, '+', 1), '.', '');
  if exists (
    select 1 from auth.users u
    where split_part(lower(u.email), '@', 2) in ('gmail.com', 'googlemail.com')
      and replace(split_part(split_part(lower(u.email), '@', 1), '+', 1), '.', '') = canonical
  ) then
    return jsonb_build_object('error', jsonb_build_object(
      'message', 'An account with this email already exists. Try signing in instead.',
      'http_code', 400));
  end if;

  return '{}'::jsonb;
end;
$$;

grant execute on function public.hook_block_bot_signups(jsonb) to supabase_auth_admin;
revoke execute on function public.hook_block_bot_signups(jsonb) from authenticated, anon, public;
