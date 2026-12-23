# Milestones

*Tested* means automated, against local fakes and a real PostgreSQL. Fakes show what Meetbai sends and how it
reacts. They do not show that a provider behaves the same way.

| Milestone | Accepted when | State |
|---|---|---|
| **M0** Foundation | starts from a clean checkout without credentials; checks pass | tested; container start and stop checked by hand |
| **M1** Live conversation | in an authorized meeting it joins, answers when addressed, handles follow-ups, stays quiet otherwise, leaves | built and tested offline; agent page checked in Chrome with generated audio; voice [checked against OpenAI](providers.md#checked-against-the-real-service) without a meeting; **live meeting not yet run** |
| **M2** Persistent knowledge | answers from an earlier meeting after a full restart; refuses evidence outside its scopes | tested, including a full server restart between two meetings; how well a real model finds commitments, and whether it answers only from the evidence, was right in a small check but is **not yet measured** on real meetings |
| **M3** Integrations | compares a past commitment with its Jira issue, with evidence | not started |
| **M4** Accountability | in a second occurrence, reports commitments as complete, incomplete, conflicting or unknown | not started |
| **M5** Release | an independent team can install, operate and contribute | guides for operating, contributing and reporting vulnerabilities written; export, CI and a release not started |
