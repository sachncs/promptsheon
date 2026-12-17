import { describe, expect, it } from 'vitest';
import { IntentPlanSchema } from './intent-plan.js';
import { IntentSettingValuesSchema, settingKeyOf, settingsFromIntent } from './intent-settings.js';

const read = (resource: string, reason = 'needed on every run') => ({ resource, access: 'read' as const, reason });

describe('settingsFromIntent', () => {
  it('reads the Review tagger\'s go-live cutoff from its permission on the configuration setting', () => {
    const settings = settingsFromIntent({ permissions: [
      read('App Store Connect and Google Play review feeds'),
      read('Review tag table (product analytics store)'),
      { resource: 'Review tag table (product analytics store)', access: 'write', reason: 'to record tags' },
      read('Go-live cutoff configuration setting', 'To compare each review\'s created_at against the go-live cutoff and exclude older reviews.'),
    ] });
    expect(settings).toEqual([{
      key: 'go-live-cutoff',
      name: 'Go-live cutoff',
      description: 'To compare each review\'s created_at against the go-live cutoff and exclude older reviews.',
      secret: false,
    }]);
  });

  it('accepts "setting", "settings" and "config setting", marks credentials secret, and declares a setting once', () => {
    const settings = settingsFromIntent({ permissions: [
      read('Batch size settings'),
      read('Feed API key config setting'),
      read('Webhook signing token setting'),
      read('batch size setting'),
      { resource: 'Region setting', access: 'write', reason: 'not a read' },
      read('Settings'),
    ] });
    expect(settings.map(({ key, name, secret }) => ({ key, name, secret }))).toEqual([
      { key: 'batch-size', name: 'Batch size', secret: false },
      { key: 'feed-api-key', name: 'Feed API key', secret: true },
      { key: 'webhook-signing-token', name: 'Webhook signing token', secret: true },
    ]);
  });

  it('declares nothing for an intent that names no setting', () => {
    expect(settingsFromIntent({ permissions: [read('reviews feed')] })).toEqual([]);
  });

  it('keys a name by its letters and digits', () => {
    expect(settingKeyOf('  Go-live cutoff (UTC) ')).toBe('go-live-cutoff-utc');
    expect(settingKeyOf('***')).toBe('');
  });
});

describe('IntentSettingValuesSchema', () => {
  it('trims values and refuses empty ones and malformed keys', () => {
    expect(IntentSettingValuesSchema.parse({ 'go-live-cutoff': ' 2026-12-01T00:00:00Z ' })).toEqual({ 'go-live-cutoff': '2026-12-01T00:00:00Z' });
    expect(IntentSettingValuesSchema.safeParse({ 'go-live-cutoff': '   ' }).success).toBe(false);
    expect(IntentSettingValuesSchema.safeParse({ 'Go Live': 'x' }).success).toBe(false);
  });
});

describe('IntentPlanSchema settings', () => {
  const plan = {
    intentId: 'i', intentSeq: 1, intentHash: 'a'.repeat(64),
    nodes: [{ id: 'one', name: 'One', description: 'd', goal: 'g', suggestedPrompt: 'p' }],
    edges: [], splitReasons: {}, devCases: [], sealedCases: [], grantRequests: [],
  };

  it('reads a plan made before settings existed as declaring none, unchanged', () => {
    expect(IntentPlanSchema.parse(plan)).not.toHaveProperty('settings');
  });

  it('refuses a setting declared twice', () => {
    const setting = { key: 'cutoff', name: 'Cutoff', description: '', secret: false };
    expect(IntentPlanSchema.safeParse({ ...plan, settings: [setting] }).success).toBe(true);
    expect(IntentPlanSchema.safeParse({ ...plan, settings: [setting, setting] }).success).toBe(false);
  });
});
