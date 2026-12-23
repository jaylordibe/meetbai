import { type Expression, type SqlBool, sql } from 'kysely';

/**
 * The one rule for what a meeting may retrieve. A source is visible to a series only when the
 * series holds EVERY scope attached to it: a transcript of a meeting that covered two teams
 * contains both teams' information. A source with no scope is visible to nobody.
 *
 * Used inside the query itself, so a row the meeting may not see is never loaded.
 */
export function visibleToSeries(sourceId: Expression<string>, seriesId: string): Expression<SqlBool> {
  return sql<SqlBool>`(
    exists (select 1 from source_scope where source_scope.source_id = ${sourceId})
    and not exists (
      select 1 from source_scope
      where source_scope.source_id = ${sourceId}
        and not exists (
          select 1 from series_scope
          where series_scope.series_id = ${seriesId} and series_scope.scope_id = source_scope.scope_id
        )
    )
  )`;
}
