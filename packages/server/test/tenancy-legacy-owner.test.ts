import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { OrgRepo } from '../src/repos/org.js';
import { buildTestDb } from './helpers/db.js';
import { seedTenant } from './tenancy-fixtures.js';

describe('OrgRepo.findSoleOrganizationId', () => {
  let db: Database.Database;
  beforeEach(() => { db = buildTestDb(); });
  afterEach(() => { db.close(); });

  it('names the built-in legacy organization when it is the only one', () => {
    expect(new OrgRepo(db).findSoleOrganizationId()).toBe('legacy');
  });

  it('is null when no organization exists', () => {
    db.prepare("DELETE FROM orgs WHERE id = 'legacy'").run();
    expect(new OrgRepo(db).findSoleOrganizationId()).toBeNull();
  });

  it('names the only tenant organization, ignoring the legacy placeholder', () => {
    const tenant = seedTenant(db, 'a');
    expect(new OrgRepo(db).findSoleOrganizationId()).toBe(tenant.orgId);
  });

  it('is null when several organizations exist, so legacy data is never handed to a guess', () => {
    seedTenant(db, 'a');
    seedTenant(db, 'b');
    expect(new OrgRepo(db).findSoleOrganizationId()).toBeNull();
  });
});
