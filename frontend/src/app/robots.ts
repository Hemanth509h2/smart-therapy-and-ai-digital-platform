import type { MetadataRoute } from 'next';
import { absoluteUrl, siteUrl } from '@/lib/site';

// Only the sign-in page and the public legal pages are meant for search
// engines. Everything else is the signed-in app (or a guest's session link),
// which crawlers would only see as a redirect to /auth.
const PRIVATE_PATHS = [
  '/admin',
  '/api',
  '/clients',
  '/dev',
  '/dev-preview',
  '/forgot-password',
  '/help',
  '/join',
  '/join-dev-export',
  '/join-dev-scene',
  '/modules',
  '/onboarding',
  '/payment-test',
  '/plans',
  '/profile',
  '/progress',
  '/progress-features',
  '/reset-password',
  '/schedule',
  '/server-stats',
  '/session',
  '/session-ended',
  '/sessions',
  '/unsubscribe',
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [{ userAgent: '*', allow: '/', disallow: PRIVATE_PATHS }],
    sitemap: absoluteUrl('/sitemap.xml'),
    host: siteUrl().origin,
  };
}
