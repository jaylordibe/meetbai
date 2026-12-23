-- One installation serves one organization, so this table holds exactly one row.
create table organization (
  id smallint primary key default 1 check (id = 1),
  installation_id uuid not null default gen_random_uuid(),
  name text not null,
  agent_name text not null,
  agent_aliases text[] not null default '{}',
  search_language regconfig not null default 'english',
  -- Chosen by the operator at setup; there is deliberately no default.
  -- Zero means live meetings are never transcribed to storage.
  retention_days integer not null check (retention_days between 0 and 3650),
  -- Raised whenever access is narrowed or evidence is removed. A live conversation compares it
  -- before answering and drops everything it had retrieved when it has changed.
  access_version bigint not null default 1
);

create table scope (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null
);

create table meeting_series (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique check (slug ~ '^[a-z0-9][a-z0-9-]*$'),
  name text not null,
  conference_url text not null,
  audience_rule text not null check (audience_rule in ('host_admitted', 'name_list'))
);

-- What may be spoken aloud in this series. No row means nothing may be.
create table series_scope (
  series_id uuid not null references meeting_series on delete cascade,
  scope_id uuid not null references scope on delete cascade,
  primary key (series_id, scope_id)
);

create table series_expected_participant (
  series_id uuid not null references meeting_series on delete cascade,
  normalized_name text not null,
  primary key (series_id, normalized_name)
);

create table meeting_occurrence (
  id uuid primary key default gen_random_uuid(),
  series_id uuid not null references meeting_series,
  transport text not null,
  conference_url text not null,
  state text not null check (state in
    ('requested', 'joining', 'awaiting_admission', 'active', 'degraded', 'leaving', 'ended', 'failed')),
  state_reason text,
  state_changed_at timestamptz not null default now(),
  requested_at timestamptz not null default now(),
  active_at timestamptz,
  ended_at timestamptz,
  stop_requested_at timestamptz,
  transport_meeting_id text unique,
  join_key uuid not null default gen_random_uuid(),
  join_attempts integer not null default 0,
  media_token_hash bytea unique,
  -- Meeting audio is not processed before this moment.
  introduced_at timestamptz,
  -- What the introduction promised. A later change of the setting never extends it.
  announced_retention_days integer,
  -- Someone objected to being recorded or processed. Nothing said here may be stored again.
  objected_at timestamptz,
  response_count integer not null default 0
);

-- A room holds at most one agent. The URL identifies the room, never the occurrence.
create unique index one_live_occurrence_per_room on meeting_occurrence (conference_url)
  where state not in ('ended', 'failed');
create index occurrence_by_series on meeting_occurrence (series_id, requested_at desc);

create table occurrence_participant (
  occurrence_id uuid not null references meeting_occurrence on delete cascade,
  transport_participant_id text not null,
  display_name text not null,
  present boolean not null,
  last_event_at timestamptz not null,
  primary key (occurrence_id, transport_participant_id)
);

create table occurrence_admitted_name (
  occurrence_id uuid not null references meeting_occurrence on delete cascade,
  normalized_name text not null,
  primary key (occurrence_id, normalized_name)
);

create table received_message (
  message_id text primary key,
  received_at timestamptz not null default now()
);

create table source (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('meeting_transcript', 'meeting_notes', 'document')),
  title text not null,
  origin text not null,
  occurred_at timestamptz not null,
  ingested_at timestamptz not null default now(),
  content_hash bytea,
  occurrence_id uuid unique references meeting_occurrence on delete set null,
  -- Set when retention removed the text. The row stays so confirmed records keep their provenance.
  expired_at timestamptz,
  extraction_state text not null check (extraction_state in ('waiting', 'pending', 'done', 'failed', 'not_applicable')),
  extraction_attempts integer not null default 0
);

-- The same text is imported once. Expired text may be imported again.
create unique index source_by_content on source (content_hash) where expired_at is null;

create table source_scope (
  source_id uuid not null references source on delete cascade,
  scope_id uuid not null references scope,
  primary key (source_id, scope_id)
);

create table passage (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references source on delete cascade,
  position integer not null,
  speaker text,
  spoken_at timestamptz,
  body text not null,
  corrected_at timestamptz,
  search tsvector not null,
  unique (source_id, position)
);
create index passage_search on passage using gin (search);

create table commitment (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references source on delete cascade,
  description text not null,
  owner_name text,
  due_on date,
  review_state text not null default 'proposed' check (review_state in ('proposed', 'confirmed', 'rejected')),
  created_at timestamptz not null default now()
);
create index commitment_by_source on commitment (source_id);

create table commitment_evidence (
  commitment_id uuid not null references commitment on delete cascade,
  passage_id uuid not null references passage on delete cascade,
  quote text not null,
  -- The due date this passage establishes, and the words that do. A date is dropped with its last evidence.
  due_on date,
  due_words text,
  primary key (commitment_id, passage_id)
);
create index commitment_evidence_by_passage on commitment_evidence (passage_id);

create table commitment_change (
  id bigint generated always as identity primary key,
  commitment_id uuid not null references commitment on delete cascade,
  changed_at timestamptz not null default now(),
  changed_by text not null,
  field text not null,
  previous_value text,
  new_value text
);
create index commitment_change_by_commitment on commitment_change (commitment_id, id);

create table decision (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references source on delete cascade,
  statement text not null,
  review_state text not null default 'proposed' check (review_state in ('proposed', 'confirmed', 'rejected')),
  created_at timestamptz not null default now()
);
create index decision_by_source on decision (source_id);

create table decision_evidence (
  decision_id uuid not null references decision on delete cascade,
  passage_id uuid not null references passage on delete cascade,
  quote text not null,
  primary key (decision_id, passage_id)
);
create index decision_evidence_by_passage on decision_evidence (passage_id);

-- Identifiers and counts only. Evidence text is never copied here, so deleting a source is complete.
create table audit_event (
  id bigint generated always as identity primary key,
  occurred_at timestamptz not null default now(),
  actor text not null,
  action text not null,
  subject text not null,
  detail jsonb not null default '{}'
);
