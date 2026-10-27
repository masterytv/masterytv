# VERCEL_HOBBY_BUDGET — the compute cap we live under

> Written 2026-10-27, the day the team hit 100% of its included Fluid Active CPU.
> Read this **before adding any per-request server work** (SSR pages, middleware logic,
> API routes, crons) or changing bot/crawler policy.

## The constraint

- Vercel team `masterytvs-projects` is on **Hobby (free)**. Founder decision 2026-10-27:
  **no Pro upgrade ($20/mo) before paid launch** — at paid launch Pro happens anyway,
  since Hobby bans commercial use (ORIENT §6).
- The binding limit is **Fluid Active CPU: 4 hours/month**, pooled across ALL projects
  on the team (mastery-tv, eslc-player-guide, awetomatic, …). Every other limit had
  10–100× headroom at the time of the breach (1M invocations, 1M CDN requests, 100 GB
  transfer). The usage cycle resets around the 28th of each month.
- Hobby blind spots, measured: per-project CPU attribution via API is paywalled
  (Observability Plus = Pro) — use the Usage page's per-card "Projects" tabs instead;
  runtime log retention ≈ 1 hour; the firewall config API 404s ("Seawall Config not
  found") until the firewall is first initialized from the dashboard.

## What happened (2026-10-27)

4h 10m used at 475K invocations. Every request ran `supabase.auth.getUser()` in
middleware; masterytv.com's home page was server-rendered per visit; `/api/og`
re-rendered the link-preview card on every fetch (next/og's default `max-age` never
reaches Vercel's CDN); and robots.txt explicitly welcomed AI crawlers, which supplied
much of the volume (Singapore alone was 44.8% of data transfer). Fixed in PR #64 →
release #65 (`a0945d7`), live-verified the same day: bots 403, humans 200, home page
`x-vercel-cache: HIT`.

## The rules that keep us under (do not regress)

1. **Pages default to static/ISR.** Per-request SSR needs a stated reason. Known
   exceptions: the legal/science pages (brand resolves per request). Home pages decide
   logged-in UI in the browser (`getSession()`), never on the server.
2. **The middleware matcher is a budget.** Every path it matches is a billed invocation.
   robots.txt, sitemap.xml, manifest.json, `/api/og` and static file extensions are
   excluded in `src/middleware.ts` — keep new always-public paths out of it.
3. **No auth cookie → no `getUser()`.** `src/lib/supabase/middleware.ts` skips the
   Supabase round-trip when the request has no `sb-*-auth-token` cookie. Keep the fast path.
4. **AI crawlers are BLOCKED — founder decision 2026-10-27, reversing the earlier AEO
   welcome.** One list, `src/lib/platform/ai-crawlers.ts`, drives both robots.txt and a
   middleware 403. Link-preview bots (facebookexternalhit, Twitterbot, Slackbot,
   WhatsApp) stay allowed — the forwarded-invite og: preview IS the funnel. To re-admit
   a bot, delete it from that one list. This supersedes VERTICAL_PLAYBOOK §5's "AEO"
   item wherever it implies welcoming AI crawlers: new verticals launch blocked too.
5. **Image/OG routes must set `Vercel-CDN-Cache-Control`** — the CDN ignores a plain
   `max-age`. `/api/og` caches per deployment, so copy changes ship with the next deploy.
6. **Before adding a cron, a polling loop, or a `cache: "no-store"` fetch**, check the
   Fluid Active CPU card for headroom.

## If it happens again

Usage page → Fluid Active CPU card ("Projects" tab = which project; Observability →
Top Paths inside that project = which route). Free levers, in order: Firewall → Bot
Management → AI Bots = **Deny** (dashboard-only, one click, makes bot hits cost zero);
make the hot path static; narrow the middleware matcher. Exceeding is not an instant
outage: Vercel warns first — all sites kept serving through the 2026-10 breach — and
the counter resets monthly.
