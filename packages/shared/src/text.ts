/**
 * Returns at most `maxUnits` UTF-16 code units of `text` without splitting a
 * surrogate pair. When the cut would separate a pair, the high surrogate is
 * dropped too, so the result is never a malformed string (a lone surrogate
 * is rejected by strict JSON and UTF-8 encoders, including model APIs).
 */
export function truncateUtf16(text: string, maxUnits: number): string {
  if (!Number.isSafeInteger(maxUnits) || maxUnits < 0) throw new RangeError('maxUnits must be a non-negative integer');
  if (text.length <= maxUnits) return text;
  const lastKept = text.charCodeAt(maxUnits - 1);
  const splitsPair = maxUnits > 0 && lastKept >= 0xd800 && lastKept <= 0xdbff;
  return text.slice(0, splitsPair ? maxUnits - 1 : maxUnits);
}
