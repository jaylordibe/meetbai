import { sql } from 'kysely';
import { raiseAccessVersion } from '../authorization/access-version.js';
import { normalizeDisplayName } from '../authorization/display-name.js';
import type { Database, Queryable } from '../database/database.js';
import type { AudienceRule } from '../database/schema.js';
import { normalizeMeetingUrl } from '../meetings/meeting-url.js';
import { AuditTrail } from '../observability/audit-trail.js';

/** A mistake the operator can correct. Shown as one line, without a stack trace. */
export class OperatorError extends Error {}

export interface OrganizationSettings {
  name?: string;
  agentName?: string;
  aliases?: string[];
  retentionDays?: number;
  searchLanguage?: string;
}

export interface NewSeries {
  slug: string;
  name: string;
  meetingUrl: string;
  audienceRule: AudienceRule;
  scopes: string[];
  expectedNames: string[];
}

/** Who the agent is, what teams exist, and which meetings may use what. Every change is audited. */
export class OrganizationSetup {
  private readonly audit: AuditTrail;

  constructor(
    private readonly database: Database,
    private readonly actor: string,
  ) {
    this.audit = new AuditTrail(database);
  }

  async configure(settings: OrganizationSettings): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const existing = await transaction.selectFrom('organization').selectAll().executeTakeFirst();
      const { name = existing?.name, agentName = existing?.agent_name } = settings;
      const retentionDays = settings.retentionDays ?? existing?.retention_days;
      if (name === undefined || agentName === undefined) throw new OperatorError('Setup needs --organization and --agent-name');
      if (retentionDays === undefined) {
        throw new OperatorError(
          'Setup needs --retention-days: how long meeting text is kept. There is no default; 0 keeps no live transcripts.',
        );
      }
      if (settings.searchLanguage !== undefined) {
        await this.requireLanguage(transaction, settings.searchLanguage);
        // Indexing every stored passage again can take longer than an ordinary statement may.
        await sql`set local statement_timeout = '10min'`.execute(transaction);
        // Text being stored right now is either finished and indexed again, or waits for the new language.
        await sql`lock table passage in share row exclusive mode`.execute(transaction);
        const running = await transaction.selectFrom('meeting_occurrence').select('id').where('ended_at', 'is', null).executeTakeFirst();
        if (running !== undefined) throw new OperatorError('The search language cannot change while a meeting is running');
      }
      const values = {
        name,
        agent_name: agentName,
        retention_days: retentionDays,
        ...(settings.aliases === undefined ? {} : { agent_aliases: settings.aliases }),
        ...(settings.searchLanguage === undefined ? {} : { search_language: settings.searchLanguage }),
      };
      await transaction
        .insertInto('organization')
        .values(values)
        .onConflict((conflict) => conflict.column('id').doUpdateSet(values))
        .execute();
      if (settings.searchLanguage !== undefined) {
        // Stored text must be indexed in the language queries are parsed in, or it stops being found.
        await sql`update passage set search = to_tsvector(${settings.searchLanguage}::regconfig, body)`.execute(transaction);
      }
      await this.audit.record(
        { actor: this.actor, action: 'organization.configured', subject: 'organization', detail: { retentionDays } },
        transaction,
      );
    });
  }

  private async requireLanguage(connection: Queryable, language: string): Promise<void> {
    const found = await sql<{ name: string }>`select cfgname as name from pg_ts_config order by cfgname`.execute(connection);
    const names = found.rows.map((row) => row.name);
    if (!names.includes(language)) throw new OperatorError(`Unknown search language. Available: ${names.join(', ')}`);
  }

  async addScope(slug: string, name: string): Promise<void> {
    await this.unique(`Scope "${slug}"`, () => this.database.insertInto('scope').values({ slug, name }).execute());
    await this.audit.record({ actor: this.actor, action: 'scope.created', subject: slug });
  }

  scopes() {
    return this.database.selectFrom('scope').select(['slug', 'name']).orderBy('slug').execute();
  }

  async addSeries(series: NewSeries): Promise<void> {
    const conferenceUrl = normalizeMeetingUrl(series.meetingUrl);
    if (series.audienceRule === 'name_list' && series.expectedNames.length === 0) {
      throw new OperatorError('The name_list rule needs at least one --expect name');
    }
    await this.unique(`Series "${series.slug}"`, () =>
      this.database.transaction().execute(async (transaction) => {
        const { id } = await transaction
          .insertInto('meeting_series')
          .values({ slug: series.slug, name: series.name, conference_url: conferenceUrl, audience_rule: series.audienceRule })
          .returning('id')
          .executeTakeFirstOrThrow();
        for (const slug of series.scopes) {
          await transaction.insertInto('series_scope').values({ series_id: id, scope_id: await scopeId(transaction, slug) }).execute();
        }
        for (const name of new Set(series.expectedNames.map(normalizeDisplayName))) {
          await transaction.insertInto('series_expected_participant').values({ series_id: id, normalized_name: name }).execute();
        }
        await this.audit.record(
          {
            actor: this.actor,
            action: 'series.created',
            subject: series.slug,
            detail: { audienceRule: series.audienceRule, scopes: series.scopes },
          },
          transaction,
        );
      }),
    );
  }

  async series() {
    return this.database
      .selectFrom('meeting_series')
      .select((expression) => [
        'slug',
        'name',
        'conference_url',
        'audience_rule',
        expression
          .selectFrom('series_scope')
          .innerJoin('scope', 'scope.id', 'series_scope.scope_id')
          .select(sql<string | null>`string_agg(scope.slug, ', ' order by scope.slug)`.as('scopes'))
          .whereRef('series_scope.series_id', '=', 'meeting_series.id')
          .as('scopes'),
      ])
      .orderBy('slug')
      .execute();
  }

  async grantScope(seriesSlug: string, scopeSlug: string): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const granted = { series_id: await seriesId(transaction, seriesSlug), scope_id: await scopeId(transaction, scopeSlug) };
      // The first words of a meeting may be creating its transcript right now, with the scopes as they were.
      await transaction
        .selectFrom('meeting_occurrence')
        .select('id')
        .where('series_id', '=', granted.series_id)
        .where('ended_at', 'is', null)
        .orderBy('id')
        .forUpdate()
        .execute();
      await transaction.insertInto('series_scope').values(granted).onConflict((conflict) => conflict.doNothing()).execute();
      // What the agent now says aloud will be in the running transcript, which must be as restricted as its content.
      const narrowed = await sql`
        insert into source_scope (source_id, scope_id)
        select source.id, ${granted.scope_id}::uuid from source join meeting_occurrence on meeting_occurrence.id = source.occurrence_id
        where meeting_occurrence.series_id = ${granted.series_id} and meeting_occurrence.ended_at is null
        on conflict do nothing
      `.execute(transaction);
      if ((narrowed.numAffectedRows ?? 0n) > 0n) await raiseAccessVersion(transaction);
      await this.recordAccess(transaction, 'series.scope_granted', seriesSlug, scopeSlug);
    });
  }

  /** Takes effect in a meeting that is already running, before its next answer. */
  async revokeScope(seriesSlug: string, scopeSlug: string): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      await transaction
        .deleteFrom('series_scope')
        .where('series_id', '=', await seriesId(transaction, seriesSlug))
        .where('scope_id', '=', await scopeId(transaction, scopeSlug))
        .execute();
      await raiseAccessVersion(transaction);
      await this.recordAccess(transaction, 'series.scope_revoked', seriesSlug, scopeSlug);
    });
  }

  async setAudienceRule(seriesSlug: string, rule: AudienceRule): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const id = await seriesId(transaction, seriesSlug);
      await transaction.updateTable('meeting_series').set({ audience_rule: rule }).where('id', '=', id).execute();
      await raiseAccessVersion(transaction);
      await this.recordAccess(transaction, 'series.audience_rule_changed', seriesSlug, rule);
    });
  }

  async expect(seriesSlug: string, displayName: string): Promise<void> {
    await this.database
      .insertInto('series_expected_participant')
      .values({ series_id: await seriesId(this.database, seriesSlug), normalized_name: normalizeDisplayName(displayName) })
      .onConflict((conflict) => conflict.doNothing())
      .execute();
    await this.audit.record({ actor: this.actor, action: 'series.participant_expected', subject: seriesSlug });
  }

  async unexpect(seriesSlug: string, displayName: string): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const removed = await transaction
        .deleteFrom('series_expected_participant')
        .where('series_id', '=', await seriesId(transaction, seriesSlug))
        .where('normalized_name', '=', normalizeDisplayName(displayName))
        .executeTakeFirst();
      if (removed.numDeletedRows === 0n) throw new OperatorError(`"${displayName}" was not on the list for ${seriesSlug}`);
      await raiseAccessVersion(transaction);
      await this.audit.record({ actor: this.actor, action: 'series.participant_removed', subject: seriesSlug }, transaction);
    });
  }

  private recordAccess(connection: Queryable, action: string, subject: string, value: string): Promise<void> {
    return this.audit.record({ actor: this.actor, action, subject, detail: { value } }, connection);
  }

  private async unique(what: string, insert: () => Promise<unknown>): Promise<void> {
    try {
      await insert();
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      if (code === '23505') throw new OperatorError(`${what} already exists`);
      if (code === '23514') throw new OperatorError('Use lower-case letters, digits and hyphens for identifiers');
      throw error;
    }
  }
}

export async function seriesId(connection: Queryable, slug: string): Promise<string> {
  const series = await connection.selectFrom('meeting_series').select('id').where('slug', '=', slug).executeTakeFirst();
  if (series === undefined) throw new OperatorError(`No meeting series named "${slug}"`);
  return series.id;
}

export async function scopeId(connection: Queryable, slug: string): Promise<string> {
  const scope = await connection.selectFrom('scope').select('id').where('slug', '=', slug).executeTakeFirst();
  if (scope === undefined) throw new OperatorError(`No scope named "${slug}"`);
  return scope.id;
}
