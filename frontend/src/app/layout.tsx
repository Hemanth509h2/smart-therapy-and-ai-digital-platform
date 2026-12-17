import React from 'react';
import type { Metadata } from 'next';
import AuthProvider from '@/components/AuthProvider';
import { PageRefreshProvider } from '@/lib/pageRefresh';
import ThemeProvider from '@/components/ThemeProvider';
import LazyToaster from '@/components/LazyToaster';
import OfflineBanner from '@/components/OfflineBanner';
import { TopUpHost } from '@/components/billing/TopUpDialog';
import { SupportContactProvider } from '@/components/SupportContactProvider';
import { SITE_DESCRIPTION, SITE_TITLE, siteUrl } from '@/lib/site';
import { CookieConsent, ConsentedAnalytics } from '@/components/CookieConsent';
import './fonts';
import './globals.css';
import './staad-design.css';
import './staad-extras.css';

const TITLE = SITE_TITLE;
const DESCRIPTION = SITE_DESCRIPTION;

// metadataBase (see lib/site.ts) gives link previews absolute image URLs.
// Open Graph and Twitter tags make a shared link (WhatsApp, Slack, LinkedIn,
// X, iMessage) show a preview card with a title, description and image
// instead of a bare URL. The image comes from opengraph-image.tsx.
export const metadata: Metadata = {
  metadataBase: siteUrl(),
  // Pages and segment layouts set a short title ("Privacy Policy"); the
  // template turns it into "Privacy Policy — STAAD".
  title: { default: TITLE, template: '%s — STAAD' },
  description: DESCRIPTION,
  applicationName: 'STAAD',
  openGraph: {
    type: 'website',
    siteName: 'STAAD',
    title: TITLE,
    description: DESCRIPTION,
    locale: 'en_IN',
  },
  twitter: {
    card: 'summary_large_image',
    title: TITLE,
    description: DESCRIPTION,
  },
};

export default function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <html lang="en">
      <body>
        <ThemeProvider>
          <SupportContactProvider>
            <AuthProvider>
              {/* The sidebar's Refresh button remounts the page from here. */}
              <PageRefreshProvider>{children}</PageRefreshProvider>
              {/* Offers a top-up when a therapist reaches a plan limit. */}
              <TopUpHost />
            </AuthProvider>
          </SupportContactProvider>
          <LazyToaster />
          {/* Says when the connection drops; keeps the page as it is. */}
          <OfflineBanner />
          <CookieConsent />
        </ThemeProvider>
        {/* Vercel Web Analytics (page views, visitors), only after the visitor
            accepts analytics in the cookie banner. */}
        <ConsentedAnalytics />
      </body>
    </html>
  );
}
