'use client';

import dynamic from 'next/dynamic';

// Sileo (and the `motion` library it animates with) is only needed once a
// toast is shown, so the toaster is loaded after hydration instead of being
// part of every route's first-load JavaScript.
const LazyToaster = dynamic(() => import('@/components/practice/Toaster'), { ssr: false });

export default LazyToaster;
