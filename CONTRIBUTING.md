# Contributing

Open an issue before a large change, so nobody builds something that does not fit. Small fixes can go straight to a
pull request. Contributions are licensed under [Apache 2.0](LICENSE).

## Set up

Needs Node.js 24 and Docker. No provider account is needed.

```sh
npm ci
npm run check
```

`check` runs types, lint, module boundaries and all tests. Integration tests start their own PostgreSQL in a container
and never use yours. To run the server outside Docker, copy `.env.example` to `.env`, point `DATABASE_URL` at an empty
database, then:

```sh
npm run build
node --env-file=.env dist/cli.js migrate
node --env-file=.env dist/main.js
```

## What a change needs

- **It fits the modules.** [Architecture](docs/architecture.md) says which module owns what; `npm run boundaries` checks it.
- **A test that fails without it.** For authorization, disclosure and objections, also test what must *not* happen.
- **No provider contact in tests.** Fakes show what Meetbai sends and how it reacts, never that a provider agrees. Say in
  the pull request what only a live meeting could show.
- **Schema changes as a new file** in `migrations/`, never an edit to an existing one.
- **Documents that still tell the truth.** A changed guarantee changes [participant policy](docs/participant-policy.md) or
  the [threat model](docs/threat-model.md) in the same pull request.

Use official, documented provider APIs, and link the page that a new assumption rests on. Never commit real meeting
text, names or keys; invent the data in fixtures.

[AGENTS.md](AGENTS.md) has the short version of the code rules, for people and coding agents alike.
