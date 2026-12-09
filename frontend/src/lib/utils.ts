import { type ClassValue, clsx } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

/** Below this, four decimals would round a real cost to $0.0000. */
const SMALL_USD = 0.0001;

/**
 * Formats a USD amount for display. Costs of single model calls are often
 * fractions of a cent, so amounts below $0.0001 keep two significant digits
 * (`$0.000022`) instead of rounding to zero.
 */
export function formatUsd(amount: number): string {
  if (amount !== 0 && Math.abs(amount) < SMALL_USD) return `$${amount.toPrecision(2)}`;
  return `$${amount.toFixed(4)}`;
}