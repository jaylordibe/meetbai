import type { ColumnType, Generated } from 'kysely';

type Timestamp = ColumnType<Date, Date | string, Date | string>;
type DefaultedTimestamp = ColumnType<Date, Date | string | undefined, Date | string>;

export const OCCURRENCE_STATES = [
  'requested',
  'joining',
  'awaiting_admission',
  'active',
  'degraded',
  'leaving',
  'ended',
  'failed',
] as const;
export type OccurrenceState = (typeof OCCURRENCE_STATES)[number];
export type AudienceRule = 'host_admitted' | 'name_list';
export type SourceKind = 'meeting_transcript' | 'meeting_notes' | 'document';
export type ReviewState = 'proposed' | 'confirmed' | 'rejected';
/** `waiting`: the meeting is still running, so its transcript is incomplete. */
export type ExtractionState = 'waiting' | 'pending' | 'done' | 'failed' | 'not_applicable';

export interface Schema {
  organization: {
    id: Generated<number>;
    installation_id: Generated<string>;
    name: string;
    agent_name: string;
    agent_aliases: Generated<string[]>;
    search_language: Generated<string>;
    retention_days: number;
    access_version: Generated<string>;
  };
  scope: { id: Generated<string>; slug: string; name: string };
  meeting_series: {
    id: Generated<string>;
    slug: string;
    name: string;
    conference_url: string;
    audience_rule: AudienceRule;
  };
  series_scope: { series_id: string; scope_id: string };
  series_expected_participant: { series_id: string; normalized_name: string };
  meeting_occurrence: {
    id: Generated<string>;
    series_id: string;
    transport: string;
    conference_url: string;
    state: OccurrenceState;
    state_reason: string | null;
    state_changed_at: DefaultedTimestamp;
    requested_at: DefaultedTimestamp;
    active_at: Timestamp | null;
    ended_at: Timestamp | null;
    stop_requested_at: Timestamp | null;
    transport_meeting_id: string | null;
    join_key: Generated<string>;
    join_attempts: Generated<number>;
    media_token_hash: Buffer | null;
    introduced_at: Timestamp | null;
    announced_retention_days: number | null;
    objected_at: Timestamp | null;
    response_count: Generated<number>;
  };
  occurrence_participant: {
    occurrence_id: string;
    transport_participant_id: string;
    display_name: string;
    present: boolean;
    last_event_at: Timestamp;
  };
  occurrence_admitted_name: { occurrence_id: string; normalized_name: string };
  received_message: { message_id: string; received_at: DefaultedTimestamp };
  source: {
    id: Generated<string>;
    kind: SourceKind;
    title: string;
    origin: string;
    occurred_at: Timestamp;
    ingested_at: DefaultedTimestamp;
    content_hash: Buffer | null;
    occurrence_id: string | null;
    expired_at: Timestamp | null;
    extraction_state: ExtractionState;
    extraction_attempts: Generated<number>;
  };
  source_scope: { source_id: string; scope_id: string };
  passage: {
    id: Generated<string>;
    source_id: string;
    position: number;
    speaker: string | null;
    spoken_at: Timestamp | null;
    body: string;
    corrected_at: Timestamp | null;
    search: string;
  };
  commitment: {
    id: Generated<string>;
    source_id: string;
    description: string;
    owner_name: string | null;
    due_on: string | null;
    review_state: Generated<ReviewState>;
    created_at: DefaultedTimestamp;
  };
  commitment_evidence: {
    commitment_id: string;
    passage_id: string;
    quote: string;
    due_on: string | null;
    due_words: string | null;
  };
  commitment_change: {
    id: Generated<string>;
    commitment_id: string;
    changed_at: DefaultedTimestamp;
    changed_by: string;
    field: string;
    previous_value: string | null;
    new_value: string | null;
  };
  decision: {
    id: Generated<string>;
    source_id: string;
    statement: string;
    review_state: Generated<ReviewState>;
    created_at: DefaultedTimestamp;
  };
  decision_evidence: { decision_id: string; passage_id: string; quote: string };
  audit_event: {
    id: Generated<string>;
    occurred_at: DefaultedTimestamp;
    actor: string;
    action: string;
    subject: string;
    detail: ColumnType<Record<string, unknown>, string | undefined, string>;
  };
}
