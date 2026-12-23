import { Injectable } from '@nestjs/common';
import { Database, type Queryable } from '../database/database.js';

export interface AuditEntry {
  actor: string;
  action: string;
  subject: string;
  /** Identifiers and counts only; never evidence text, so deleting a source leaves no copy behind. */
  detail?: Record<string, string | number | boolean | string[]>;
}

@Injectable()
export class AuditTrail {
  constructor(private readonly database: Database) {}

  async record(entry: AuditEntry, connection: Queryable = this.database): Promise<void> {
    await connection
      .insertInto('audit_event')
      .values({ ...entry, detail: JSON.stringify(entry.detail ?? {}) })
      .execute();
  }

  recent(limit: number) {
    return this.database.selectFrom('audit_event').selectAll().orderBy('id', 'desc').limit(limit).execute();
  }
}
