# Meetbai

**A self-hosted AI teammate for your meetings.** It joins as a visible participant, answers aloud when someone
addresses it, and remembers what your organization allows it to remember.

> *"Aria, what did we commit to last week?"*
> *"Dana promised the pricing draft by April 10. That is from the kickoff on April 1."*

- **Speaks only when addressed.** Application code decides that, not a prompt. Talk over it and it stops.
- **Answers from evidence.** For questions about the past it looks up stored sources and posts them in chat with the
  answer. The model is instructed to stay with what they say, and to say so when there is nothing; how well it does is
  one of the things a live test measures.
- **Keeps teams apart.** A meeting can only use knowledge it was explicitly given, enforced in the database query.
- **Honest with the room.** It says it is an AI, who processes the speech and how long text is kept. Anyone can say
  *"Aria, stop recording"*: it deletes that meeting's transcript and leaves.
- **Yours.** One server and one PostgreSQL database that you run.

It joins Google Meet through [Recall.ai](https://www.recall.ai) and speaks through the
[OpenAI Realtime API](https://developers.openai.com/api/docs/guides/realtime).

> [!WARNING]
> Early development. Everything runs and is tested against local fakes and a real PostgreSQL, but **no live meeting
> has been validated yet**. [Milestones](docs/milestones.md) says what is built and how each part was checked.

## Try it without any account

Needs Docker. Nothing leaves your machine.

```sh
docker compose up -d --build server
alias meetbai='docker compose run --rm meetbai'

meetbai setup --organization "Example Org" --agent-name Aria --retention-days 30
meetbai scope add product "Product team"
meetbai series add weekly "Weekly sync" --url https://meet.google.com/abc-defg-hij \
  --audience name_list --scope product --expect "Dana Reyes"
```

`--retention-days` has no default on purpose: decide how long meeting text is kept. `0` never stores live transcripts.

Give it something to remember, then ask about it in a simulated meeting in your terminal:

```sh
printf 'Dana Reyes: I will send the pricing draft by 2026-04-10.\n' | docker compose run --rm -T meetbai \
  source import - --kind meeting_transcript --title "Kickoff" --date 2026-04-01 --scope product

meetbai commitment list            # after a few seconds; proposed until a person confirms it
meetbai commitment confirm <id>
meetbai simulate weekly
```

Type `/join Dana Reyes`, then `Dana Reyes: Aria, what did we commit to?` The conversation engine is the real one; the
voice is scripted, so its answers show what was found rather than how a model would phrase it.

## Run it for real

Live mode bills your Recall.ai and OpenAI accounts and sends meeting audio to both. Read in this order:

1. [Participant policy](docs/participant-policy.md): what people in the room are told, and how they object
2. [Providers](docs/providers.md): what each provider receives and keeps
3. [Live test](docs/live-test.md): the first controlled meeting, step by step
4. [Operations](docs/operations.md): configuration, exposure to the internet, backups, upgrades, deleting data

## What it does not do

It takes no action in other systems, does not join on its own, does not recognize people by voice, and has no web
dashboard. Google Meet is the only platform. Connections to Google Drive, Jira and Slack are planned, not built.

## Documentation

| | |
|---|---|
| [Product](docs/product.md) | who it is for and what it promises them |
| [Architecture](docs/architecture.md) | modules, ownership and the life of a question |
| [Decisions](docs/adr) | why it is built this way |
| [Threat model](docs/threat-model.md) | what could go wrong, the control, and where it is tested |
| [Milestones](docs/milestones.md) | what is built, tested, and still unverified |

[Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) · Licensed under [Apache 2.0](LICENSE)
