import type { Metadata } from 'next';
import LegalPage from '@/components/LegalPage';
import { REFUNDS_INTRO, REFUNDS_SECTIONS, REFUNDS_UPDATED } from '@/content/refunds';

export const metadata: Metadata = {
  // The root layout's title template adds " — STAAD".
  title: 'Refund Policy',
  alternates: { canonical: '/refunds' },
  description: 'How STAAD Plans are paid, how to cancel, and when and how you can get a refund.',
};

export default function RefundsPage() {
  return (
    <LegalPage
      title="Refund Policy"
      updated={REFUNDS_UPDATED}
      intro={REFUNDS_INTRO}
      sections={REFUNDS_SECTIONS}
      current="/refunds"
    />
  );
}
