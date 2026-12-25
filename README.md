# WBO

WBO is an online collaborative whiteboard that allows many users to draw simultaneously on a large virtual board.
Connected users see edits in real time; the server saves boards as SVG files.

Try [wbo.ophir.dev](https://wbo.ophir.dev). For contributors, see the short
[architecture guide](./ARCHITECTURE.md) and [engineering policies](./AGENTS.md).

## Screenshots

<table>
 <tr>
  <td> The <i><a href="https://wbo.ophir.dev/boards/anonymous">anonymous</a></i> board
  <td> <img width="300" src="https://user-images.githubusercontent.com/552629/59885574-06e02b80-93bc-11e9-9150-0670a1c5d4f3.png">
  <td> collaborative diagram editing
  <td> <img alt="Screenshot of WBO's user interface: architecture" width="300" src="https://user-images.githubusercontent.com/552629/59915054-07101380-941c-11e9-97c9-4980f50d302a.png" />
  
  <tr>
   <td> teaching math on <b>WBO</b>
   <td> <img alt="wbo teaching" width="300" src="https://user-images.githubusercontent.com/552629/59915737-a386e580-941d-11e9-81ff-db9e37f140db.png" />
   <td> drawing art
   <td> <img alt="kawai cats on WBO" width="300" src="https://user-images.githubusercontent.com/552629/120919822-dc2c3200-c6bb-11eb-94cd-57a4254fbe0a.png"/>
</table>

## Running your own instance of WBO

### Docker

The Docker image is available as [`lovasoa/wbo`](https://hub.docker.com/r/lovasoa/wbo).

To run WBO at `http://localhost:5001` with persistent boards:

```bash
mkdir wbo-boards # Create a directory that will contain your whiteboards
chown -R 1000:1000 wbo-boards # Make this directory accessible to WBO
docker run -it --publish 5001:80 --volume "$(pwd)/wbo-boards:/opt/app/server-data" lovasoa/wbo:latest # run wbo
```

The official Docker image does not force an IP source. By default the application uses `WBO_IP_SOURCE=remoteAddress`. If you run the container behind a trusted proxy or CDN, set `-e WBO_IP_SOURCE=...` explicitly, for example `X-Forwarded-For`, `Forwarded`, or `CF-Connecting-IP`.

### Node.js

Install Node.js 26, then:

```sh
git clone https://github.com/lovasoa/whitebophir.git
cd whitebophir
npm ci --omit=dev
PORT=5001 npm start
```

Set `HOST=127.0.0.1` to listen only on loopback when using a reverse proxy.
For development, use `npm ci` to include test and lint dependencies.
[Contribute a translation](https://github.com/lovasoa/whitebophir/wiki/How-to-translate-WBO-into-your-own-language).

### Running WBO on a subfolder

To serve WBO under `/wbo`, set `WBO_BASE_PATH=/wbo` and configure a
[reverse proxy](https://github.com/lovasoa/whitebophir/wiki/Setup-behind-Reverse-Proxies).

## Authentication

Set `AUTH_SECRET_KEY` to require a signed JSON Web Token. Pass it in the
`token` query parameter, such as `/boards/team?token=...`. With JWT authentication
disabled, anyone with a valid board URL can open it and edit writable boards.

Tokens may contain global roles or board-scoped roles:

```json
{
  "roles": ["editor:team", "moderator:planning", "reader:archive"]
}
```

When any role names a board, the token can open only the named boards. Use
standard JWT expiry claims to limit token lifetime.

| Access | Writable board | Read-only board | Clear and moderation |
| --- | --- | --- | --- |
| Public visitor, JWT disabled | Edit | View | No |
| Board-scoped reader | Edit | View | No |
| Editor | Edit | Edit | No |
| Moderator | Edit | Edit | Yes |

A reader role only enforces viewing on a board that is itself read-only.
Permission resolution is defined in
[board_capabilities.mjs](./server/auth/board_capabilities.mjs).

### Moderators

Board connections require the `wbo-user-secret-v1` cookie. Treat its value as
a credential. To grant moderator access with or without JWT, set
`WBO_BOARD_MODERATORS` to space-separated groups like `team:<secret1>,<secret2>`.

Permanent moderators can grant temporary access from the users menu. Temporary
moderators can warn and ban. Clearing, revoking bans and delegating access
require a permanent moderator. See your instance’s `/rules` for reputation and
reporting rules.

### Read-only boards

Stop the server before editing stored board files so an in-memory save cannot
overwrite the change. Back up `board-<boardName>.svg` in `WBO_HISTORY_DIR`, set
`data-wbo-readonly="true"` on its root `<svg>`, then restart the server. Set it to
`false` to make the board writable again. Editors and moderators can still edit
read-only boards.

## Configuration

Environment variables are read at startup; see [`configuration.mjs`](./server/configuration.mjs). Common settings:

- `WBO_HISTORY_DIR` : configures the directory where the boards are saved. Defaults to `./server-data/`.
- `WBO_BASE_PATH` : external URL prefix such as `/wbo`.
- `WBO_HTML_HEAD_SNIPPET_PATH` : trusted HTML inserted before `</head>`, read once at startup.
- `WBO_MODERATOR_REQUIRED_BOARDS` : comma-separated board names (e.g. `anonymous`). An online 🌷 or 🌸 lets new visitors edit.
- Write profiles such as `WBO_MAX_CONSTRUCTIVE_ACTIONS_PER_IP="*:40/10s anonymous:20/10s"` now set base user allowances. 🌱, 🌿, 🌷 and 🌸 get 2×, 4×, 8× and 16× respectively.
- `WBO_RATE_LIMIT_IP_MULTIPLIER` caps each IP at 32 base allowances by default. Set it to 1 to retain the old shared ceilings with existing profiles.
- `WBO_IP_SOURCE` : `remoteAddress` (default) ignores forwarded headers. Behind a trusted proxy, set `X-Forwarded-For`, `Forwarded`, or a custom header such as `CF-Connecting-IP` to trust forwarded client IP, host, and protocol.
- `AUTH_SECRET_KEY` : If you would like to authenticate your boards using jwt, this declares the secret key.

## Monitoring

Server logs use stdout/stderr and `LOG_LEVEL`. Set
`OTEL_EXPORTER_OTLP_ENDPOINT` for OTLP export; `OTEL_*` settings control
resources and sampling.

Browser telemetry uses User Timing entries named `wbo.*`; measures carry `detail` diagnostics.

## Storage and recovery

Stop WBO to back up all of `WBO_HISTORY_DIR`. Run one process per directory.
A crash can lose edits since the last completed SVG save.

Back up `state/wbo.sqlite` with the SVGs. It stores moderation, connection history
and per-board browser aliases. For new objects, match the last eight ID characters
to `creator_aliases.alias` and the board to find the creator’s cookie fingerprint.
Anyone viewing the SVG can link creations on that board. Copies identify the copier.
Edits, legacy IDs and browsers without cookies have no persistent attribution.

With WBO stopped, convert old `board-*.json` files by running
`node scripts/migrate-json-boards.mjs /path/to/history` as the board directory
owner. Existing SVGs and recovery files are kept. Originals for renamed boards
move to `wbo-backup-legacy-json`. If a board needs a suffix, the converter
prints its replacement URL.

Failed loads leave unreadable SVGs in place; a validated `.svg.bak` replaces
them after quarantine. Staging files are not backups.

## SVG preview

Open `/preview/<boardName>` to download a standalone SVG preview, for example
[the anonymous board preview](https://wbo.ophir.dev/preview/anonymous).

## Releases

Only `lovasoa/whitebophir` publishes releases; forks skip preparation. Successful
dependency CI merges updates and tests master before bumping the package and
lockfile patch version, tagging, and deploying. Manual version tags also run CI
before deployment. Retry failed deployment jobs to reuse their release tag.
