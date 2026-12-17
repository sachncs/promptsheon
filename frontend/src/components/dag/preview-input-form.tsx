'use client';

import { Label } from '@/components/ui/label';
import { Textarea } from '@/components/ui/textarea';
import { FREE_TEXT_FIELD, type PreviewInputField } from '@/lib/preview-inputs';

/** Where the text a preview starts with came from, said to the person. */
export type PreviewExampleSource = 'dataset' | 'plan' | null;

const SOURCE_NOTE: Record<Exclude<PreviewExampleSource, null>, string> = {
  dataset: 'Prefilled from the first case of this agent\'s dataset. Edit it to try your own case.',
  plan: 'Prefilled from the first example case of the plan. Edit it to try your own case.',
};

/**
 * The input a preview run sends, one field per input the manifest declares
 * (or one free-text field), each editable before Run preview.
 */
export function PreviewInputForm({
  fields,
  values,
  source,
  onChange,
}: {
  fields: readonly PreviewInputField[];
  values: Readonly<Record<string, string>>;
  source: PreviewExampleSource;
  onChange: (name: string, value: string) => void;
}) {
  const freeText = fields.length === 1 && fields[0]?.name === FREE_TEXT_FIELD.name;
  return (
    <section aria-labelledby="preview-input-heading" className="space-y-2 border-b border-border-subtle px-4 py-3">
      <h2 id="preview-input-heading" className="text-xs font-medium text-text-muted">Preview input</h2>
      <p className="text-xs text-text-subtle">
        {source ? SOURCE_NOTE[source] : 'Type what the agent should receive, then choose Run preview.'}
      </p>
      <div className={freeText ? '' : 'grid gap-3 md:grid-cols-2'}>
        {fields.map((field) => {
          const id = `preview-input-${field.name}`;
          const hintId = `${id}-hint`;
          const structured = field.format !== '';
          return (
            <div key={field.name}>
              {freeText ? null : <Label htmlFor={id} className="mb-1 block text-xs text-text-muted">{field.name}</Label>}
              <Textarea
                id={id}
                aria-label={freeText ? 'Preview input' : undefined}
                aria-describedby={field.description || structured ? hintId : undefined}
                rows={freeText ? 3 : 2}
                value={values[field.name] ?? ''}
                onChange={(event) => onChange(field.name, event.target.value)}
                placeholder={freeText ? 'e.g. My order #1234 arrived damaged and I need a replacement before Friday.' : undefined}
                className={structured ? 'font-mono text-xs' : 'text-sm'}
              />
              {field.description || structured ? (
                <p id={hintId} className="mt-1 text-xs text-text-subtle">
                  {[field.description, structured ? 'Sent as JSON when it parses.' : ''].filter(Boolean).join(' ')}
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}
