# Operations

`meetbai` below means `docker compose run --rm meetbai`. Every command explains itself with `--help`.

## Configure

Copy `.env.example` to `.env`; it documents every setting. Change `POSTGRES_PASSWORD` before the first start, because
PostgreSQL only reads it then. Use letters and digits: it becomes part of the database address.

`meetbai doctor` checks the configuration. `doctor --online` also sends read-only requests to the providers.

One server runs per database. A second one refuses to start.

## Expose it to the internet

Only live mode needs this: Recall.ai opens the agent's page and sends events to a public HTTPS address.

### Cloudflare Tunnel (default)

Works from a laptop or a server, without opening a port. It is free and needs a domain on Cloudflare.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), open **Networking → Tunnels**, choose **Create a tunnel**
   and name it `meetbai`.
2. It shows an install command. Do not run it. Copy only the long token at its end into `.env` as `TUNNEL_TOKEN`.
3. In the tunnel's **Routes** tab, choose **Add route → Published application**. Pick a hostname such as
   `meetbai.example.com` and enter the service URL `http://server:3000`.
4. Set `PUBLIC_BASE_URL=https://meetbai.example.com` in `.env`. It must be a hostname of its own, without a path.
5. If the domain uses **Bot Fight Mode**, turn it off. It can block Recall.ai, and Cloudflare offers no exception for
   one hostname. This affects the whole domain, so use another domain if you rely on it.
6. Start everything:

```sh
docker compose --profile tunnel up -d --build
```

Open `https://meetbai.example.com/agent`. You should see the agent's tile, not a login page or an error. A laptop has to
stay awake while the agent is in a meeting. `docker compose --profile tunnel down` takes the address offline again and
keeps your data.

Avoid the temporary `trycloudflare.com` addresses: they change on every start and are not dependable. The free plan of
ngrok shows browsers a warning page first, which would likely stop Recall.ai's browser.

### Your own reverse proxy

Put it in front of `127.0.0.1:3000`, start with `docker compose up -d --build server`, and forward only:

| Path | Used by |
|---|---|
| `/agent`, `/agent/*` | the agent's page and its audio; needs WebSocket support |
| `/webhooks/recall` | Recall.ai events |

- Do not log query strings on `/agent`; they carry the meeting's access token.
- There is no administrative endpoint. Whoever can reach the database, or run these commands, is an operator.

`/health/live` and `/health/ready` are for your monitoring and need not be public.

## Run meetings

```sh
meetbai meeting start weekly     # joins now
meetbai meeting list
meetbai meeting show <id>        # who is there, and the transcript so far
meetbai meeting stop <id>
```

Under `--audience name_list`, memory pauses while someone unlisted is present. `meeting admit <id> <name>` lets one
person hear it in that meeting; `series expect` adds them for good. After a meeting, review what was found with
`commitment list` and `decision list`.

## Correct and delete

| To | Use | Effect |
|---|---|---|
| fix a wrong transcription | `source correct <passage-id> <text>` | records that relied on the old words are withdrawn |
| remove a source | `source delete <id>` | and everything derived only from it |
| stop a meeting using knowledge | `series revoke <series> <scope>` | also in a running meeting |
| change how long text is kept | `setup --retention-days <days>` | shorter applies to earlier text as well; longer never extends what people were told |
| see who did what | `audit` | identifiers and counts, never content |

Expired text is removed every hour. `meetbai retention` does it now. There is no export command yet; use a backup.

## Back up and restore

```sh
docker compose exec -T database pg_dump -U meetbai -Fc meetbai > meetbai.dump
```

The file holds everything the agent knows. Encrypt it, and **delete backups after your retention period**: a backup
still contains text that was since deleted, expired, or objected to.

Restoring replaces the current data:

```sh
docker compose stop server
docker compose exec -T database pg_restore -U meetbai -d meetbai --clean --if-exists --single-transaction < meetbai.dump
docker compose up -d server
```

Text past its period is removed within the hour. Text deleted on purpose after the backup was made **comes back**, so
delete it again: compare with `audit` from before the restore, and save that output first.

## Upgrade

Back up, then:

```sh
git pull
docker compose up -d --build server    # with the tunnel: docker compose --profile tunnel up -d --build
```

This leaves running meetings and applies new migrations. Migrations only go forward; going back means restoring the
backup with the earlier version.

## When something is wrong

| Sign | Look at |
|---|---|
| it never joins | `meeting list` shows the reason; then `doctor --online` |
| it joins but does not speak | the server log; `PUBLIC_BASE_URL` must reach `/agent` from the internet, with WebSockets. With the tunnel: `docker compose logs tunnel` |
| it does not react to its name | speech recognition may spell it differently: `setup --alias <spelling>` |
| it says it found nothing | `source list`: the series needs **every** scope of a source |
| memory is paused | `meeting show`: someone present is not on the name list |
| a source is `failed` | `source retry <id>` |

`docker compose logs server` never contains meeting text or keys.
