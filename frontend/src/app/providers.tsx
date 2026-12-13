'use client';

import * as React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { ToastProvider } from '@/components/brand/toast';
import { DATABASE_BUSY_ERROR_CODE } from '@promptsheon/shared/http-retry';
import { ApiError } from '@/lib/api';
import { onSessionIdentityChange } from '@/lib/session';

/** The code the API client gives an answer it refused to accept. */
const INVALID_RESPONSE_ERROR_CODE = 'INVALID_RESPONSE';

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = React.useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 30_000,
            retry: (failureCount, error) => {
              if (error instanceof ApiError && error.status !== undefined && error.status < 500) return false;
              // The API client has already retried a busy database as far as the server allows.
              if (error instanceof ApiError && error.code === DATABASE_BUSY_ERROR_CODE) return false;
              // An answer the client refused (bad shape, a signature naming no key) will not change on a re-read.
              if (error instanceof ApiError && error.code === INVALID_RESPONSE_ERROR_CODE) return false;
              return failureCount < 2;
            },
            retryDelay: (attempt) => Math.min(1_000 * 2 ** attempt, 8_000),
          },
        },
      }),
  );

  // Many query keys leave out the organization, so cached rows belong to
  // whoever was signed in when they were read. Drop them all the moment the
  // identity changes, before the next user's pages can render them.
  React.useEffect(() => onSessionIdentityChange(() => queryClient.clear()), [queryClient]);

  return (
    <ThemeProvider>
      <ToastProvider>
        <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
      </ToastProvider>
    </ThemeProvider>
  );
}
