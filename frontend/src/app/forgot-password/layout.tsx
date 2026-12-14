import type { Metadata } from 'next';
import type { ReactNode } from 'react';

// Server wrapper so this (client-rendered) page gets its own title. A
// signed-out account page: kept out of search results (robots.ts also
// disallows crawling it).
export const metadata: Metadata = {
  title: 'Forgot password',
  description: 'Get a link to reset your STAAD password.',
  robots: { index: false, follow: false },
};

export default function ForgotPasswordLayout({ children }: { children: ReactNode }) {
  return children;
}
