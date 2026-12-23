import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { Database } from '../../src/database/database.js';
import type { SourceKind } from '../../src/database/schema.js';
import { SourceLibrary } from '../../src/knowledge/source-library.js';
import { AuditTrail } from '../../src/observability/audit-trail.js';
import { TEMPLATE_DATABASE } from './postgres-container.js';

export async function createDatabaseUrl(): Promise<string> {
  const url = new URL(inject('postgresUrl'));
  url.pathname = '/postgres';
  const administrator = new pg.Client({ connectionString: url.href });
  await administrator.connect();
  const name = `test_${randomBytes(6).toString('hex')}`;
  await administrator.query(`create database ${name} template ${TEMPLATE_DATABASE}`);
  await administrator.end();
  url.pathname = `/${name}`;
  return url.href;
}

export interface SeriesOptions {
  slug: string;
  scopes?: string[];
  audienceRule?: 'host_admitted' | 'name_list';
  expected?: string[];
}

/** Writes the rows a test needs directly, so a test of one part does not depend on another. */
export class Fixture {
  constructor(readonly database: Database) {}

  static async create(options: { retentionDays?: number } = {}): Promise<{ fixture: Fixture; url: string }> {
    const url = await createDatabaseUrl();
    const fixture = new Fixture(new Database(url));
    await fixture.database
      .insertInto('organization')
      .values({ name: 'Example Org', agent_name: 'Aria', retention_days: options.retentionDays ?? 30 })
      .execute();
    return { fixture, url };
  }

  async scope(slug: string): Promise<string> {
    const { id } = await this.database.insertInto('scope').values({ slug, name: slug }).returning('id').executeTakeFirstOrThrow();
    return id;
  }

  async series(options: SeriesOptions): Promise<string> {
    const letters = options.slug.replace(/[^a-z]/g, '').padEnd(10, 'x').slice(0, 10);
    const { id } = await this.database
      .insertInto('meeting_series')
      .values({
        slug: options.slug,
        name: options.slug,
        conference_url: `https://meet.google.com/${letters.slice(0, 3)}-${letters.slice(3, 7)}-${letters.slice(7, 10)}`,
        audience_rule: options.audienceRule ?? 'host_admitted',
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const scopeId of options.scopes ?? []) {
      await this.database.insertInto('series_scope').values({ series_id: id, scope_id: scopeId }).execute();
    }
    for (const name of options.expected ?? []) {
      await this.database
        .insertInto('series_expected_participant')
        .values({ series_id: id, normalized_name: name.toLowerCase() })
        .execute();
    }
    return id;
  }

  async source(title: string, scopeIds: string[]): Promise<string> {
    const { id } = await this.database
      .insertInto('source')
      .values({ kind: 'document', title, origin: title, occurred_at: new Date(), extraction_state: 'not_applicable' })
      .returning('id')
      .executeTakeFirstOrThrow();
    for (const scopeId of scopeIds) {
      await this.database.insertInto('source_scope').values({ source_id: id, scope_id: scopeId }).execute();
    }
    return id;
  }

  /** Imports text the way an operator does. */
  async import(title: string, scopeIds: string[], text: string, kind: SourceKind = 'meeting_transcript', date = '2026-03-02') {
    const { id } = await new SourceLibrary(this.database, new AuditTrail(this.database)).import(
      { kind, title, origin: 'test', occurredAt: new Date(`${date}T00:00:00Z`), scopeIds, text },
      'operator:test',
    );
    return id;
  }

  async present(occurrenceId: string, ...names: string[]): Promise<void> {
    for (const name of names) {
      await this.database
        .insertInto('occurrence_participant')
        .values({
          occurrence_id: occurrenceId,
          transport_participant_id: name,
          display_name: name,
          present: true,
          last_event_at: new Date(),
        })
        .execute();
    }
  }
}
