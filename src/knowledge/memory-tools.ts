import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import type { Logger } from 'pino';
import { z } from 'zod';
import { AccountabilityRecords, anyWord } from '../accountability/records.js';
import { AudiencePolicy } from '../authorization/audience.js';
import { visibleToSeries } from '../authorization/source-access.js';
import type { ToolOutcome, ToolSet } from '../conversation/tool-set.js';
import { Database } from '../database/database.js';
import type { SourceKind } from '../database/schema.js';
import { LOGGER } from '../observability/logger.js';

const MAX_PASSAGES = 8;
const MAX_RECORDS = 15;
const LONGEST_EXCERPT = 600;
const TIMEOUT_MILLISECONDS = 5_000;

const day = z.iso.date();
const searchArguments = z.strictObject({
  query: z.string().trim().min(1).max(300),
  from: day.nullish(),
  to: day.nullish(),
});
const commitmentArguments = z.strictObject({
  owner: z.string().trim().min(1).max(100).nullish(),
  topic: z.string().trim().min(1).max(300).nullish(),
});
const decisionArguments = z.strictObject({ topic: z.string().trim().min(1).max(300).nullish() });

const BASIS: Record<SourceKind, string> = {
  meeting_transcript: 'said in a meeting',
  meeting_notes: 'written in meeting notes',
  document: 'written in a document',
};

function parametersOf(schema: z.ZodType): Record<string, unknown> {
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(schema);
  return parameters;
}

const DEFINITIONS = [
  {
    name: 'search_history',
    description:
      'Search what was said in earlier meetings and written in shared documents. Use the subject as the query. ' +
      'Results are what someone said or wrote at that time, not proof that it is still true.',
    parameters: parametersOf(searchArguments),
  },
  {
    name: 'list_commitments',
    description:
      'List commitments people made. status "proposed" means nobody has confirmed it was one. ' +
      'Whether a commitment was completed is not recorded, so say it is unknown.',
    parameters: parametersOf(commitmentArguments),
  },
  {
    name: 'list_decisions',
    description: 'List decisions made in earlier meetings. status "proposed" means nobody has confirmed it was one.',
    parameters: parametersOf(decisionArguments),
  },
];

/** The read-only lookups a meeting may make. The meeting is fixed here, never chosen by the model. */
@Injectable()
export class MemoryTools {
  constructor(
    @Inject(LOGGER) private readonly logger: Logger,
    private readonly database: Database,
    private readonly records: AccountabilityRecords,
    private readonly audience: AudiencePolicy,
  ) {}

  forMeeting(occurrenceId: string, seriesId: string): ToolSet {
    return {
      definitions: DEFINITIONS,
      run: async (name, argumentsJson) => {
        let timer: NodeJS.Timeout | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('lookup_timeout')), TIMEOUT_MILLISECONDS);
        });
        try {
          return await Promise.race([this.run(occurrenceId, seriesId, name, argumentsJson), timeout]);
        } catch (error) {
          if (error instanceof z.ZodError || error instanceof SyntaxError) return failure('invalid_arguments');
          this.logger.error({ error, occurrenceId, tool: name }, 'A lookup failed');
          return failure('lookup_failed');
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  private async run(occurrenceId: string, seriesId: string, name: string, argumentsJson: string): Promise<ToolOutcome> {
    const audience = await this.audience.evaluate(occurrenceId);
    if (!audience.cleared) return failure('audience_not_authorized');
    const input: unknown = JSON.parse(argumentsJson);
    switch (name) {
      case 'search_history':
        return this.search(occurrenceId, seriesId, searchArguments.parse(input));
      case 'list_commitments': {
        const { owner, topic } = commitmentArguments.parse(input);
        const found = await this.records.commitmentsFor(seriesId, { owner: owner ?? undefined, words: topic ?? undefined }, MAX_RECORDS);
        return success(
          found.map((commitment) => ({
            ...sourceOf(commitment),
            description: commitment.description,
            owner: commitment.owner_name,
            due: commitment.due_on,
            status: commitment.review_state,
          })),
        );
      }
      case 'list_decisions': {
        const { topic } = decisionArguments.parse(input);
        const found = await this.records.decisionsFor(seriesId, { words: topic ?? undefined }, MAX_RECORDS);
        return success(
          found.map((decision) => ({ ...sourceOf(decision), statement: decision.statement, status: decision.review_state })),
        );
      }
      default:
        return failure('unknown_tool');
    }
  }

  private async search(occurrenceId: string, seriesId: string, input: z.infer<typeof searchArguments>): Promise<ToolOutcome> {
    const query = anyWord(input.query);
    const neighbour = (offset: number) =>
      sql<string | null>`(
        select left(coalesce(near.speaker || ': ', '') || near.body, 200) from passage near
        where near.source_id = passage.source_id and near.position = passage.position + ${offset}
      )`;
    const found = await this.database
      .selectFrom('passage')
      .innerJoin('source', 'source.id', 'passage.source_id')
      .select([
        'passage.speaker',
        'passage.body',
        'source.title',
        'source.kind',
        'source.occurred_at',
        neighbour(-1).as('before'),
        neighbour(1).as('after'),
      ])
      .where((expression) => visibleToSeries(expression.ref('source.id'), seriesId))
      .where(sql<boolean>`passage.search @@ ${query}`)
      // This meeting's own words are already in the conversation, and the question would match itself.
      .where((expression) =>
        expression.or([expression('source.occurrence_id', 'is', null), expression('source.occurrence_id', '!=', occurrenceId)]),
      )
      .$if(input.from != null, (builder) => builder.where('source.occurred_at', '>=', new Date(`${input.from}T00:00:00Z`)))
      .$if(input.to != null, (builder) => builder.where('source.occurred_at', '<', new Date(Date.parse(`${input.to}T00:00:00Z`) + 86_400_000)))
      .orderBy(sql`ts_rank_cd(passage.search, ${query}, 1)`, 'desc')
      .orderBy('source.occurred_at', 'desc')
      .limit(MAX_PASSAGES)
      .execute();
    return success(
      found.map((passage) => ({
        ...sourceOf(passage),
        basis: BASIS[passage.kind],
        speaker: passage.speaker,
        text: passage.body.slice(0, LONGEST_EXCERPT),
        before: passage.before,
        after: passage.after,
      })),
    );
  }
}

const sourceOf = (record: { title: string; occurred_at: Date }) => ({
  source: record.title,
  date: record.occurred_at.toISOString().slice(0, 10),
});

function success(results: { source: string; date: string }[]): ToolOutcome {
  return {
    output: JSON.stringify({ results }),
    references: [...new Set(results.map((result) => `${result.source}, ${result.date}`))],
  };
}

const failure = (error: string): ToolOutcome => ({ output: JSON.stringify({ error }), references: [] });
