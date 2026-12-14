import type { Metadata } from 'next';
import type { ReactNode } from 'react';

// Server wrapper so this (client-rendered) section gets its own title. It is
// part of the signed-in app or a private link, so search engines are told not
// to index it (robots.ts also disallows crawling it).
export const metadata: Metadata = {
  title: 'Modules',
  description: 'Interactive therapy modules and activities in STAAD.',
  robots: { index: false, follow: false },
};

export default function ModulesLayout({ children }: { children: ReactNode }) {
  return children;
}
