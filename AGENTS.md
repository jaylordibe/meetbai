# Working in this repository

Commands: `npm run check` runs everything. Separately: `npm run typecheck`, `npm run lint`,
`npm run boundaries`, `npm run test:unit`, `npm run test:integration` (needs Docker), `npm run build`.

- [docs/architecture.md](docs/architecture.md) states which module owns what. `npm run boundaries` enforces it.
- Provider payloads, errors and SDK types stay inside `src/*/recall`, `src/*/openai`.
- Retrieval authorization lives in the query (`src/authorization/source-access.ts`), never in a prompt.
- Anything that narrows access or removes evidence calls `raiseAccessVersion` in the same transaction.
- Tests never contact a provider. Live checks follow [docs/live-test.md](docs/live-test.md) and need a person's explicit go-ahead.
- Never put evidence text in logs or `audit_event`.
- Schema changes are a new file in `migrations/`. Applied files are never edited.
- Comments explain why. No history, no TODOs.
