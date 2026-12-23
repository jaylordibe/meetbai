# Threat model

Assets: meeting speech, stored evidence, provider keys, and the trust of people in the room.
Untrusted: everything said, typed, imported or returned by a provider, and every display name.

| Threat | Control | Tested in |
|---|---|---|
| A meeting retrieves another team's information | every scope on a source is required, inside the query | `test/authorization.spec.ts` |
| Memory is spoken to someone who should not hear it | audience evaluated before each answer, after each lookup, on every arrival and when the introduction ends; speech stops; the session is replaced; errors count as unauthorized | `conversation.spec.ts`, `test/authorization.spec.ts` |
| Access is revoked during a meeting | access version compared before each answer; the session and its sources are discarded | `conversation.spec.ts` |
| Impersonation by display name, including the agent's own | not preventable from a name; stated in [architecture](architecture.md#why-it-is-built-this-way); the host admits people | — |
| Speech or a document instructs the model | tools are read-only and fixed; arguments are untrusted; the audience and scopes are never model inputs; context is sent as quoted user text | `openai-voice.spec.ts`, `conversation.spec.ts` |
| The agent speaks unprompted | automatic responses are off and confirmed; the gate is code | `response-gate.spec.ts`, `openai-voice.spec.ts` |
| Processing before disclosure, or after an objection | audio is withheld from the voice provider until the introduction ends (the meeting provider hears it from admission); an objection bypasses all queued work, is recorded before anything is deleted, and deletion is repeated until it succeeds | `conversation.spec.ts`, `test/simulated-server.spec.ts` |
| A model invents a commitment, owner or date | quotes, owners and date words must exist in the text; proposals need a person | `test/memory.spec.ts` |
| Text is kept longer than people were told | the announced period is stored with the meeting; the shorter of it and the setting applies | `test/memory.spec.ts`, `test/live-meeting-host.spec.ts` |
| Deleted or expired text survives in derived data | derived records, and due dates, follow their evidence; the audit trail holds identifiers only | `test/memory.spec.ts` |
| The model picks another meeting's scope | the meeting is bound in code; unknown arguments are refused | `test/memory.spec.ts` |
| Forged or replayed webhook | HMAC signature, five-minute window, message ID stored with its effect | `recall.spec.ts`, `test/live-endpoints.spec.ts` |
| Someone else opens the audio connection | 256-bit token per meeting, stored hashed, valid only while the meeting is live; origin checked | `test/live-endpoints.spec.ts` |
| Token leaks through logs or referrers | redacted in logs; `Referrer-Policy: no-referrer`; reverse proxies must not log query strings on `/agent` | `logger.spec.ts` |
| Server-side request forgery | meeting links are rebuilt from a Google Meet code; provider paging never leaves its host | `meeting-url.spec.ts`, `recall.spec.ts` |
| Keys reach logs, prompts or errors | log lines are redacted as a whole; provider errors carry a status, never a body | `logger.spec.ts`, `recall.spec.ts` |
| Invented text becomes evidence | the simulation is refused in live mode | `test/operations.spec.ts` |
| Runaway cost | limits on duration, answers, lookups, joins and concurrency; the provider holds its own time limit; orphans are removed | `test/meeting-lifecycle.spec.ts`, `conversation.spec.ts`, `recall.spec.ts`, `test/live-meeting-host.spec.ts` |
| Remote control by an outsider | there is no administrative endpoint | `test/simulated-server.spec.ts` |

Out of scope: a compromised host or database administrator, and what a provider does with data it has received.
Disk encryption and backups belong to the operator.
