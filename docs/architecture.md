# Architecture

One NestJS process and one PostgreSQL database per organization. The operator CLI writes intentions
to the database and the server acts on them, so there is no administrative network interface.

```
Google Meet ── Recall.ai browser ── agent page ══ audio WebSocket ══╗
                    │                                               ║
                    └── signed webhooks ──► transport ──► meetings  ║
                                                             │      ║
operator CLI ──► PostgreSQL ◄── knowledge ◄── conversation ◄─┴──────╝
                                                   │
                                                   └── voice ══ WebSocket ══ OpenAI Realtime
```

## Modules

| Module | Owns |
|---|---|
| `meetings` | occurrence states, joining, leaving, retries, reconciliation, provider event handling |
| `conversation` | when to speak, interruption, introduction, objections, voice session replacement |
| `transport` | the meeting provider contract; `recall`, `webpage` (the agent page and its audio), `simulated` |
| `voice` | the voice model contract; `openai`, `simulated` |
| `knowledge` | sources, passages, import, correction, deletion, retention, and the tools a meeting may call |
| `accountability` | finding commitments and decisions in transcripts, checking them against the text, reading them back; `openai`, `simulated` |
| `authorization` | which sources a series may use, and whether the people present may hear them |
| `operations` | what the CLI can do |
| `observability` | redacted logs, health, audit trail |
| `configuration`, `database` | validated settings; schema, migrations, single-server lock |

`npm run boundaries` fails when a provider SDK leaves its adapter, a domain module reaches an adapter
directly, or files form a cycle.

## Series and occurrences

A **series** is a recurring meeting: its link, the scopes it may use, and its audience rule. An
**occurrence** is one meeting. The link identifies a room, never an occurrence; a unique index allows
one unfinished occurrence per room.

```
requested → joining → awaiting_admission → active ⇄ degraded → leaving → ended
                                  (any unfinished state) → failed
```

Transitions that do not apply are ignored, which makes repeated and reordered provider events safe.

## The life of a question

1. The page streams the room's audio, which never contains the agent's own voice. Nothing is forwarded
   to the voice provider before the introduction has been heard.
2. OpenAI detects turns and transcribes them. Automatic responses are disabled, and a session that does
   not confirm this is refused.
3. `ResponseGate` classifies the text. Plainly addressed: answer. Ordinary talk: nothing. Ambiguous: the
   model is asked yes or no outside the conversation. When it cannot say whether the agent was addressed, that means
   no; when it cannot say whether someone objected, the chat explains which words to use.
4. The audience is evaluated and the access version compared. If either changed, the voice session is
   replaced so nothing retrieved earlier can be repeated.
5. The model may call read-only tools. Authorization is part of each query. The audience is checked again
   before the model sees a result.
6. Speech is played. Talking over it cancels generation, clears queued audio, and truncates the model's
   history to what was heard. Sources are posted in chat once the answer has been heard.

## Memory

**Evidence** is a source (a transcript, notes or a document) split into passages, with its date, origin and
scopes. Search is PostgreSQL full-text search. A live transcript takes the scopes its series held when it began.
The agent's own answers are never stored, so a model's statement cannot return as evidence.

**Derived records** are commitments and decisions. After a meeting ends, or notes are imported, a model suggests
them. Code then keeps a suggestion only when its quote is in the text, drops an owner who is neither the speaker
nor named, and drops a date whose words are absent. What remains is *proposed* until an operator confirms it.
An identical promise in a later meeting with the same scopes becomes further evidence. One with a different date
becomes a new proposal, so the earlier fact is not overwritten.

| Change | Effect on derived records |
|---|---|
| Passage corrected | records whose quote is gone lose that evidence: proposals disappear, confirmed ones return to proposed; a due date goes with its words; the source is read again |
| Source deleted | all of them go, except those another source also supports, which move to it; an unconfirmed due date only this source stated is dropped |
| Text expired | proposals go; confirmed ones stay with the source's title and date, without the quote, also when a later repeat is removed |
| Objection in the meeting | that transcript is deleted as above |

## Failure

| Failure | Behaviour |
|---|---|
| Join request times out | retried a bounded number of times, then failed and swept. The idempotency key stays the same, except after an internal error the provider would replay |
| Server crashes | the page reconnects by itself; the conversation is rebuilt from the stored transcript |
| Voice session lost or about to expire | replaced with bounded context; degraded after three failures, or three sessions that end within a minute |
| An answer makes no progress for 30 seconds | the room is told, and the session is replaced |
| Deleting after an objection fails | repeated until it succeeds; also on the next retention run |
| Room audio lost | degraded; the meeting is left after `DEGRADED_TIMEOUT_SECONDS` |
| Provider event lost | status is reconciled every minute |
| Database lost when someone objects | the agent leaves through the provider directly; deletion follows when the database returns, unless the server restarted in between |
| Agent without a meeting | found by installation ID and removed |
| Finding commitments fails | retried five times with growing delays, then marked failed; `source retry` starts again |
| Server stops | leaves its meetings first, including one it is still joining |
| Meeting requested but not started in `ADMISSION_TIMEOUT_SECONDS` | failed as `not_started_in_time` |

## Why it is built this way

- **Our own page in the meeting, not Recall.ai's managed OpenAI connection.** Controlling when that connection responds
  needs an OpenAI call ID that Recall.ai's API reference does not document how to get. With our page, the server holds the
  OpenAI connection: it decides when to speak, the key never leaves it, and the voice provider can be replaced alone. The
  cost is one more audio hop and a public HTTPS address.
- **Code decides when to respond, not a prompt.** "Stay silent unless addressed" fails unpredictably as an instruction.
  The cost: a name that is transcribed wrongly can lead to silence, so operators can add spellings.
- **No administrative network interface.** There is no operator login to build, attack or misconfigure. The cost: actions
  take up to a second, and one server runs per database.
- **A series needs every scope of a source.** A transcript from a joint meeting holds both teams' information, so one of
  the two scopes is not enough. A source without a scope is visible to nobody.
- **The audience rule is chosen per series.** Google Meet gives a display name, not an identity. `host_admitted` trusts
  whoever the host lets in. `name_list` pauses memory while someone unlisted is present or nobody can be seen; it catches
  mistakes and strangers, not someone who types a colleague's name. The host remains the real gate, so do not grant
  sensitive scopes to meetings with open links.
- **Retention has no default.** How long text may be kept depends on law, contracts and what people were told, so `setup`
  asks. `0` never stores live transcripts and refuses imports. A record a person confirmed is the organization's own
  statement, so it stays until its source is deleted.
