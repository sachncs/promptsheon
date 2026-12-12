/**
 * Says why a release evaluation's run started afresh instead of continuing the
 * interrupted evaluation before it (so every case was executed, and charged,
 * again), in a list of runs. Renders nothing for a run that has no such reason.
 */
export function FreshStartNote({ reason }: { reason: string | undefined }) {
  if (!reason) return null;
  return (
    <p className="line-clamp-2 max-w-xs text-xs text-text-muted" title={reason}>
      Started afresh: {reason}
    </p>
  );
}
