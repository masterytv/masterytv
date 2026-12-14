# Fake signups: investigation + protection plan (2026-12-14)

Engine DB: `masterytv-website` (`lwmadssysqcwbsoiaokc`).

## What happened

- **61 bot accounts** out of 74 total users, created 2026-07-13 through 2026-12-14, about 1–3 a week.
  49 have `signup_brand=masterytv`, 11 `money`, and 1 has no brand (the first one, from before brand stamping).
- Fingerprint: a Gmail address with dots scattered through it (Gmail ignores dots, so
  `k.at.h.er.i.ne.b.e.ni.te.z9.280@` is the same mailbox as `katherinebenitez9280@`), plus a keyboard-mash
  name ("Zaqmgpw Vpuqhcwp"). Some of the underlying mailboxes look like real people's
  (katherinebenitez9280, gregoryburgess1197, clarknancy502).
- **Source (today's signup, the only one still inside log retention):** a **Tor exit node**
  (171.25.193.82, Cloudflare country `T1`, operator DFRI Stockholm). It drove the real
  masterytv.com signup form in a browser: there was a CORS preflight and `referer: https://masterytv.com/`.
  It is a browser-automation bot. The real origin can't be traced past Tor.
- **Why it works:** email confirmation is **off** (every account, real or bot, is "confirmed" about 0.2 s
  after creation), and there is no CAPTCHA. Any script that fills in the form gets a live session.

## Damage assessment: none found

The rows that exist for each bot are only what the app creates automatically on signup
(`public.users`, `coach_profiles`, `onboarding_state`, plus one `decoded_invites` row with
`recipient_email='broadcast'`, created when `/dashboard` first loads). None of that is data the bot sent us.

| Check | Result |
|---|---|
| Coach conversations / messages / LLM cost | 0 / 0 / 0: no prompt injection was possible, and no API spend |
| Assessments, reports, memory, commitments, money decisions, uploads | 0 |
| Invites to real email addresses (spam-relay risk) | 0: every bot invite is the auto-created "broadcast" row, never sent |
| Outbound email to bots (briefings / beta check-ins) | none: briefings need ≥1 user message, check-ins need `beta_access` |
| Role / admin / tier escalation | none: all `role=user`, `is_admin=false`, `free`, no Stripe |
| Returned after signup | none: no session was refreshed after the first minute, and no later sign-in |
| Names carrying payloads (links, HTML, prompt text) | none: random letters only |

Conclusion: the bots sign up, land on `/dashboard` once, and leave. This looks like account farming
or form-testing, not an intrusion. Nothing was cracked.

## Protection plan

1. **Cloudflare Turnstile CAPTCHA on Supabase Auth.** It's invisible for real users
   (UX-first) and is the main fix. Supabase checks the token server-side.
   - Code: render Turnstile on `LoginPanel.tsx` and `DecodedLanding.tsx`, then pass `options.captchaToken` to
     `signUp`, `signInWithPassword` and `resetPasswordForEmail`. Also pass it to `signInAnonymously` in
     `heard/TellItBox.tsx`, because Supabase enforces CAPTCHA on every non-OAuth auth call once it's enabled.
   - Founder: create a Turnstile widget (free) for masterytv.com, relatti.com, moneytraits.com,
     youheard.org (plus the staging hosts), then turn it on in Supabase → Auth → Attack Protection.
   - **Order matters:** ship the code first, then turn the setting on. If the setting goes on first,
     every login breaks.
2. **`before-user-created` auth hook (Postgres function).** It rejects a Gmail signup whose local part
   has ≥3 dots, and a Gmail signup whose dot-stripped address already exists. This costs nothing,
   runs on the server, and also catches bots that solve CAPTCHAs.
3. **Admin hygiene:** a "suspected bot" badge in `/admin/users`, using the same rule, so any
   stragglers are easy to spot.
4. Not recommended: turning email confirmation on. It adds friction for real users, and for these
   victim-style addresses it would send our emails to strangers' inboxes, which hurts sender reputation.
   Blocking Tor at Vercel wouldn't help either, because the signup call goes from the browser straight to
   `*.supabase.co`.

## Cleanup: DONE 2026-12-14

Deleted all 61 accounts from `auth.users` in one transaction, with a guard that the count was exactly 61.
The foreign keys cascaded to `public.users`, `coach_profiles`, `onboarding_state` and `decoded_invites`. The bots
had also created 61 CRM `contacts` rows (`source=coachapp`, one `trial_started` event each, no
subscriptions). Those were deleted first, because `contacts.converted_user_id` has no ON DELETE.
After cleanup: 13 users, none with a dotted Gmail. `mishmasch@gmail.com` was kept because it doesn't match the pattern.

## Status of the protections

| Layer | State | Founder action to finish |
|---|---|---|
| `hook_block_bot_signups` (migration `20261214000000`) | Function **applied to prod** and tested against 7 cases | **Enable it:** Dashboard → Authentication → Hooks → Before User Created → Postgres → `public.hook_block_bot_signups` |
| Turnstile (`src/components/captcha.tsx`, LoginPanel, HEARD TellItBox) | Code built; does nothing until the env var is set | 1) Cloudflare → Turnstile → add a widget (Managed) with every brand host + staging hosts. 2) Vercel env `NEXT_PUBLIC_TURNSTILE_SITE_KEY` = site key, then redeploy. 3) **Only after that deploy is live:** Supabase → Auth → Attack Protection → CAPTCHA → Turnstile, paste the **secret** key |
| Admin "Suspected bot" chip | Built | none |

`src/app/decoded/DecodedLanding.tsx` also calls `signUp`, but nothing imports it (dead code), so it got no CAPTCHA.
Delete it, or add `useCaptcha` if it ever comes back.
