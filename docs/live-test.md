# First live test

A controlled meeting that uses no real company information. It bills both provider accounts and sends the
audio of everyone present to them. Nothing in the test suite does this; a person decides to run it.

## Prepare

1. A Recall.ai account: API key, its region, and the workspace verification secret (`whsec_…`).
2. An OpenAI API key with access to a Realtime model, a transcription model, and a text model.
3. A public HTTPS address: set up the [Cloudflare Tunnel](operations.md#cloudflare-tunnel-default).
4. In the Recall.ai dashboard, a webhook to `https://<address>/webhooks/recall` with all `bot.*` status events. If it has its own
   secret, add it to `RECALL_WEBHOOK_SECRETS`, separated by a comma.
5. A new Google Meet with only people who have agreed.
6. A new, empty database. Never one used for simulated meetings, whose invented text would become evidence.
7. `.env` from `.env.example` with `MODE=live` and tight limits:

```
MAX_MEETING_MINUTES=15
MAX_RESPONSES_PER_MEETING=20
MAX_CONCURRENT_MEETINGS=1
```

## Run

```sh
docker compose --profile tunnel up -d --build
meetbai doctor --online     # read-only requests; creates nothing
meetbai setup --organization "Test" --agent-name <name> --retention-days 1
meetbai scope add live-test "Live test"
meetbai series add live-test "Live test" --url <meet link> --audience host_admitted --scope live-test
meetbai meeting start live-test
```

`meetbai meeting stop <id>`, saying "<name>, leave", or removing the participant ends it.

## Record

| Check | Expected |
|---|---|
| Join | admitted once; one participant; introduction heard and posted |
| Silence | five minutes of ordinary talk, including talk *about* the agent: no speech |
| Answer | "<name>, …" answered aloud; delay from end of question to first sound |
| Follow-up | a second question without the name |
| Interruption | talking over it stops it; it does not later refer to what nobody heard |
| Late joiner | chat notice |
| Objection | in a second meeting: it leaves, and `meeting show` has no transcript |
| Restart | `docker compose restart server` leaves the meeting |
| Crash | `docker compose kill -s KILL server && docker compose up -d server`: it resumes, with no second participant |
| Memory | import an invented transcript first; ask about it, and about something it does not contain: a sourced answer, then an honest "I found nothing" |
| Participants | `meeting show`: whether the agent itself is listed, and under which name |
| Commitments | after the meeting, `commitment list` against what was really promised |
| Cost | from both providers' dashboards |

Afterwards confirm in the Recall.ai dashboard that no recording exists.
