import type { Metadata } from 'next';
import LegalPage from '@/components/LegalPage';
import { PRIVACY_INTRO, PRIVACY_SECTIONS, PRIVACY_UPDATED } from '@/content/privacy';

export const metadata: Metadata = {
  // The root layout's title template adds " — STAAD".
  title: 'Privacy Policy',
  alternates: { canonical: '/privacy' },
  description: 'What STAAD collects, why, who it is shared with, how long it is kept and the rights you have.',
};

export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy Policy"
      updated={PRIVACY_UPDATED}
      intro={PRIVACY_INTRO}
      sections={PRIVACY_SECTIONS}
      current="/privacy"
    />
  );
}
