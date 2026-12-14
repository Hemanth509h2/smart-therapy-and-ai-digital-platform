'use client';

import { Toaster as SileoToaster } from 'sileo';
import { useTheme } from '@/components/ThemeProvider';

/** Mounted once in the root layout (via LazyToaster); follows the app's light/dark theme. */
export default function Toaster() {
  const { theme } = useTheme();
  return <SileoToaster position="top-center" theme={theme} />;
}
