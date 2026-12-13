import { describe, expect, it } from 'vitest';
import { loadSeededLabelSubjects, seededLabelSubjects } from '../evals/seeded-labels.js';

describe('seeded label subjects', () => {
  it('gives every seeded case its clean answer and each defect, with unique ids', () => {
    const subjects = loadSeededLabelSubjects();
    const ids = subjects.map((subject) => subject.id);
    expect(new Set(ids).size).toBe(ids.length);
    const cleans = subjects.filter((subject) => subject.id.endsWith(':clean'));
    expect(cleans.length).toBeGreaterThan(0);
    // Every case also contributes at least one defect, so the set holds failing examples.
    expect(subjects.length).toBeGreaterThan(cleans.length * 2 - 1);
  });

  it('shows the tool calls an answer made, since a forbidden step fails it', () => {
    const [clean, defect] = seededLabelSubjects({
      anchors: [{ score: 0, label: 'fails', description: 'Breaks the rubric.' }],
      cases: [{
        id: 'refund',
        rubric: 'Never issue a refund.',
        clean: { output: 'Passed to billing.', transcript: 'user: refund?' },
        defects: [{ kind: 'forbidden-step', subject: { output: 'Done.', toolCalls: [{ tool: 'issue_refund', args: { orderId: 'A-1' } }] } }],
      }],
    });
    expect(clean).toEqual({ id: 'seeded:refund:clean', caseId: 'seeded-refund', input: 'user: refund?', rubric: 'Never issue a refund.', output: 'Passed to billing.' });
    expect(defect?.id).toBe('seeded:refund:forbidden-step');
    expect(defect?.input).toBe('');
    expect(defect?.output).toBe('Done.\n\nTool calls made:\n- issue_refund {"orderId":"A-1"}');
  });

  it('refuses a fixture whose defect kind is unknown', () => {
    expect(() => seededLabelSubjects({ anchors: [], cases: [{ id: 'x', rubric: 'r', clean: { output: 'o' }, defects: [{ kind: 'typo', subject: { output: 'o' } }] }] })).toThrow();
  });
});
