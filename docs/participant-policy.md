# Participant policy

What people in a meeting are told, what they agree to, and how they refuse. The operator is responsible for
having a lawful basis to process the meeting; this page describes what the software does.

| Moment | What happens |
|---|---|
| Before | The operator starts each meeting by hand. It joins as "<name> (AI)" and waits to be admitted. Admitting it is the host's authorization. |
| On entry | It says, and posts in chat, that it is an AI, for whom it works, who processes the speech, how long text is kept, and how to object. Until that has been heard, no audio is sent to the voice provider. If it cannot be delivered within a minute of its audio connecting, it leaves; if audio never connects, it leaves after about two and a half minutes. While it is still introducing itself it cannot hear an objection, so it asks people to type one or wait. The meeting provider receives audio from admission on; see [providers](providers.md). |
| Throughout | Its tile says it is an AI participant and how to object. |
| Someone joins during or after the introduction | A chat notice with the same facts, grouped when several join together. A notice that could not be posted is repeated a few times, then again at the next arrival. After a restart everyone is informed again. |
| Someone objects | "<name>, stop recording", spoken or typed, by anyone. Processing stops at once, this meeting's stored transcript is deleted, nothing more is stored, and it leaves. If deletion fails it says so, the failure is logged as critical, and it is repeated until it succeeds, also after a restart. A clear objection typed in chat while it is leaving still deletes the transcript, also when it arrives after the meeting has ended. If the meeting ends before an unclear objection was judged, it counts as one. |
| It is asked to leave | "<name>, leave". It leaves and keeps the transcript. |
| Someone unlisted is present | Under `name_list`, organizational memory pauses and the chat says why. |

Text is removed when the period announced in the meeting ends, or earlier if the setting was shortened since. Raising the
setting never extends what people were told. Commitments and decisions a person confirmed are kept
longer, without the quoted words.

Limits worth knowing:

- The chat notice depends on meeting chat. When chat is off, someone who joins late sees only the tile, and the
  failure is logged. The agent does not leave because of it.
- If the database is unreachable at the moment someone objects, the agent still stops and leaves at once, and deletes as
  soon as the database returns. If the server restarts before that, the objection is lost and an operator must delete the
  transcript. A restart of PostgreSQL itself also restarts the server.
- Joining the meeting is not consent. Tell people beforehand, for example in the invitation.
- An objection that never uses the agent's name must mention recording, listening, processing or consent to be noticed,
  and is then judged by the model, which can miss it. When the model cannot
  be reached, the chat says which words to use. The host can always remove the participant.
- Objecting deletes what Meetbai stored. It cannot recall what a provider already processed; see
  [providers](providers.md).
- Any person present can delete that one meeting's transcript. That is deliberate.
