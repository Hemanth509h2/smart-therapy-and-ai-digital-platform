import type { MetadataRoute } from 'next';
import { absoluteUrl } from '@/lib/site';

// The public, indexable pages: sign-in and the legal pages. /help is part of
// the signed-in app (AuthProvider sends signed-out visitors to /auth), so it
// isn't listed.
const PUBLIC_PAGES: { path: string; priority: number; changeFrequency: 'monthly' | 'yearly' }[] = [
  { path: '/auth', priority: 1, changeFrequency: 'monthly' },
  { path: '/privacy', priority: 0.5, changeFrequency: 'yearly' },
  { path: '/terms', priority: 0.5, changeFrequency: 'yearly' },
  { path: '/refunds', priority: 0.4, changeFrequency: 'yearly' },
  { path: '/subprocessors', priority: 0.3, changeFrequency: 'yearly' },
];

export default function sitemap(): MetadataRoute.Sitemap {
  return PUBLIC_PAGES.map(({ path, priority, changeFrequency }) => ({
    url: absoluteUrl(path),
    changeFrequency,
    priority,
  }));
}
