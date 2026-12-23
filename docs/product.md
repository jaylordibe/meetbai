# Product

## Problem

Teams make commitments in meetings and lose them between meetings. Notes exist, but nobody opens
them during the conversation where they matter.

## What Meetbai is

A visible participant that a team can ask, out loud, "what did we commit to last week?" and hear an
answer everyone can check. The organization hosts it and owns its memory.

## People

| Person | Needs |
|---|---|
| Team member | asks naturally, gets a short answer with its source, is never talked over |
| Anyone in the room | knows an AI is present, who processes their speech, and how to refuse |
| Host | can remove it at any moment, by voice, chat or the meeting's own controls |
| Operator | decides which meeting may use which knowledge, and can correct or delete it |

## Requirements

1. It is identified as an AI and discloses its processing before it processes any speech.
2. It speaks only when addressed. Application code enforces this, not a prompt.
3. It stops when someone talks over it, and forgets the part nobody heard.
4. It answers questions about the past only from evidence this meeting may use, and names the source.
5. It says so when evidence is missing. It never supplies an owner, a date or a completion.
6. Extracted commitments and decisions are proposals until a person confirms them.
7. It leaves, or becomes visibly degraded, when it cannot work. It never sits silently connected.
8. Runtime, answers, joins and concurrency are capped.

## Not in scope

Taking actions in other systems, automatic joining, a web dashboard, speaker identification by voice,
several organizations in one installation, and meeting platforms other than Google Meet.
