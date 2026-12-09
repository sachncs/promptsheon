import type { Locator, Page } from '@playwright/test';

/**
 * The visible toast containing `text`. Toast text is also mirrored into an
 * aria-live region for screen readers, so a plain text match can find two
 * elements; matching the toast's list item finds only the one people see.
 */
export function toast(page: Page, text: string): Locator {
  return page.getByRole('listitem').filter({ hasText: text });
}
