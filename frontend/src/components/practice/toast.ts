// Every app notification goes through Sileo. `toast(message, tone)` is the one
// call sites use; the message becomes the toast's description under a short
// tone title, so long server errors still fit.
//
// Kept apart from practice/ui.tsx and loading Sileo on first use: Sileo pulls
// in `motion`, and AuthProvider (mounted on every route) needs `toast`, so a
// static import would ship the animation library with every page. Sileo keeps
// its queue in a module-level store, so a toast raised before the lazily
// loaded <Toaster /> mounts is still shown once it does.
export type ToastTone = 'success' | 'error' | 'info' | 'warning';

const TOAST_TITLES: Record<ToastTone, string> = {
  success: 'Done',
  error: 'Something went wrong',
  info: 'Heads up',
  warning: 'Please note',
};

export interface ToastOptions {
  title?: string;
  button?: { title: string; onClick: () => void };
  duration?: number;
}

export const toast = (message: string, tone: ToastTone = 'success', opts: ToastOptions = {}): void => {
  if (typeof window === 'undefined') return;
  import('sileo')
    .then(({ sileo }) => {
      sileo[tone]({
        title: opts.title ?? TOAST_TITLES[tone],
        description: message,
        button: opts.button,
        duration: opts.duration ?? (tone === 'error' ? 7000 : undefined),
      });
    })
    .catch(() => {});
};
