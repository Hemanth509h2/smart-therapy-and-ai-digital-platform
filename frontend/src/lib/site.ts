import { serverEnv } from '@/lib/serverEnv';

// The site's public address, for absolute URLs in metadata, the sitemap and
// robots.txt (link previews such as WhatsApp ignore relative image URLs).
// NEXT_PUBLIC_SITE_URL wins; on Vercel the production domain is used; local
// builds fall back to localhost.
export function siteUrl(): URL {
  const explicit = process.env.NEXT_PUBLIC_SITE_URL;
  if (explicit) return new URL(explicit);
  const vercel = serverEnv('VERCEL_PROJECT_PRODUCTION_URL');
  if (vercel) return new URL(`https://${vercel}`);
  return new URL('http://localhost:3000');
}

/** An absolute URL on this site for a path such as "/privacy". */
export function absoluteUrl(path: string): string {
  return new URL(path, siteUrl()).toString();
}

export const SITE_NAME = 'STAAD';
export const SITE_TITLE = 'STAAD — Collaborative Therapy Platform';
export const SITE_DESCRIPTION =
  'A calm, emotionally safe, and interactive space for neurodivergent learners.';
