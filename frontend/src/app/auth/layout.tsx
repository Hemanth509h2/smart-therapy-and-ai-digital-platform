import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { BUSINESS } from '@/content/business';
import { SITE_DESCRIPTION, SITE_NAME, absoluteUrl } from '@/lib/site';

// Server wrapper for the (client) sign-in page: its title, canonical URL and
// the Organization / WebSite structured data search engines read for the
// site's knowledge panel and name.
export const metadata: Metadata = {
  title: 'Sign in',
  description:
    'Sign in or create a STAAD account: a calm, collaborative therapy platform for therapists working with neurodivergent learners.',
  alternates: { canonical: '/auth' },
};

export default function AuthLayout({ children }: { children: ReactNode }) {
  const home = absoluteUrl('/');
  const jsonLd = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'Organization',
        '@id': `${home}#organization`,
        name: BUSINESS.legalName ?? BUSINESS.brand,
        alternateName: BUSINESS.legalName ? BUSINESS.brand : undefined,
        url: home,
        logo: absoluteUrl('/icon.png'),
        email: BUSINESS.email,
        ...(BUSINESS.phone ? { telephone: BUSINESS.phone } : {}),
      },
      {
        '@type': 'WebSite',
        '@id': `${home}#website`,
        name: SITE_NAME,
        description: SITE_DESCRIPTION,
        url: home,
        publisher: { '@id': `${home}#organization` },
        inLanguage: 'en-IN',
      },
    ],
  };
  return (
    <>
      <script
        type="application/ld+json"
        // JSON.stringify output with "<" escaped cannot close the script tag.
        dangerouslySetInnerHTML={{ __html: JSON.stringify(jsonLd).replace(/</g, '\\u003c') }}
      />
      {children}
    </>
  );
}
