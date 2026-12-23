# Providers

Checked against official documentation on 2026-12-23. Confirm against your own agreements.

## Recall.ai

Receives the meeting's audio, video, participant names and chat from the moment the agent is admitted, before the
introduction has been heard, plus our page address. That is how it takes part in a meeting at all, and why the
introduction names it.

- Every bot is created with `recording_config.retention: null`, its documented zero-retention setting.
  It covers media and participant events. It does not cover the meeting link and our two random identifiers, which
  Recall.ai keeps with the bot.
- Status is asked for every minute as well, because a webhook can be lost.
- Webhooks are verified by signature and rejected when older than five minutes.
- Participants' email addresses are not available for bots started from a link. Only display names are.
- A bot without a Google account can be refused by meetings that require sign-in.

## OpenAI

Receives the room's audio after the introduction, the instructions, recent transcript lines with speaker names, the
results of lookups, and a chat message when it may be an objection. That last one can come before the introduction ends.

- API data is kept up to 30 days for abuse monitoring unless your organization has approved zero data retention.
- A Realtime session ends after 60 minutes. Meetbai replaces it earlier (`VOICE_SESSION_MINUTES`).
- Models and voice come from configuration. The Realtime model must support the voice you choose, and the
  transcription model must support turn detection and keywords. The agent's name is sent as a keyword.
- Announced shutdowns: `gpt-realtime` and `gpt-realtime-mini` on 2027-01-20; `whisper-1` and `gpt-4o-*transcribe` on
  2027-02-26. Choose newer ones.

After a meeting, or an import of kind `meeting_transcript` or `meeting_notes`, the text is sent to
`OPENAI_EXTRACTION_MODEL` with `store: false`. Text of kind `document` is sent only in the passages a question finds.

### Checked against the real service

On 2026-12-23, with `gpt-realtime-2.1`, `gpt-transcribe` and `gpt-6-luna`, computer-generated voices and invented text.
A small sample, without a meeting:

- `gpt-transcribe` works together with turn detection.
- The introduction was spoken word for word; talk not meant for the agent got no answer; talking over it silenced it.
- Answers stayed with the evidence, and it said so when there was none. Three extractions of one short transcript were
  correct.
- The first sound came 1.9 to 3.4 seconds after a question. With a lookup that is a short "let me check"; the answer
  follows a few seconds later.
- Even with the keyword, "Aria" was sometimes written "Arya". Add spellings you see with `setup --alias`.

## Assumptions only a live meeting can settle

- Whether Recall.ai reports the agent itself as a participant. A participant with exactly the agent's display name is
  taken for the agent, so a person using that name is not checked against the audience. Without a report, `name_list`
  works as well.
- Whether a repeated webhook delivery carries its original timestamp. If so, one repeated after five minutes is refused
  and the minute-by-minute status check has to make up for it.
- Which error Recall.ai returns when a finished bot is told to leave.
- Whether truncating an answer to 0 ms is accepted.
- Timing between speaking events and transcripts, which decides how often a speaker is named.
- End-to-end delay in a meeting, and how reliably the chosen agent name is transcribed from real voices.
