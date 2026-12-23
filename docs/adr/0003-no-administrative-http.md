# 3. No administrative network interface

Operators use a CLI that writes to PostgreSQL. The server polls once a second for work. Whoever can reach
the database is an operator.

**Consequences.** No operator login to build, attack or misconfigure. Actions take up to a second. Live
conversations are in memory, so an advisory lock allows one server per database.
