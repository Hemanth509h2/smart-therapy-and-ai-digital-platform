import type { EmailContent } from './layout';
import { emailLink, formatDateIST, formatDateTimeIST, formatInr } from './format';
import { escapeHtml, safeHref } from '@/lib/http/html';

/**
 * Every email STAAD sends, in one file:
 *   1. Service emails to therapists and clients (account, billing, sessions)
 *   2. Admin alerts (notify.ts alertAdmins)
 *   3. Emails with their own HTML (invites, support, plan reminders, admin
 *      messages), which return { subject, text, html } ready for sendMail
 *
 * Sections 1 and 2 are plain content: layout.ts turns it into HTML + text
 * and escapes everything. Section 3 builds its HTML here and must escape
 * every value with escapeHtml / safeHref.
 *
 * Privacy rule for all of them: no diagnosis, notes, report text, transcript,
 * progress data or risk details. Session emails carry names, times and links
 * only; client emails carry the therapist's name and the time.
 */

const hi = (firstName?: string | null) => `Hi ${firstName?.trim() || 'there'},`;
const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

// ── Account ───────────────────────────────────────────────────────────────────

export function welcomeEmail(p: { firstName?: string | null }): EmailContent {
  return {
    tag: 'account.welcome',
    audience: 'account',
    subject: 'Welcome to STAAD',
    greeting: hi(p.firstName),
    paragraphs: [
      'Your STAAD therapist account is ready. You can add clients, schedule sessions and run therapy modules from your dashboard.',
      'You accepted our Privacy Policy and Terms & Conditions when you set up your account. You can read them again at any time.',
    ],
    button: { label: 'Open STAAD', url: emailLink('/') },
    links: [
      { label: 'Privacy Policy', url: emailLink('/privacy') },
      { label: 'Terms & Conditions', url: emailLink('/terms') },
      { label: 'Help & Support', url: emailLink('/help') },
    ],
  };
}

/** "Forgot password": a link to the website's /reset-password page. */
export function passwordResetEmail(p: { firstName?: string | null; url: string; googleOnly: boolean }): EmailContent {
  return {
    tag: 'account.password_reset',
    audience: 'account',
    subject: 'Reset your STAAD password',
    greeting: hi(p.firstName),
    paragraphs: [
      'We received a request to reset the password for your STAAD account. Use the button below to choose a new one.',
      'The link works once and expires in about an hour.',
      ...(p.googleOnly
        ? ['You normally sign in with Google. You can keep doing that; setting a password here adds email-and-password sign-in as well.']
        : []),
    ],
    button: { label: 'Choose a new password', url: p.url },
    footnote: "If you didn't ask for this, you can ignore this email: your password stays the same.",
  };
}

/** Sent after a password was reset, so an unexpected change doesn't go unnoticed. */
export function passwordChangedEmail(p: { firstName?: string | null; at: Date }): EmailContent {
  return {
    tag: 'account.password_changed',
    audience: 'account',
    subject: 'Your STAAD password was changed',
    greeting: hi(p.firstName),
    paragraphs: [
      `The password for your STAAD account was changed on ${formatDateTimeIST(p.at)}.`,
      'Other devices that were signed in to STAAD will be signed out within about an hour and will need the new password.',
    ],
    footnote: "If you didn't change it, reset your password from the STAAD sign-in page straight away and contact us.",
    button: { label: 'Go to sign-in', url: emailLink('/auth') },
  };
}

export function dataExportEmail(p: { firstName?: string | null; at: Date }): EmailContent {
  return {
    tag: 'account.export',
    audience: 'account',
    subject: 'A copy of your STAAD data was downloaded',
    greeting: hi(p.firstName),
    paragraphs: [`A copy of your STAAD data was downloaded on ${formatDateTimeIST(p.at)}.`],
    footnote: "If this wasn't you, reset your password from the STAAD sign-in page straight away and contact us.",
    button: { label: 'Go to sign-in', url: emailLink('/auth') },
  };
}

export function loginAlertEmail(p: {
  firstName?: string | null;
  at: Date;
  method: string;
  device: string;
  location?: string | null;
  ip?: string | null;
}): EmailContent {
  const details: Array<[string, string]> = [
    ['When', formatDateTimeIST(p.at)],
    ['Signed in with', p.method],
    ['Device', p.device],
  ];
  if (p.location) details.push(['Approximate location', p.location]);
  if (p.ip) details.push(['IP address', p.ip]);
  return {
    tag: 'account.login',
    audience: 'account',
    subject: 'New sign-in to your STAAD account',
    greeting: hi(p.firstName),
    paragraphs: ['Your STAAD account was just signed in to. If this was you, there is nothing else to do.'],
    details,
    footnote:
      "If this wasn't you, reset your password from the STAAD sign-in page straight away (if you sign in with Google, secure your Google account too) and contact us.",
    button: { label: 'Go to sign-in', url: emailLink('/auth') },
  };
}

/** The code a new email-and-password account enters to confirm its email (lib/auth/signupCode.ts). */
export function signupCodeEmail(p: { code: string; minutes: number }): EmailContent {
  return {
    tag: 'account.signup_code',
    audience: 'account',
    subject: 'Confirm your email for STAAD',
    greeting: hi(null),
    paragraphs: [
      'Thanks for signing up to STAAD. To confirm this is your email address, enter this code on the sign-up page:',
      p.code,
      `The code expires in ${p.minutes} minutes. Never share it: STAAD will never ask you for it.`,
    ],
    footnote: "If you didn't sign up for STAAD, you can ignore this email: no account will be created without this code.",
  };
}

export function accountDeletedEmail(p: { firstName?: string | null; at: Date }): EmailContent {
  return {
    tag: 'account.deleted',
    audience: 'account',
    subject: 'Your STAAD account has been deleted',
    greeting: hi(p.firstName),
    paragraphs: [
      `Your STAAD account was deleted on ${formatDateTimeIST(p.at)}. Your profile, clients, sessions, notes and reports have been removed.`,
      'Payment records are kept for the period tax law requires, as our Privacy Policy explains.',
    ],
    footnote: "If you didn't ask for this, reply to this email or contact us straight away.",
    links: [{ label: 'Privacy Policy', url: emailLink('/privacy') }],
  };
}

export function termsAcceptedEmail(p: { firstName?: string | null; version: string; at: Date }): EmailContent {
  return {
    tag: 'account.terms',
    audience: 'account',
    subject: 'You accepted the updated STAAD Privacy Policy and Terms',
    greeting: hi(p.firstName),
    paragraphs: ['This confirms that you accepted the updated STAAD Privacy Policy and Terms & Conditions.'],
    details: [
      ['Version', p.version],
      ['Accepted', formatDateTimeIST(p.at)],
    ],
    links: [
      { label: 'Privacy Policy', url: emailLink('/privacy') },
      { label: 'Terms & Conditions', url: emailLink('/terms') },
    ],
  };
}

export function unsubscribedEmail(p: { firstName?: string | null }): EmailContent {
  return {
    tag: 'account.unsubscribed',
    audience: 'account',
    subject: "You're unsubscribed from STAAD product updates",
    greeting: hi(p.firstName),
    paragraphs: [
      "You won't receive STAAD product updates and news any more.",
      'You will still get service emails about your account, plan and sessions. You can turn product updates back on from your Profile.',
    ],
    button: { label: 'Open Profile', url: emailLink('/profile') },
  };
}

// ── Billing ───────────────────────────────────────────────────────────────────

const NO_AUTO_RENEWAL = 'No auto-renewal: STAAD plans are paid once for the term you choose and never charge you automatically.';
const billingLinks = () => [
  { label: 'Plans', url: emailLink('/plans') },
  { label: 'Refund Policy', url: emailLink('/refunds') },
];

export function planRequestReceivedEmail(p: {
  firstName?: string | null; planName: string; months: number; total: number; needsApproval: boolean;
}): EmailContent {
  return {
    tag: 'billing.request',
    audience: 'account',
    subject: `We received your request for the ${p.planName} plan`,
    greeting: hi(p.firstName),
    paragraphs: [
      p.needsApproval
        ? 'We received your plan request. An administrator will review it, and we will email you as soon as it is approved. You pay only after approval.'
        : 'We received your plan request. You can pay for it from the Plans page.',
      NO_AUTO_RENEWAL,
    ],
    details: [
      ['Plan', p.planName],
      ['Term', plural(p.months, 'month')],
      ['Total', formatInr(p.total)],
    ],
    links: billingLinks(),
  };
}

export function planRequestApprovedEmail(p: {
  firstName?: string | null; planName: string; months: number; total: number; awaitingPayment: boolean;
}): EmailContent {
  return {
    tag: 'billing.approved',
    audience: 'account',
    subject: p.awaitingPayment ? `Your ${p.planName} plan is approved: complete payment` : `Your ${p.planName} plan is active`,
    greeting: hi(p.firstName),
    paragraphs: [
      p.awaitingPayment
        ? 'Your plan request was approved. Pay from the Plans page to start it; the price below is fixed for this approval.'
        : 'Your plan request was approved and your plan has started. Nothing to pay.',
      NO_AUTO_RENEWAL,
    ],
    details: [
      ['Plan', p.planName],
      ['Term', plural(p.months, 'month')],
      ['Total', formatInr(p.total)],
    ],
    button: { label: p.awaitingPayment ? 'Pay now' : 'Open Plans', url: emailLink('/plans') },
    links: [{ label: 'Refund Policy', url: emailLink('/refunds') }],
  };
}

export function planRequestDeclinedEmail(p: { firstName?: string | null; planName: string }): EmailContent {
  return {
    tag: 'billing.declined',
    audience: 'account',
    subject: `Your request for the ${p.planName} plan was not approved`,
    greeting: hi(p.firstName),
    paragraphs: [
      `Your request for the ${p.planName} plan was not approved. If you had already paid for it, we will refund the full amount to your original payment method.`,
      'You can request another plan from the Plans page, or reply to this email if you have questions.',
      NO_AUTO_RENEWAL,
    ],
    links: billingLinks(),
  };
}

export function paymentReceiptEmail(p: {
  firstName?: string | null; planName: string; months: number; amount: number;
  discount?: number | null; couponCode?: string | null; offerName?: string | null; orderId: string; paidAt: Date; periodEnd?: Date | null;
}): EmailContent {
  const details: Array<[string, string]> = [
    ['Plan', p.planName],
    ['Term', plural(p.months, 'month')],
  ];
  if (p.couponCode) details.push(['Coupon', `${p.couponCode}${p.discount ? ` (−${formatInr(p.discount)})` : ''}`]);
  else if (p.offerName) details.push(['Offer', `${p.offerName}${p.discount ? ` (−${formatInr(p.discount)})` : ''}`]);
  details.push(['Amount paid', formatInr(p.amount)], ['Order ID', p.orderId], ['Paid on', formatDateTimeIST(p.paidAt)]);
  if (p.periodEnd) details.push(['Plan ends', formatDateIST(p.periodEnd)]);
  return {
    tag: 'billing.receipt',
    audience: 'account',
    subject: `Payment received: STAAD ${p.planName} plan`,
    greeting: hi(p.firstName),
    paragraphs: ['Thank you. We received your payment and your plan is active. Keep this email as your receipt.', NO_AUTO_RENEWAL],
    details,
    links: billingLinks(),
  };
}

export function paymentFailedEmail(p: { firstName?: string | null; planName: string; amount: number; orderId: string }): EmailContent {
  return {
    tag: 'billing.failed',
    audience: 'account',
    subject: 'Your STAAD payment was not completed',
    greeting: hi(p.firstName),
    paragraphs: [
      'Your payment was not completed, so your plan has not started. If any money left your account, your bank will return it automatically, usually within 5–7 working days.',
      'You can try again from the Plans page.',
      NO_AUTO_RENEWAL,
    ],
    details: [
      ['Plan', p.planName],
      ['Amount', formatInr(p.amount)],
      ['Order ID', p.orderId],
    ],
    button: { label: 'Try again', url: emailLink('/plans') },
    links: [{ label: 'Refund Policy', url: emailLink('/refunds') }],
  };
}

// Top-ups: extra sessions, clients or AI reports on top of a plan
// (lib/billing/topUps.ts). `label` is topUpLabel(), e.g. "5 extra sessions".

export function topUpReceiptEmail(p: {
  firstName?: string | null; label: string; amount: number; orderId: string; paidAt: Date; expiresAt?: Date | null;
}): EmailContent {
  const details: Array<[string, string]> = [
    ['Top-up', p.label],
    ['Amount paid', formatInr(p.amount)],
    ['Order ID', p.orderId],
    ['Paid on', formatDateTimeIST(p.paidAt)],
  ];
  if (p.expiresAt) details.push(['Available until', formatDateIST(new Date(p.expiresAt.getTime() - 1))]);
  return {
    tag: 'billing.topup_receipt',
    audience: 'account',
    subject: `Payment received: ${p.label}`,
    greeting: hi(p.firstName),
    paragraphs: ['Thank you. We received your payment and your top-up is ready to use. Keep this email as your receipt.', 'Top-ups are a one-time purchase and never renew.'],
    details,
    links: billingLinks(),
  };
}

export function topUpFailedEmail(p: { firstName?: string | null; label: string; amount: number; orderId: string }): EmailContent {
  return {
    tag: 'billing.topup_failed',
    audience: 'account',
    subject: 'Your STAAD top-up payment was not completed',
    greeting: hi(p.firstName),
    paragraphs: [
      'Your payment was not completed, so your top-up has not started. If any money left your account, your bank will return it automatically, usually within 5–7 working days.',
      'You can try again from the Plans page.',
    ],
    details: [
      ['Top-up', p.label],
      ['Amount', formatInr(p.amount)],
      ['Order ID', p.orderId],
    ],
    button: { label: 'Try again', url: emailLink('/plans') },
    links: [{ label: 'Refund Policy', url: emailLink('/refunds') }],
  };
}

export function topUpApprovedEmail(p: { firstName?: string | null; label: string; price: number }): EmailContent {
  return {
    tag: 'billing.topup_approved',
    audience: 'account',
    subject: `Your top-up is approved: complete payment`,
    greeting: hi(p.firstName),
    paragraphs: ['Your top-up request was approved. Pay from the Plans page to start using it.'],
    details: [
      ['Top-up', p.label],
      ['Price', formatInr(p.price)],
    ],
    button: { label: 'Pay now', url: emailLink('/plans') },
    links: [{ label: 'Refund Policy', url: emailLink('/refunds') }],
  };
}

export function topUpDeclinedEmail(p: { firstName?: string | null; label: string }): EmailContent {
  return {
    tag: 'billing.topup_declined',
    audience: 'account',
    subject: 'Your top-up request was not approved',
    greeting: hi(p.firstName),
    paragraphs: [
      `Your request for ${p.label} was not approved. You have not been charged.`,
      'You can upgrade your plan from the Plans page, or reply to this email if you have questions.',
    ],
    links: billingLinks(),
  };
}

export function planCancelledEmail(p: { firstName?: string | null; planName: string; endsAt: Date; undone: boolean }): EmailContent {
  return p.undone
    ? {
        tag: 'billing.cancel_undone',
        audience: 'account',
        subject: `Your ${p.planName} plan will continue`,
        greeting: hi(p.firstName),
        paragraphs: [`You undid the cancellation. Your ${p.planName} plan continues until ${formatDateIST(p.endsAt)}.`, NO_AUTO_RENEWAL],
        links: billingLinks(),
      }
    : {
        tag: 'billing.cancelled',
        audience: 'account',
        subject: `Your ${p.planName} plan is cancelled`,
        greeting: hi(p.firstName),
        paragraphs: [
          `Your ${p.planName} plan is cancelled. You keep everything it includes until ${formatDateIST(p.endsAt)}, then your account moves to the free tier. Your clients, notes and records are kept.`,
          'You can undo the cancellation from the Plans page until then.',
          NO_AUTO_RENEWAL,
        ],
        links: billingLinks(),
      };
}

export function planEndedEmail(p: { firstName?: string | null; planName: string; endedAt: Date }): EmailContent {
  return {
    tag: 'billing.ended',
    audience: 'account',
    subject: `Your STAAD ${p.planName} plan has ended`,
    greeting: hi(p.firstName),
    paragraphs: [
      `Your ${p.planName} plan ended on ${formatDateIST(p.endedAt)}, and your account is now on the free tier. Your clients, notes and records are kept; features outside the free tier are locked.`,
      'To continue with a paid plan, choose one on the Plans page.',
      NO_AUTO_RENEWAL,
    ],
    button: { label: 'Choose a plan', url: emailLink('/plans') },
    links: [{ label: 'Refund Policy', url: emailLink('/refunds') }],
  };
}

// ── Sessions: to the client (or parent / guardian) ────────────────────────────

const CLIENT_LINK_NOTE = 'Your therapist will send you the link to join before the session. You will not need an account or password.';

export type SessionChange = 'scheduled' | 'rescheduled' | 'cancelled';

export function clientSessionEmail(p: {
  change: SessionChange; therapistName: string; when: Date; previous?: Date | null;
  /** The client's join link, when one could be included. */
  joinUrl?: string | null;
}): EmailContent {
  const therapist = p.therapistName.trim() || 'your therapist';
  if (p.change === 'cancelled') {
    return {
      tag: 'sessions.client_cancelled',
      audience: 'session',
      subject: `Session cancelled: ${formatDateTimeIST(p.when)}`,
      greeting: 'Hello,',
      paragraphs: [
        `Your online session with ${therapist} on ${formatDateTimeIST(p.when)} has been cancelled.`,
        'Your therapist will contact you to arrange another time.',
      ],
    };
  }
  const details: Array<[string, string]> = [['With', therapist], ['When', formatDateTimeIST(p.when)]];
  if (p.change === 'rescheduled' && p.previous) details.push(['Previously', formatDateTimeIST(p.previous)]);
  return {
    tag: p.change === 'rescheduled' ? 'sessions.client_rescheduled' : 'sessions.client_scheduled',
    audience: 'session',
    subject: p.change === 'rescheduled'
      ? `Session moved to ${formatDateTimeIST(p.when)}`
      : `Session booked: ${formatDateTimeIST(p.when)}`,
    greeting: 'Hello,',
    paragraphs: [
      p.change === 'rescheduled'
        ? `Your online session with ${therapist} has a new time.`
        : `An online session with ${therapist} has been booked.`,
      p.joinUrl
        ? 'Use the button below to join at the session time. You will not need an account or password. Keep this link private: it is only for you.'
        : CLIENT_LINK_NOTE,
    ],
    details,
    ...(p.joinUrl ? { button: { label: 'Join the session', url: p.joinUrl } } : {}),
    footnote: 'You are receiving this because your therapist entered this email address for session updates. If this reached you by mistake, please let us know.',
  };
}

/** The join link, sent when the therapist picks "Send by email" for a session. */
export function sessionLinkEmail(p: { therapistName: string; when: Date; joinUrl: string }): EmailContent {
  const therapist = p.therapistName.trim() || 'Your therapist';
  return {
    tag: 'sessions.client_link',
    audience: 'session',
    subject: `Your session link with ${therapist}`,
    greeting: 'Hello,',
    paragraphs: [
      `${therapist} has sent you the link to your online STAAD therapy session.`,
      'Use the button below to join. You will not need an account or password.',
      'Before you join: use a phone or laptop with a working camera and microphone, open the link in Chrome or Safari and allow camera and microphone access, and sit somewhere quiet and private.',
      'Keep this link private: it is only for you and this session, and it stops working when the session ends.',
    ],
    details: [['With', therapist], ['When', formatDateTimeIST(p.when)]],
    button: { label: 'Join the session', url: p.joinUrl },
    footnote: 'You are receiving this because your therapist entered this email address for session updates. If this reached you by mistake, please let us know.',
  };
}

// ── Sessions: to the therapist ────────────────────────────────────────────────

export function therapistSessionEmail(p: {
  change: SessionChange; firstName?: string | null; clientFirstName?: string | null; when: Date; previous?: Date | null;
  /** True when the client's email included their join link. */
  clientLinkSent?: boolean;
}): EmailContent {
  const who = p.clientFirstName?.trim() ? ` with ${p.clientFirstName.trim()}` : '';
  const verb = p.change === 'scheduled' ? 'booked' : p.change;
  const details: Array<[string, string]> = [['When', formatDateTimeIST(p.when)]];
  if (p.change === 'rescheduled' && p.previous) details.push(['Previously', formatDateTimeIST(p.previous)]);
  return {
    tag: `sessions.therapist_${p.change}`,
    audience: 'session',
    subject: `Session ${verb}: ${formatDateTimeIST(p.when)}`,
    greeting: hi(p.firstName),
    paragraphs: [
      `Your session${who} is ${verb}.`,
      p.change === 'cancelled'
        ? 'The client was told by email if they have an email address on file.'
        : p.clientLinkSent
          ? 'We emailed the client their join link.'
          : 'Send the client their join link from STAAD before the session.',
    ],
    details,
    button: { label: 'Open sessions', url: emailLink('/sessions') },
  };
}

// ── Automation (automation-mail Worker) ───────────────────────────────────────

/** The morning list of a therapist's sessions for one day (client names and times only). */
export function dailyScheduleEmail(p: {
  firstName?: string | null; date: Date; sessions: Array<{ time: string; clientName: string }>;
}): EmailContent {
  const day = formatDateIST(p.date);
  return {
    tag: 'automation.daily_schedule',
    audience: 'session',
    subject: `Your sessions today: ${plural(p.sessions.length, 'session')}, ${day}`,
    greeting: hi(p.firstName),
    paragraphs: [`Here is your STAAD schedule for ${day}.`],
    details: p.sessions.map((s, i) => [`${i + 1}. ${s.time}`, s.clientName.trim() || 'Client']),
    button: { label: 'Open sessions', url: emailLink('/sessions') },
    footnote: 'Sent every morning on days you have sessions.',
  };
}

/** Reminder to a client before a session, with the join link when there is one. */
export function sessionReminderEmail(p: { therapistName: string; when: Date; inLabel: string; joinUrl?: string | null }): EmailContent {
  const therapist = p.therapistName.trim() || 'your therapist';
  return {
    tag: 'automation.session_reminder',
    audience: 'session',
    subject: `Reminder: session ${p.inLabel}, ${formatDateTimeIST(p.when)}`,
    greeting: 'Hello,',
    paragraphs: [
      `This is a reminder that your online session with ${therapist} starts ${p.inLabel}.`,
      p.joinUrl
        ? 'Use the button below to join at the session time. You will not need an account or password. Keep this link private: it is only for you.'
        : CLIENT_LINK_NOTE,
    ],
    details: [['With', therapist], ['When', formatDateTimeIST(p.when)]],
    ...(p.joinUrl ? { button: { label: 'Join the session', url: p.joinUrl } } : {}),
    footnote: 'You are receiving this because your therapist entered this email address for session updates. If this reached you by mistake, please let us know.',
  };
}

export function reportReadyEmail(p: { firstName?: string | null; sessionDate: Date }): EmailContent {
  return {
    tag: 'sessions.report_ready',
    audience: 'session',
    subject: 'Your AI session report is ready',
    greeting: hi(p.firstName),
    paragraphs: [
      `The AI-generated draft report for your session on ${formatDateTimeIST(p.sessionDate)} is ready in STAAD.`,
      'It is a draft: review and edit it before relying on it or sharing it.',
    ],
    button: { label: 'Open sessions', url: emailLink('/sessions') },
  };
}

// ══ 2. Admin alerts ═════════════════════════════════════════════════════════════

/**
 * Alerts emailed to STAAD admins (notify.ts alertAdmins picks recipients and
 * throttles repeats).
 *
 * Admin mailboxes are ordinary email, so alerts never carry patient data:
 * no client names, diagnosis, transcripts, notes, report text or risk details.
 * Therapist names and emails are fine (they are STAAD's own customers).
 */


function alert(tag: string, subject: string, paragraphs: string[], details: Array<[string, string]>, button?: { label: string; path: string }): EmailContent {
  return {
    tag,
    audience: 'admin',
    subject: `[STAAD] ${subject}`,
    paragraphs,
    details,
    ...(button ? { button: { label: button.label, url: emailLink(button.path) } } : {}),
  };
}

export function newTherapistAlert(p: { name: string; email: string; at: Date }): EmailContent {
  return alert('alert.new_therapist', `New therapist signed up: ${p.name}`,
    ['A new therapist created a STAAD account.'],
    [['Name', p.name], ['Email', p.email], ['Signed up', formatDateTimeIST(p.at)]],
    { label: 'Open professionals', path: '/admin/professionals' });
}

export function planRequestAlert(p: { therapistName: string; planName: string; months: number; total: number; needsApproval: boolean }): EmailContent {
  return alert('alert.plan_request',
    p.needsApproval ? `Plan request waiting for approval: ${p.therapistName}` : `New plan request: ${p.therapistName}`,
    [p.needsApproval
      ? 'A therapist requested a plan and is waiting for an admin to approve it. They can only pay after approval.'
      : 'A therapist requested a plan.'],
    [['Therapist', p.therapistName], ['Plan', p.planName], ['Term', plural(p.months, 'month')], ['Total', formatInr(p.total)]],
    { label: 'Review requests', path: '/admin/subscriptions' });
}

export function paymentAlert(p: { ok: boolean; therapistName: string; planName: string; amount: number; orderId: string }): EmailContent {
  return alert(p.ok ? 'alert.payment_received' : 'alert.payment_failed',
    p.ok ? `Payment received: ${formatInr(p.amount)} from ${p.therapistName}` : `Payment not completed: ${p.therapistName}`,
    [p.ok ? 'A payment was received and the plan was activated.' : 'A plan payment failed or was abandoned at checkout.'],
    [['Therapist', p.therapistName], ['Plan', p.planName], ['Amount', formatInr(p.amount)], ['Order ID', p.orderId]],
    { label: 'Open subscriptions', path: '/admin/subscriptions' });
}

export function topUpRequestAlert(p: { therapistName: string; label: string; price: number }): EmailContent {
  return alert('alert.topup_request', `Top-up request waiting for approval: ${p.therapistName}`,
    ['A therapist reached a plan limit and asked to buy a top-up. They can only pay after approval.'],
    [['Therapist', p.therapistName], ['Top-up', p.label], ['Price', formatInr(p.price)]],
    { label: 'Review requests', path: '/admin/subscriptions' });
}

export function topUpPaymentAlert(p: { ok: boolean; therapistName: string; label: string; amount: number; orderId: string }): EmailContent {
  return alert(p.ok ? 'alert.topup_paid' : 'alert.topup_failed',
    p.ok ? `Top-up payment received: ${formatInr(p.amount)} from ${p.therapistName}` : `Top-up payment not completed: ${p.therapistName}`,
    [p.ok ? 'A top-up was paid for and has started.' : 'A top-up payment failed or was abandoned at checkout.'],
    [['Therapist', p.therapistName], ['Top-up', p.label], ['Amount', formatInr(p.amount)], ['Order ID', p.orderId]],
    { label: 'Open subscriptions', path: '/admin/subscriptions' });
}

/** A payment that looks like a second charge for the same purchase (lib/billing/cashfree.ts). */
export function duplicatePaymentAlert(p: { therapistName: string; what: string; amount: number; orderId: string; reason: string }): EmailContent {
  return alert('alert.duplicate_payment', `Possible duplicate payment: ${formatInr(p.amount)} from ${p.therapistName} (${p.orderId})`,
    ['A payment came in for something that was already paid for or closed. It was honoured, so the therapist got what they paid for, but they may have been charged twice. Check the order and refund it if needed.',
     p.reason],
    [['Therapist', p.therapistName], ['Bought', p.what], ['Amount', formatInr(p.amount)], ['Order ID', p.orderId]],
    { label: 'Open subscriptions', path: '/admin/subscriptions' });
}

export function planCancelledAlert(p: { therapistName: string; planName: string; endsAt: Date; undone: boolean }): EmailContent {
  return alert(p.undone ? 'alert.cancel_undone' : 'alert.plan_cancelled',
    p.undone ? `Cancellation undone: ${p.therapistName}` : `Plan cancelled: ${p.therapistName}`,
    [p.undone ? 'A therapist undid their plan cancellation.' : 'A therapist cancelled their plan. They keep access until the end of the paid term.'],
    [['Therapist', p.therapistName], ['Plan', p.planName], ['Term ends', formatDateIST(p.endsAt)]],
    { label: 'Open subscriptions', path: '/admin/subscriptions' });
}

export function plansEndedSummaryAlert(p: { items: Array<{ therapistName: string; planName: string; toFreeTier: boolean }>; at: Date }): EmailContent {
  return alert('alert.plans_ended', `${plural(p.items.length, 'plan')} ended today`,
    [`The daily subscription job ended ${plural(p.items.length, 'plan')} on ${formatDateIST(p.at)}.`],
    p.items.slice(0, 50).map((i) => [i.therapistName, `${i.planName}${i.toFreeTier ? ' · now on free tier' : ' · another plan continues'}`] as [string, string]),
    { label: 'Open subscriptions', path: '/admin/subscriptions' });
}

export function accountDeletedAlert(p: { name: string; email: string; at: Date }): EmailContent {
  return alert('alert.account_deleted', `Account deleted: ${p.name}`,
    ['A therapist deleted their STAAD account and its data. Payment records are kept.'],
    [['Name', p.name], ['Email', p.email], ['Deleted', formatDateTimeIST(p.at)]],
    { label: 'Open audit log', path: '/admin/audit' });
}

/** Severity and therapist name only: never the flag's detail, transcript or client. */
export function safetyFlagAlert(p: { therapistName: string; severity: string; at: Date }): EmailContent {
  return alert('alert.safety_flag', `Safety flag (${p.severity}) raised in a session by ${p.therapistName}`,
    [`A safety flag was raised in a session by ${p.therapistName}, severity ${p.severity}. Details are in the admin console only.`],
    [['Therapist', p.therapistName], ['Severity', p.severity], ['Raised', formatDateTimeIST(p.at)]],
    { label: 'Open risk flags', path: '/admin/sessions?tab=risk' });
}

/** `error` must already be a safe summary (no messages that could hold patient data). */
export function jobFailedAlert(p: { job: string; error: string; at: Date }): EmailContent {
  return alert('alert.job_failed', `Scheduled job failed: ${p.job}`,
    ['A scheduled job failed. It will run again on its next schedule.'],
    [['Job', p.job], ['Failed', formatDateTimeIST(p.at)], ['Error', p.error.slice(0, 300)]],
    { label: 'Open system health', path: '/admin/health' });
}

// ══ 3. Emails with their own HTML ═══════════════════════════════════════════════

/** A finished email for sendMail. */
export interface RawEmail { subject: string; text: string; html: string }

const esc = escapeHtml;

/** Admin portal invite (routes/admin/invites.ts). `roleLabel` is a fixed label. */
export function adminInviteEmail(p: { to: string; roleLabel: string; link: string; invitedBy: string | null }): RawEmail {
  const by = p.invitedBy ? ` by ${p.invitedBy}` : '';
  return {
    subject: 'You have been invited to the STAAD admin portal',
    text: [
      `You have been invited${by} to join the STAAD admin portal as ${p.roleLabel}.`,
      '',
      `Accept the invite: ${p.link}`,
      '',
      `Sign in (or create an account) with ${p.to} to accept. The link expires in 7 days.`,
      "If you weren't expecting this, you can ignore this email.",
    ].join('\n'),
    html: `
        <div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5">
          <h2 style="margin:0 0 8px">STAAD admin invite</h2>
          <p>You have been invited${esc(by)} to join the STAAD admin portal as <strong>${esc(p.roleLabel)}</strong>.</p>
          <p><a href="${esc(p.link)}" style="display:inline-block;background:#4a7c59;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600">Accept invite</a></p>
          <p style="color:#6b7280;font-size:13px">Sign in (or create an account) with ${esc(p.to)} to accept. The link expires in 7 days.
          If you weren't expecting this, you can ignore this email.</p>
        </div>
      `,
  };
}

/** "Your STAAD account is ready" with the set-password link (routes/admin/professionals.ts). */
export function professionalWelcomeEmail(p: { to: string; firstName: string; link: string; createdBy: string | null }): RawEmail {
  const by = p.createdBy ? ` by ${p.createdBy}` : '';
  return {
    subject: 'Your STAAD account is ready',
    text: [
      `Hi ${p.firstName},`,
      '',
      `A STAAD professional account has been created for you${by}.`,
      `Set your password to sign in: ${p.link}`,
      '',
      `Then sign in with ${p.to}. If you weren't expecting this, you can ignore this email.`,
    ].join('\n'),
    html: `
        <div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5">
          <h2 style="margin:0 0 8px">Welcome to STAAD</h2>
          <p>Hi ${esc(p.firstName)}, a STAAD professional account has been created for you${esc(by)}.</p>
          <p><a href="${esc(p.link)}" style="display:inline-block;background:#4a7c59;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600">Set your password</a></p>
          <p style="color:#6b7280;font-size:13px">Then sign in with ${esc(p.to)}. If you weren't expecting this, you can ignore this email.</p>
        </div>
      `,
  };
}

/** "Your plan ends in N days" renewal reminder (routes/cron.ts). */
export function planEndingReminderEmail(p: { firstName: string; planName: string; end: Date; days: number; url: string | null }): RawEmail {
  const when = p.days <= 0 ? 'today' : p.days === 1 ? 'tomorrow' : `in ${p.days} days`;
  const endText = p.end.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
  const name = p.firstName?.trim() || 'there';
  const text = [
    `Hi ${name},`,
    '',
    `Your STAAD ${p.planName} plan ends ${when} (${endText}).`,
    'To keep your therapy tools without a break, request a renewal from the Plans page in STAAD.',
    ...(p.url ? [p.url] : []),
    '',
    'If you have already arranged a renewal, you can ignore this email.',
    '',
    '— Team STAAD',
  ].join('\n');
  const html = `
    <div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5">
      <p>Hi ${esc(name)},</p>
      <p>Your STAAD <strong>${esc(p.planName)}</strong> plan ends <strong>${esc(when)}</strong> (${esc(endText)}).</p>
      <p>To keep your therapy tools without a break, request a renewal from the Plans page in STAAD.</p>
      ${p.url && safeHref(p.url) ? `<p><a href="${safeHref(p.url)}" style="display:inline-block;background:#4a7c6b;color:#fff;padding:10px 18px;border-radius:10px;text-decoration:none;font-weight:600">Renew my plan</a></p>` : ''}
      <p style="color:#6b7280;font-size:13px">If you have already arranged a renewal, you can ignore this email.</p>
      <p>— Team STAAD</p>
    </div>
  `;
  return { subject: `Your STAAD ${p.planName} plan ends ${when}`, text, html };
}

/** A new helpdesk ticket, to the support inbox (routes/support.ts). */
export function supportTicketEmail(p: {
  ref: string; name: string; email: string; role: string; category: string; subject: string; message: string;
}): RawEmail {
  const text = [
    `New helpdesk ticket (${p.ref})`,
    '',
    `From:     ${p.name} <${p.email}>`,
    `Role:     ${p.role}`,
    `Category: ${p.category}`,
    `Subject:  ${p.subject}`,
    '',
    'Message:',
    p.message,
  ].join('\n');
  const html = `
      <div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5">
        <h2 style="margin:0 0 4px">New helpdesk ticket</h2>
        <p style="margin:0 0 16px;color:#6b7280">Ref: <strong>${esc(p.ref)}</strong></p>
        <table style="border-collapse:collapse">
          <tr><td style="padding:2px 12px 2px 0;color:#6b7280">From</td><td><strong>${esc(p.name)}</strong> &lt;${esc(p.email)}&gt;</td></tr>
          <tr><td style="padding:2px 12px 2px 0;color:#6b7280">Role</td><td>${esc(p.role)}</td></tr>
          <tr><td style="padding:2px 12px 2px 0;color:#6b7280">Category</td><td>${esc(p.category)}</td></tr>
          <tr><td style="padding:2px 12px 2px 0;color:#6b7280">Subject</td><td>${esc(p.subject)}</td></tr>
        </table>
        <hr style="border:none;border-top:1px solid #e5e7eb;margin:16px 0" />
        <p style="white-space:pre-wrap">${esc(p.message)}</p>
      </div>
    `;
  // Header values: no line breaks (nodemailer also folds these safely).
  return { subject: `[Helpdesk · ${p.category}] ${p.subject.replace(/[\r\n]+/g, ' ')}`, text, html };
}

/** An admin's reply on a support ticket, to the person who opened it (routes/admin/support.ts). */
export function supportReplyEmail(p: { ticketSubject: string; ref: string; body: string }): RawEmail {
  return {
    subject: `Re: ${p.ticketSubject.replace(/[\r\n]+/g, ' ')} [${p.ref}]`,
    text: `${p.body}\n\n— STAAD Support\nTicket ${p.ref}`,
    html: `<div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5">
            <p style="white-space:pre-wrap">${esc(p.body)}</p>
            <p style="color:#6b7280">— STAAD Support<br/>Ticket ${esc(p.ref)}</p></div>`,
  };
}

/** An admin's own message to one professional (routes/admin/therapists.ts). */
export function adminMessageEmail(p: { subject: string; text: string }): RawEmail {
  return {
    subject: p.subject.replace(/[\r\n]+/g, ' '),
    text: p.text,
    html: `<div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5"><p style="white-space:pre-wrap">${esc(p.text)}</p></div>`,
  };
}

/** A product-update broadcast to one opted-in therapist, with their unsubscribe link (routes/admin/messages.ts). */
export function broadcastEmail(p: { subject: string; text: string; unsubscribeUrl: string }): RawEmail {
  const footer = `You are receiving this because you opted in to STAAD product updates. Unsubscribe: ${p.unsubscribeUrl} (or turn off Marketing emails in Profile).`;
  return {
    subject: p.subject.replace(/[\r\n]+/g, ' '),
    text: `${p.text}\n\n--\n${footer}`,
    html:
      `<div style="font-family:system-ui,Arial,sans-serif;color:#1f2937;line-height:1.5;white-space:pre-wrap">${esc(p.text)}</div>` +
      `<p style="font-family:system-ui,Arial,sans-serif;color:#4b5563;font-size:12px;margin-top:24px">You are receiving this because you opted in to STAAD product updates. ` +
      `<a href="${esc(p.unsubscribeUrl)}" style="color:#4b5563">Unsubscribe</a> or turn off Marketing emails in Profile.</p>`,
  };
}

/** An admin's system alert to users (routes/admin/messages.ts); rendered by layout.ts. */
export function systemAlertEmail(p: { subject: string; text: string }): EmailContent {
  return {
    tag: 'admin.system-alert',
    audience: 'service',
    subject: p.subject,
    // Blank lines separate paragraphs; single line breaks are kept inside one.
    paragraphs: String(p.text).split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean),
  };
}

/** "Send test" on Admin > Mail (routes/admin/mail.ts); rendered by layout.ts. */
export function mailTestEmail(p: { kind: string }): EmailContent {
  return {
    tag: 'admin.mail-test',
    subject: `Test email: ${p.kind}`,
    audience: 'admin',
    paragraphs: [
      `This is a test of the "${p.kind}" sender from Admin > Mail.`,
      'If you can read this, the address is allowed to send through the mail server.',
    ],
  };
}
