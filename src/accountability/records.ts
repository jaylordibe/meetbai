import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { visibleToSeries } from '../authorization/source-access.js';
import { Database } from '../database/database.js';
import type { ReviewState } from '../database/schema.js';

export interface RecordFilter {
  owner?: string | undefined;
  words?: string | undefined;
}

/** Reads commitments and decisions for a meeting. Rejected ones are never returned to it. */
@Injectable()
export class AccountabilityRecords {
  constructor(private readonly database: Database) {}

  commitmentsFor(seriesId: string, filter: RecordFilter, limit: number) {
    return this.database
      .selectFrom('commitment')
      .innerJoin('source', 'source.id', 'commitment.source_id')
      .select(['commitment.id', 'description', 'owner_name', 'due_on', 'review_state', 'source.title', 'source.occurred_at'])
      .where('review_state', '!=', 'rejected' satisfies ReviewState)
      .where((expression) => visibleToSeries(expression.ref('source.id'), seriesId))
      .$if(filter.owner !== undefined, (query) =>
        query.where(sql<boolean>`position(lower(${filter.owner ?? ''}) in lower(coalesce(owner_name, ''))) > 0`),
      )
      .$if(filter.words !== undefined, (query) => query.where(matchesWords(sql.ref('description'), filter.words ?? '')))
      .orderBy('source.occurred_at', 'desc')
      .orderBy('commitment.id')
      .limit(limit)
      .execute();
  }

  decisionsFor(seriesId: string, filter: RecordFilter, limit: number) {
    return this.database
      .selectFrom('decision')
      .innerJoin('source', 'source.id', 'decision.source_id')
      .select(['decision.id', 'statement', 'review_state', 'source.title', 'source.occurred_at'])
      .where('review_state', '!=', 'rejected' satisfies ReviewState)
      .where((expression) => visibleToSeries(expression.ref('source.id'), seriesId))
      .$if(filter.words !== undefined, (query) => query.where(matchesWords(sql.ref('statement'), filter.words ?? '')))
      .orderBy('source.occurred_at', 'desc')
      .orderBy('decision.id')
      .limit(limit)
      .execute();
  }
}

function matchesWords(column: ReturnType<typeof sql.ref>, words: string) {
  return sql<boolean>`to_tsvector((select search_language from organization), ${column}) @@ ${anyWord(words)}`;
}

/** Any word may match and ranking sorts the rest: people ask in sentences, not in keywords. */
export function anyWord(words: string) {
  return sql`replace(plainto_tsquery((select search_language from organization), ${words})::text, ' & ', ' | ')::tsquery`;
}
