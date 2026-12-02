import type { Metadata } from 'next';
import LegalPage from '@/components/LegalPage';
import { TERMS_INTRO, TERMS_SECTIONS, TERMS_UPDATED } from '@/content/terms';

export const metadata: Metadata = {
  // The root layout's title template adds " — STAAD".
  title: 'Terms & Conditions',
  alternates: { canonical: '/terms' },
  description: 'The rules for using STAAD: accounts, therapist responsibilities, AI features, plans and payments, and liability.',
};

export default function TermsPage() {
  return (
    <LegalPage
      title="Terms & Conditions"
      updated={TERMS_UPDATED}
      intro={TERMS_INTRO}
      sections={TERMS_SECTIONS}
      current="/terms"
    />
  );
}
