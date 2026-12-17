'use client';

import React from 'react';
import { Btn } from '@/components/staad/parts';
import { IconArrowRightXs } from '@/components/staad/icons';
import type { PolicyBlock, PolicySection } from '@/content/legal';
import { SUPPORT_EMAIL as DEFAULT_SUPPORT_EMAIL } from '@/content/help';
import { useSupportEmail } from '@/components/SupportContactProvider';
import CookieSettingsButton from '@/components/CookieSettingsButton';

const para: React.CSSProperties = { margin: '0 0 14px', fontSize: 15, lineHeight: '25px', color: 'var(--ink)' };

function contactText(text: string, supportEmail: string) {
  const parts = text.split(DEFAULT_SUPPORT_EMAIL);
  return parts.flatMap((part, index) => index === parts.length - 1
    ? [part]
    : [part, <a key={`${index}-${part}`} href={`mailto:${supportEmail}`} style={{ color: 'var(--sage)', textDecoration: 'underline' }}>{supportEmail}</a>]);
}

function Block({ block, supportEmail }: { block: PolicyBlock; supportEmail: string }) {
  if (Array.isArray(block)) {
    return (
      <ul style={{ ...para, paddingLeft: 22, display: 'grid', gap: 8 }}>
        {block.map((item) => (
          <li key={item}>{contactText(item, supportEmail)}</li>
        ))}
      </ul>
    );
  }
  return <p style={para}>{contactText(block, supportEmail)}</p>;
}

interface Props {
  title: string;
  updated: string;
  intro: string[];
  sections: PolicySection[];
  // This page's path, left out of the footer links to the other legal pages.
  current: string;
}

const LEGAL_LINKS = [
  { href: '/privacy', label: 'Privacy Policy' },
  { href: '/terms', label: 'Terms & Conditions' },
  { href: '/refunds', label: 'Refund Policy' },
  { href: '/subprocessors', label: 'Sub-processors' },
];

// Public pages: reachable signed out (see AuthProvider) so they can be linked
// from sign-up, the session consent prompt and guest invites.
export default function LegalPage({ title, updated, intro, sections, current }: Props) {
  const supportEmail = useSupportEmail();
  return (
    <main className="staad-ui" style={{ padding: '48px 16px 80px' }}>
      <article style={{ maxWidth: 760, margin: '0 auto' }}>
        <img src="/assests/staad-emblem.svg" alt="STAAD" width={36} height={36} />

        <header style={{ margin: '28px 0 32px' }}>
          <div className="eyebrow">Legal</div>
          <h1 className="phead__title">{title}</h1>
          <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--muted)' }}>Last updated {updated}</p>
        </header>

        {intro.map((p) => (
          <p key={p} style={para}>{contactText(p, supportEmail)}</p>
        ))}

        <nav
          aria-label="Contents"
          className="card"
          style={{ margin: '28px 0 40px', padding: '20px 24px' }}
        >
          <div className="eyebrow" style={{ marginBottom: 10 }}>Contents</div>
          <ol style={{ margin: 0, paddingLeft: 22, display: 'grid', gap: 6, fontSize: 14, lineHeight: '21px' }}>
            {sections.map((s) => (
              <li key={s.id}>
                <a href={`#${s.id}`} style={{ color: 'var(--ink)' }}>{s.title}</a>
              </li>
            ))}
          </ol>
        </nav>

        {sections.map((s, i) => (
          <section key={s.id} id={s.id} style={{ marginBottom: 36, scrollMarginTop: 24 }}>
            <h2 className="empty__h" style={{ marginBottom: 14 }}>
              {i + 1}. {s.title}
            </h2>
            {s.body.map((b, j) => (
              <Block key={j} block={b} supportEmail={supportEmail} />
            ))}
          </section>
        ))}

        <footer
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            gap: 10,
            paddingTop: 24,
            borderTop: '1px solid var(--line)',
          }}
        >
          <Btn variant="primary" icon={<IconArrowRightXs />} href="/">Go to home</Btn>
          {LEGAL_LINKS.filter((l) => l.href !== current).map((l) => (
            <Btn key={l.href} variant="ghost" href={l.href}>{l.label}</Btn>
          ))}
          <Btn variant="ghost" href="/help">Help &amp; Support</Btn>
          <CookieSettingsButton />
          <p style={{ flexBasis: '100%', margin: '8px 0 0', fontSize: 12, color: 'var(--ink-muted)' }}>
            © {new Date().getFullYear()} STAAD. All rights reserved.
          </p>
        </footer>
      </article>
    </main>
  );
}
