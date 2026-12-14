"use client";

import { useEffect, useRef, useState } from "react";

/**
 * Cloudflare Turnstile for Supabase Auth's CAPTCHA protection.
 * docs/SECURITY_FAKE_SIGNUPS_2026-12-14.md.
 *
 * Dark until NEXT_PUBLIC_TURNSTILE_SITE_KEY is set: then `token` stays
 * undefined, `ready` is true, and the auth calls behave exactly as before.
 * Ship this BEFORE enabling CAPTCHA in Supabase (Auth → Attack Protection),
 * or every password sign-in fails.
 *
 * Tokens are single-use: call `reset()` after every auth call that consumed one.
 */

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  remove: (id: string) => void;
};
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

let loader: Promise<void> | null = null;
function loadTurnstile(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  loader ??= new Promise<void>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loader = null;
      reject(new Error("turnstile failed to load"));
    };
    document.head.appendChild(s);
  });
  return loader;
}

function Turnstile({ onToken }: { onToken: (t: string | undefined) => void }) {
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let id: string | undefined;
    let cancelled = false;
    loadTurnstile()
      .then(() => {
        if (cancelled || !ref.current || !window.turnstile) return;
        id = window.turnstile.render(ref.current, {
          sitekey: SITE_KEY,
          // Invisible unless Cloudflare actually wants a click.
          appearance: "interaction-only",
          size: "flexible",
          theme: document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark",
          callback: (t: string) => onToken(t),
          "expired-callback": () => onToken(undefined),
          "error-callback": () => onToken(undefined),
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
      if (id) window.turnstile?.remove(id);
    };
  }, []); // mount-once: a reset remounts via `key`

  return <div ref={ref} />;
}

export function useCaptcha() {
  const [token, setToken] = useState<string>();
  const [generation, setGeneration] = useState(0);

  return {
    /** Pass as `options.captchaToken`. Undefined when CAPTCHA is not configured. */
    token,
    /** True once auth calls can go out. Always true when CAPTCHA is not configured. */
    ready: !SITE_KEY || !!token,
    /** Render inside the form. Renders nothing when CAPTCHA is not configured. */
    widget: SITE_KEY ? <Turnstile key={generation} onToken={setToken} /> : null,
    /** Get a fresh token after one was spent. */
    reset: () => {
      if (!SITE_KEY) return;
      setToken(undefined);
      setGeneration((g) => g + 1);
    },
  };
}
