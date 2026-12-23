import type { Database, Queryable } from '../database/database.js';
import type { ReviewState } from '../database/schema.js';
import { raiseAccessVersion } from '../authorization/access-version.js';
import { AuditTrail } from '../observability/audit-trail.js';
import { OperatorError } from './organization.js';

export interface CommitmentEdit {
  description?: string;
  owner?: string | null;
  dueOn?: string | null;
}

/** A person's judgement on what the model proposed. */
export class RecordReview {
  private readonly audit: AuditTrail;

  constructor(
    private readonly database: Database,
    private readonly actor: string,
  ) {
    this.audit = new AuditTrail(database);
  }

  commitments(state?: ReviewState) {
    return this.database
      .selectFrom('commitment')
      .innerJoin('source', 'source.id', 'commitment.source_id')
      .select(['commitment.id', 'description', 'owner_name', 'due_on', 'review_state', 'source.title', 'source.occurred_at'])
      .$if(state !== undefined, (query) => query.where('review_state', '=', state as ReviewState))
      .orderBy('source.occurred_at', 'desc')
      .execute();
  }

  async commitment(id: string) {
    const commitment = await this.requireCommitment(this.database, id);
    const [evidence, changes] = await Promise.all([
      this.database
        .selectFrom('commitment_evidence')
        .innerJoin('passage', 'passage.id', 'commitment_evidence.passage_id')
        .innerJoin('source', 'source.id', 'passage.source_id')
        .select(['quote', 'speaker', 'title', 'occurred_at', 'passage_id'])
        .where('commitment_id', '=', id)
        .orderBy('occurred_at')
        .execute(),
      this.database.selectFrom('commitment_change').selectAll().where('commitment_id', '=', id).orderBy('id').execute(),
    ]);
    return { commitment, evidence, changes };
  }

  decisions(state?: ReviewState) {
    return this.database
      .selectFrom('decision')
      .innerJoin('source', 'source.id', 'decision.source_id')
      .select(['decision.id', 'statement', 'review_state', 'source.title', 'source.occurred_at'])
      .$if(state !== undefined, (query) => query.where('review_state', '=', state as ReviewState))
      .orderBy('source.occurred_at', 'desc')
      .execute();
  }

  reviewCommitment(id: string, state: 'confirmed' | 'rejected'): Promise<void> {
    return this.changeCommitment(id, { review_state: state }, `commitment.${state}`);
  }

  editCommitment(id: string, edit: CommitmentEdit): Promise<void> {
    return this.changeCommitment(
      id,
      {
        ...(edit.description === undefined ? {} : { description: edit.description }),
        ...(edit.owner === undefined ? {} : { owner_name: edit.owner }),
        ...(edit.dueOn === undefined ? {} : { due_on: edit.dueOn }),
      },
      'commitment.edited',
    );
  }

  async reviewDecision(id: string, state: 'confirmed' | 'rejected'): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const updated = await transaction
        .updateTable('decision')
        .set({ review_state: state })
        .where('id', '=', requireId(id))
        .executeTakeFirst();
      if (updated.numUpdatedRows === 0n) throw new OperatorError('No decision with that ID');
      if (state === 'rejected') await raiseAccessVersion(transaction);
      await this.audit.record({ actor: this.actor, action: `decision.${state}`, subject: id }, transaction);
    });
  }

  private async changeCommitment(
    id: string,
    values: { review_state?: ReviewState; description?: string; owner_name?: string | null; due_on?: string | null },
    action: string,
  ): Promise<void> {
    await this.database.transaction().execute(async (transaction) => {
      const current = await this.requireCommitment(transaction, id, true);
      const changed = Object.entries(values).filter(([field, value]) => current[field as keyof typeof values] !== value);
      if (changed.length === 0) return;
      await transaction.updateTable('commitment').set(values).where('id', '=', id).execute();
      await transaction
        .insertInto('commitment_change')
        .values(
          changed.map(([field, value]) => ({
            commitment_id: id,
            changed_by: this.actor,
            field,
            previous_value: current[field as keyof typeof values],
            new_value: value,
          })),
        )
        .execute();
      if (values.review_state !== 'confirmed') await raiseAccessVersion(transaction);
      await this.audit.record(
        { actor: this.actor, action, subject: id, detail: { fields: changed.map(([field]) => field) } },
        transaction,
      );
    });
  }

  private async requireCommitment(connection: Queryable, id: string, lock = false) {
    const commitment = await connection
      .selectFrom('commitment')
      .selectAll()
      .where('id', '=', requireId(id))
      .$if(lock, (query) => query.forUpdate())
      .executeTakeFirst();
    if (commitment === undefined) throw new OperatorError('No commitment with that ID');
    return commitment;
  }
}

export function requireId(id: string): string {
  if (!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new OperatorError(`"${id}" is not an ID`);
  return id;
}
