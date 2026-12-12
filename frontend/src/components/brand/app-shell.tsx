'use client';

import * as React from 'react';
import { AppSidebar } from './app-sidebar';
import { AppHeader } from './app-header';

export function AppShell({ children }: { children: React.ReactNode }) {
  const [mobileNavOpen, setMobileNavOpen] = React.useState(false);

  React.useEffect(() => {
    if (!mobileNavOpen) return;

    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';

    return () => {
      document.body.style.overflow = previousOverflow;
    };
  }, [mobileNavOpen]);

  return (
    <div className="flex h-screen w-full bg-surface-0 text-foreground">
      <AppSidebar mobileOpen={mobileNavOpen} onMobileClose={() => setMobileNavOpen(false)} />
      <div className="flex min-w-0 flex-1 flex-col">
        <AppHeader
          mobileMenuOpen={mobileNavOpen}
          onMenu={() => setMobileNavOpen((open) => !open)}
        />
        <a
          href="#main-content"
          className="sr-only z-50 rounded-md bg-surface-1 px-3 py-2 text-sm text-text-strong focus:not-sr-only focus:absolute focus:left-4 focus:top-16 focus:ring-2 focus:ring-brand"
        >
          Skip to main content
        </a>
        {/* The main region is the page's scroll container, so it takes keyboard
            focus: a page with no focusable content must still scroll by
            keyboard (WCAG 2.1.1). It is also the skip link's target. A short
            name keeps focus from announcing the whole page. */}
        <main id="main-content" tabIndex={0} aria-label="Page content" className="flex-1 overflow-y-auto focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand/40">
          <div className="mx-auto w-full max-w-7xl px-4 py-6 sm:px-6 sm:py-8">{children}</div>
        </main>
      </div>
    </div>
  );
}
