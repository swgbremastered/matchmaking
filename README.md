# SWGB matchmaking server

The matchmaking, lobby and ladder server for the game client of the Star Wars: Galactic Battlegrounds remaster, in the
style of Golden Age's built-in matchmaking: accounts, Elo ratings and profiles, ranked and unranked queues (1v1, team,
FFA) with a map pool by category and per-map toggles, a weekly queue, an open-game lobby browser with a minimum /
maximum rating per room and lobby chat, friends, parties, direct messages, match history with replays, and connection
brokering for the game itself.

It is a fork of the server side of [Empire League](https://github.com/ForgeableSum/empire-league) by ForgeableSum
(MIT licence), used with its author's permission.

## Features

- **Accounts and ratings**: local accounts (a name and a scrypt-hashed password), separate Elo pools for solo, team
  and FFA, divisions, a leaderboard per pool, profiles with recent matches.
- **Queues**: ranked and unranked 1v1, team and FFA queues, widening rating ranges, a balanced team split, a map pool
  by group with per-map toggles and favourites, a weekly rotating queue, accept / decline with a cooldown.
- **Lobbies**: open games with a rating window, chat, ready marks, civilisations, teams and host settings; optional
  passwords, search and filters, the host's kick, slot, team and computer-player controls.
- **Social**: friends with presence, direct messages (kept for offline players), parties that queue together.
- **Brokering**: a direct connection, then a UDP hole punch, then a TCP relay, whichever comes up first.
- **Results**: reports from every player, corroboration, contested results, FFA placings, stored replays.
- **Moderation**: roles (player, moderator, admin), timed or permanent bans by account and optionally by address,
  timed mutes of chat and direct messages, player reports, an audit log of every moderator action; over the protocol
  for a logged-in moderator and from the server's shell (`src/admin.mjs`).
- **Admin dashboard**: an HTTP page of its own (off by default, 127.0.0.1): online players, queues, live matches
  and lobbies, recent results, the reports queue with ban / mute / dismiss, bans and mutes, the audit log, a broadcast.
- **Account pages**: an HTTP listener of its own (off by default) where a player signs in, changes the password, sees
  and ends the account's sign-ins, and makes recovery codes for a lost password.
- **Sign in with browser**: the game shows a short code, the player types it on the account pages, and the waiting
  game is logged in. The way in for accounts with two-step sign-in or passkeys (server side; the game's side is next).
- **Two-step sign-in and passkeys**: an authenticator app's codes, or passkeys (Windows Hello, a phone, a security
  key), set up on the account pages. The server refuses a password alone for such an account at every door: the pages,
  the game's log-in and the admin dashboard. Admins must have it.
- **Public pages**: an optional read-only listener (off by default) with leaderboards, profiles, match results,
  tournaments, as minimal HTML and as JSON.
- **Discord**: optional webhook posts when someone waits in the ranked 1v1 queue and when a ranked 1v1 result is in.
- **Tournaments**: single-elimination 1v1 brackets made by staff, with a registration window, an optional password and
  rating cap, seeding by rating, server-made matches per round, walkovers and tournament chat.
- **Seasons** (off by default): calendar quarters; each season's ratings are kept and then soft-reset.
- **Hosting**: TLS on the control link with certificate reload, abuse limits, replay retention, JSON-line logs, a
  health check, online backups, a container image.

## Credit and licence

This server is a fork of the server side of **Empire League** by **ForgeableSum**
(<https://github.com/ForgeableSum/empire-league>, commit `32353bc`, MIT licence), used with its author's permission.
Taken from it: the queue and match flow (tickets, match found, accept / decline with a cooldown, match start), the
widening rating ranges, the balanced team split, the map pool by group with favourites, the weekly FFA grouping, the
custom lobbies, the Elo rule (K = 32, team averages), separate rating pools, divisions, and the result reports with
corroboration. Left out, as Age of Empires II: DE specific: Steam sign-in, the AoE2 lobby automation, replay parsing,
civilisation rolls, tournaments, Discord, Twitch and the Electron client. MySQL is replaced by a local SQLite file
(`node:sqlite`). The Empire League name and logos are not used.

This repository is MIT licensed ([`LICENSE`](LICENSE)). Empire League's licence notice is kept in
[`LICENSE.empire-league`](LICENSE.empire-league); files adapted from it say so at the top.

## Requirements

- Node.js 22.13 or later.
- One npm dependency, pinned to an exact version with a lock file: `@simplewebauthn/server`, which checks passkeys.
  `npm ci --ignore-scripts` installs it (and the packages it needs) exactly as `package-lock.json` says. Everything
  else is Node's own.

## Running locally

```
node src/server.mjs                       # 127.0.0.1:4317, data/matchmaking.db
node src/server.mjs --port 4400 --db build/mm.db --min-queue-ms 0 --test-maps
node src/cli.mjs profile NAME             # look at a running server: profile, leaderboard [solo|team|ffa], rooms, maps
```

Options: `--config FILE`, `--host` (default 127.0.0.1), `--port` (TCP and the same number on UDP), `--db`,
`--min-queue-ms` (15000), `--ffa-players` (4), `--accept-ms` (30000), `--corroboration-ms` (60000), `--test-maps`
(adds a "Test" map group for automated runs), `--tls-cert FILE --tls-key FILE`, `--no-health`, `--health-host`,
`--health-port`.

**It binds to 127.0.0.1 by default.** Opening it to other machines (`--host 0.0.0.0`, firewall rules, a public
address) is up to you; see [`HOSTING.md`](HOSTING.md).

In the game client: the main menu's **Online** button. The client has a built-in default server; the **Server** field
on the log-in screen or `--mm-server HOST:PORT` points it at another one.

## Configuration

Every option can be set in a JSON config file (`--config FILE` or the `SWGB_MM_CONFIG` environment variable); the
command line wins. [`config.example.json`](config.example.json) lists every option and is the container's built-in
config; defaults are in `src/config.mjs`. A config file may give any subset: objects merge key by key with the
defaults, and an unknown key is an error.

- **TLS on the control link** (`tls.enabled`, `tls.cert` / `tls.key`): a connection that starts with a TLS handshake is
  wrapped; any other may only open a relay (the game's own frames; a log-in over plain TCP is refused). The certificate
  files are checked every `tls.reloadSeconds` and a changed pair is used by new connections (no restart after a
  renewal; a pair that does not load keeps the old one). The game client checks the certificate against the Windows
  roots (or `--mm-ca FILE`) and the host name; it speaks plain TCP only to the local computer (`localhost`, `127.x`).
- **Abuse limits** (`limits`, `accounts`, `messages`): connections in all and per address, the message size, a log-in
  deadline, messages per second per connection, log-in attempts per minute and new accounts per hour per address, a
  lock-out of an account name after failed log-ins, a chat rate per player (lobby, party, direct messages), datagrams
  per second per address, relay tokens waiting; name rules (length, characters, reserved names), password length, an
  account cap.
- **Replays**: a size cap (`replays.maxBytes`) and retention (`replays.retentionDays`, swept every
  `replays.sweepMinutes`, with the expired sessions).
- **Live watching** (`live`): on or off (`enabled`), how far behind a watcher is (`delaySeconds`, 120: long enough that
  a second account is little help to a player), watchers per match (`maxWatchers`), the largest recording passed on
  (`maxBytes`, kept in memory while the match is watched).
- **Logs**: JSON lines on stdout (`log.level`); never a password or a token.
- **Health check**: `GET /health` on `health.host:health.port` (127.0.0.1:4318), the status as JSON, 503 when the
  database, the listener or the certificate is not fine.
- **Backups**: `node src/backup.mjs [DB] OUT` makes a consistent copy while the server runs.

## Tests

```
npm test
```

The tests run over real sockets on 127.0.0.1 only. TLS tests use a certificate made at test time by
`test/selfsigned.mjs` (no key is committed). `test/tls_echo.mjs` is a small TLS line server for testing a client's TLS
code.

## Container image

`ghcr.io/swgbremastered/matchmaking`, built and published by GitHub Actions
([`.github/workflows/image.yml`](.github/workflows/image.yml)) on every push to `main` after the tests and a
start-and-health-check smoke test. Tags are `<package.json version>-<8-char commit>` (for example `0.2.0-1a2b3c4d`),
plus a moving `main` tag. Deploy an exact tag, never `main` or `latest`. `scripts/publish-image.sh` builds (and with
`--push` publishes) the same image by hand. See [`HOSTING.md`](HOSTING.md) for running it.

## How a ranked game comes about

1. The game client logs in (`register` / `login`: a name and a password, scrypt-hashed in the local database) and gets
   its profile (a rating per pool: solo, team, FFA; peak, wins, losses, streak, division, rank; recent matches).
2. `queue_join` with the queue (`1v1`, `team` with team sizes, `ffa`) and the map pool (enabled groups, the maps
   toggled on, favourites). The service matches tickets whose ratings are within each other's range (1v1: 50, widening
   to 250 over 90 s; team 100 to 500; FFA twice the team range), who share a map and have the same version of the game
   program (see "Program versions"); closest rating first.
3. `match_found` to every player; each answers `accept` or `decline` within 30 s. When all accept: `match_start` with
   the map, the seed, the players and slots (the first to queue hosts, slot 1).
4. Brokering: the host listens and sends `host_addr`; each guest gets `connect` and tries a **direct** TCP connection;
   failing that, `punch_request`: both register a UDP socket with the rendezvous (`{"t":"reg","token","slot"}` to the
   service's UDP port), learn each other's address and **punch**; failing that, `relay_request`: both open a TCP
   connection to the service whose first line is `{"t":"relay","token","slot"}`, and the service **relays** the bytes.
   The game itself runs its own multiplayer lockstep protocol over the link.
5. Each peer reports `result`: `winners` (slots) at its game's end, or `resigned` when it leaves. Agreeing reports from
   every player still connected settle the match (else the first report after the corroboration time); conflicting
   reports make it contested (no rating change). The service answers `result_recorded` with every rating change.

Open games: `rooms`, `room_create` (name, minElo, maxElo, maxPlayers, map, pool, ranked), `room_join` (refused outside
the room's rating window, and with another program version than the host's), `room_chat`, `room_ready`, `room_leave`, `room_start` (the host, when everyone is ready).

## Program versions

Two versions of the game program can compute different games from the same commands, and the programs refuse to play each
other. The client says its version in the connection's first message, `hello {client, version}` (for example
`0.2.1+3668357b`), and the service compares the whole string (`src/version.mjs`):

- **Queues** (ranked, unranked, weekly; 1v1, team, FFA) pair equal versions only. A party whose members have different
  versions cannot queue; the leader gets an error with the member's name and both versions.
- **Lobbies** take only players with the version the lobby was made with: `room_join` is refused with "different
  versions: the host has A, you have B", before a password is asked for.
- **A client that says no version** (from before clients said it, or with the game's own check switched off) counts as
  having the version "none", compared like any other: such clients play each other and nobody else. They are named "an
  older one" in the errors. They were not refused outright, so that a deployed service does not lock out everyone
  who has not updated yet.
- The first `hello` counts, and only before the log-in; without one the version is "none". A player who logs in again
  with another version while the old connection waits in a queue or a lobby is taken out of it.
- A tournament's bracket sets its pairs, so its matches are offered whatever the versions. The two programs then refuse
  each other, the match is contested, and staff settle it as any disputed one.

## More features

- **Unranked queues** beside the ranked ones: `queue_join` with `ranked: false` (1v1 / team / FFA): the same matching
  and map pool in a lane of their own, paired by a hidden casual rating per format (pools `casual_solo`, `casual_team`,
  `casual_ffa`: never on a profile or a leaderboard); the result changes no shown rating and is kept in the history.
- **Weekly queue**: `queue_join` with `queue: "weekly"`: this ISO week's format and map pool (`src/weekly.mjs`,
  rotation index = weeks since 2026-01-05), unranked, the week kept with the match. `weekly` (and `maps`) say which.
- **Friends**: `friend_add` / `friend_accept` / `friend_remove` (`name`), `friends` -> `friends {friends: [{name, state:
  friend|incoming|outgoing, presence}]}`, `friend_request {from}`.
- **Presence** (`offline`, `idle`, `looking`, `in_lobby`, `in_game`): pushed to friends and party members as
  `presence {name, presence}` whenever it changes; `presence {name}` asks.
- **Direct messages**: `dm {to, text}` (a friend or a party member) -> `dm {from, to, text, at}` both ways; kept for an
  offline player and delivered at log-in (`offline: true`); `dm_history {with}`.
- **Parties**: `party_invite {name}` (the leader; makes the party), `party_invite {party, from}` to the invitee,
  `party_accept` / `party_decline {party}`, `party_leave`, `party_chat {text}` -> `party_chat {from, text}`,
  `party_set {civ}`, `party {party: {id, leader, members, invited, messages}}`. The leader's `queue_join` (team queue)
  queues the whole party as one ticket: its members land on one team; a member leaving takes the ticket out; a party
  member's decline keeps the party together (no cooldown among its own members). Offline members stay in the party.
- **Match history and replays**: `history {name?}` -> every match with its players, outcomes, shown ratings and whether
  a replay is kept. The game client records its replay of a matchmade game and sends it at the game's end:
  `replay_chunk {match, offset, data (base64), last}` (players of the match only; the longest is kept) ->
  `replay_stored`; `replay_get {match}` -> `replay_chunk` messages to anyone logged in.
- **Watching a running match**: `live` -> `live {enabled, now, delay, matches}` (tournament matches first; a lobby with a
  password is not listed), `watch {match, offset?}` -> `watching {match, delay, offset, info}` and `watch_data {match,
  offset, data (base64), last, complete}` messages, the match's replay file from its start as it grows; `unwatch
  {match}`. `offset` goes on after a lost link. The recording comes from a player's own game: it says `live_ready
  {match}`, and only while somebody watches it is asked (`live_want {match, feed, turn, delay}`, over with `live_stop`)
  and sends `live_feed {match, feed, data}` from the start of that turn, never newer than `delay` seconds. The service
  passes whole turns on, so when that player leaves, another player's game takes over at the next turn. After the match
  the stored replay supplies the rest. Refused: to a player who is in a match, and to another program version.
- **Lobbies**: a civilisation per player (`civ` on `room_create` / `room_join`, `room_set {civ, team}`), the host's
  settings (`room_settings {map, popCap, startAge, reveal}`); `match_start` carries `players[].civ` and `settings`.
- **Lobby passwords**: `room_create {..., password}` (1 to 64 characters; kept as a scrypt hash in memory, never sent
  back); `rooms` and `room` show `locked: true`; `room_join {room, password}` refuses a wrong one ("wrong lobby
  password"); tries per address are limited (`limits.roomPasswordPerIpPerMinute`). The host never needs it.
- **Lobby search**: `rooms` with any of `query` (in the room's or the host's name), `hideFull`, `hideLocked`, `ranked`
  (true / false), `map`, `pool`, `maxPlayers` (at most), `fitsMe` (the caller's rating is inside the room's window)
  answers only the rooms that pass, with `filtered: true`. `rooms` without them, and the lists pushed when a lobby
  changes, are the whole list as before.
- **Host controls** (the host, while the lobby is open): `room_kick {name}` (-> `room_kicked {room, by}` and `room
  {room: null}` to that player, who cannot join that lobby again), `room_move {name, slot?, team?}` (a free slot, or
  swap with the player there; team 1 to 4 in team lobbies), `room_slot {slot, state: open|closed|ai, difficulty?, civ?,
  team?}` (closing or filling slots lowers the room's `capacity`; computer players only in unranked lobbies),
  `room_host {name}` (hand the lobby on). A host who leaves before the start passes it to the next player. `room`
  carries `capacity` and `slots: [{slot, state: open|closed|player|ai, name?, team?, difficulty?, civ?}]`; computer
  players are in `slots`, not in `players`.
- **Computer players**: `match_start`'s `players[]` lists them after the humans with `ai: true`, `difficulty`
  (`easiest`, `easy`, `moderate`, `hard`, `hardest`), `civ`, `team` and `rating: null`; the host's game runs them and
  only humans report. A result where humans did not win and lose against each other is recorded as `vs_ai`.
- **FFA placings**: a result may carry `places {slot: place}`; the FFA rating is pairwise by place.
- **The control link comes back**: `resume {token}` during a running match: the player is no longer counted as gone
  (`match_resumed`), its report counts again.

## Moderation

Three roles: `player` (everyone), `moderator`, `admin`. Nobody acts on an account of their own rank or above.
Moderators give timed bans (at most `moderation.moderatorMaxBanDays`) and timed mutes, kick, resolve reports, look
players up and broadcast; admins also give permanent and address bans and make moderators. Admins are made only at the
server: the config's `moderation.admins` (account names; only accounts that already exist are made admins at start, so
register the account first; a name not yet registered is never reserved for whoever takes it) or the command line:

```
node src/admin.mjs role NAME admin            # in the container: docker exec swgb-matchmaking node src/admin.mjs ...
node src/admin.mjs ban NAME --minutes 1440 --reason "cheating"     # --minutes 0 or none: permanent; --address: also the address
node src/admin.mjs mute NAME --minutes 60 --scope dm --reason "insults"
node src/admin.mjs unban NAME | unmute NAME | ban-address IP ... | unban-address IP
node src/admin.mjs reports [open|dismissed|actioned|all] | resolve ID dismiss|actioned [--note TEXT]
node src/admin.mjs bans | mutes | staff | audit [N] | lookup NAME
```

The command line works on the database file (the config's `db`, or `--db FILE`) and acts as the operator (above
every role); a running server picks up its bans within `moderation.sweepSeconds` and closes those players'
connections. Mutes and roles apply at once.

- A **banned** player is refused at `login` / `resume` with `{t: "error", message: "you are banned until ... UTC:
  reason", banned: {until, reason}}` (`until` null: permanent), only after the right password. A player online when
  banned gets `banned {until, reason}` and the connection closes. An address ban refuses new accounts from that
  address and every player account logging in from it (moderators and admins excepted, who may share an address).
- A **muted** player's `room_chat` / `party_chat` (scope `chat`), `dm` (scope `dm`) or both (scope `all`) are refused
  with `{t: "error", message: "you are muted until ...: reason", muted: {scope, until, reason}}`; `muted {scope, until,
  reason}` and `unmuted` tell the player.
- `auth` carries `role`.
- **Reports**: `report_player {name, reason, match?}` (a match the reporter played) -> `report_filed {id}`; at most
  `moderation.reportsPerHour` per reporter. Moderators online get `mod_report {report}`.
- Moderator requests (answered with `mod_done {action, ...}` or the list): `mod_ban {name, minutes, reason, address?}`,
  `mod_unban {name}`, `mod_mute {name, minutes, scope: chat|dm|all, reason}`, `mod_unmute {name}`, `mod_kick {name,
  reason}` (-> `kicked {reason}` to the player), `mod_role {name, role: player|moderator}` (admins),
  `mod_broadcast {text}` (-> `broadcast {from, text, at}` to everyone online), `mod_reports {status?}` ->
  `mod_reports {reports}`, `mod_report_resolve {id, action: dismiss|actioned, note?}`, `mod_bans` -> `mod_bans {bans}`,
  `mod_mutes` -> `mod_mutes {mutes}`, `mod_audit {limit?, before?}` -> `mod_audit {entries}`, `mod_lookup {name}` ->
  `mod_lookup {player: {name, role, online, ban, bans, mutes, reports, address (admins only)}}`. Moderators see that a
  ban covers an address, not the address.

The tables (`player_roles`, `player_addresses`, `bans`, `mutes`, `reports`, `audit_log`) are new ones, so an older
image of the server still opens the database. `player_addresses` keeps each account's last log-in address, for address
bans of a player who is offline; it is shown to admins only.

## Admin dashboard

`admin.enabled: true` starts it on `admin.host:admin.port` (127.0.0.1:4319). Log in with an admin account's own name
and password and a code from its authenticator app (or a recovery code): an admin account must have two-step sign-in
(see "Two-step sign-in"). No scripts: server-rendered pages and forms.

- `/admin`: online players (kick), queues, live matches, lobbies, recent results, a broadcast to everyone online.
- `/admin/reports`: the reports queue (open / actioned / dismissed / all); ban or mute the reported player (the report
  becomes actioned) or dismiss it with a note.
- `/admin/sanctions`: active bans and mutes (lift), ban / mute / set a moderator by name, the staff list.
- `/admin/audit`: the audit log, newest first.
- `/admin/api/overview`: the overview as JSON (same session).

The session is a random token kept in memory (a restart logs everyone out) in a cookie that is `HttpOnly`,
`SameSite=Strict`, `Path=/admin` and, with `admin.secureCookie: "auto"`, `Secure` whenever the request came over TLS
(with `admin.trustProxy`, a reverse proxy's `X-Forwarded-Proto: https`); every form carries the session's CSRF token,
and every request checks again that the account is still an admin. Log-in attempts are limited per address
(`admin.loginPerIpPerMinute`) and share the game's lock-out per account name. Pages are sent with a strict
Content-Security-Policy, `X-Frame-Options: DENY` and `Cache-Control: no-store`.

## Account pages

`account.enabled: true` starts them on `account.host:account.port` (127.0.0.1:4321), for a TLS reverse proxy on a name
of their own (`account.origin`, for example `https://account.example.com`; when set, the pages answer on that name
only). A player signs in with the account's own name and password; accounts are still made in the game.

- `/login`, `/logout`: the sign-in, with a passkey or with the name and password. A refusal reads the same for a
  wrong password and for a name nobody has.
- `/two-step`: the authenticator app and the passkeys (add, name, remove).
- `/link`: the code a game shows after "Sign in with browser" (below).
- `/email`: an email address for a lost password and for notices (only with a mail service; below).
- `/data`, `/delete`: download everything kept about the account; delete the account (below).
- `/privacy`: what is kept, why and for how long. Open to everyone. A draft until `account.privacyDraft` is `false`.
- `/password`: a new password, with the current one. It ends every other sign-in of the account: the other browsers,
  the game's kept sessions, the game connection that is open (it gets `signed_out {reason}` and is closed) and the
  admin dashboard's.
- `/sessions`: where the account is signed in (browsers and game sessions, with address and time), a button to end
  each, and **Sign out everywhere**.
- `/recovery-codes`: ten codes, shown once, each good once; new ones replace the old. The password is asked for again
  when the sign-in is older than `account.freshMinutes`.
- `/recover`: a lost password: the name, one recovery code and the new password. The same refusal for a wrong name and
  a wrong code; a code is only used up when the new password is accepted.

### Two-step sign-in

An account is protected once it has an authenticator app or at least one passkey (`/two-step`, after a fresh sign-in).
From then on a password alone signs in nowhere:

- **On the pages** the password is the first half; the second is a code from the app, a recovery code (each works
  once), or a passkey of that account. A passkey alone is a whole sign-in (it is made and used with the device's own
  check of the person: a fingerprint, a face, a PIN) and asks for no account name, so there is nothing to try names
  on.
- **In the game** `login` is refused with `{t: "error", re: "login", message: 'this account has two-step sign-in: use
  "Sign in with browser"', twoStep: true}`, and only after the right password: a wrong password reads exactly as for
  an account without it, so the answer does not tell strangers which accounts are protected. `resume` goes on working
  for sessions opened after the protection was added; adding or removing a second step ends every older sign-in.
- **On the admin dashboard** the log-in form takes the code (or a recovery code) with the password, and an admin
  account without two-step sign-in is not let in at all. The dashboard runs no script, so it has no passkey button.
- **A sensitive change** (password, authenticator, passkeys, new recovery codes, the email address) asks for a
  fresh sign-in: the password and a code, or a passkey. Each such change ends the account's other sign-ins: the
  other browsers, the game's kept sign-ins, the open game connection, the dashboard, and a sign-in that waits
  between its two steps. So do the download, the deletion and signing a game in (`/link`) ask for a fresh sign-in.
- **A lost password** (`/recover`) takes one recovery code in place of the password; the second step is still asked
  for (the app's code or a passkey) before the new password is put in place. **A second recovery code is not taken
  there**: one code replaces one factor, so the sheet of codes alone is never the whole account. Two-step sign-in
  stays on.
- **Signed out means closed.** A game connection that is signed out (or kicked, or banned) is told, is nobody from
  that moment, and is closed for good even if the other side keeps its end open; requests it still sends are not
  heard.
- **Staff powers in the game.** With `moderation.staffTwoStep: true` the `mod_*` requests and the staff's tournament
  requests are refused for an account without two-step sign-in (it then signs the game in through the browser). Off
  by default, because the game cannot sign in through the browser yet: until it can, an account with two-step
  sign-in cannot log in to the game at all.
- **Wrong second-step codes** count per account: 5 in a quarter of an hour, 20 in a day, then codes are refused for
  the rest of that time. Only someone who already gave the right password gets that far.

**Authenticator codes** are RFC 6238 (SHA-1, 30 seconds, six digits; `src/totp.mjs`, tested with the RFCs' own
examples). A code is taken for the half minute before, now and after, and only once. The server has to read the setup
key to check a code, so it is stored sealed (AES-256-GCM, tied to its account) with a key from `account.keyFile`: a
file with 32 random bytes that must live outside the database's folder and its backups. Without the file there are no
authenticator apps on the server; a file that is named but unusable stops the start.

**Passkeys** are checked by `@simplewebauthn/server` (`src/passkeys.mjs` only keeps the records and asks it): the
challenge (one per request, used once, five minutes), the origin, the site, the signature, user verification and the
counter. They need `account.origin`: a passkey belongs to that host name and to no other, so the name must be final
before players add any, and moving the pages to another name makes every passkey useless. The pages load one script
of our own, `/account.js` (`src/account-client.js`), which only carries bytes between the browser's passkey prompt and
the server; the pages' Content-Security-Policy allows scripts from their own address and none inline. Every other
listener keeps forbidding scripts altogether.

Ten **recovery codes** are made when an account gets its first second step, if it has none, and shown once.

At the server's shell (it acts as the operator, above every role):

```
node src/admin.mjs two-step NAME          # what protects the account: authenticator, passkeys, recovery codes left
node src/admin.mjs authenticator NAME     # set up an authenticator app for it, in use at once; prints the setup key
node src/admin.mjs two-step-off NAME      # remove its authenticator and passkeys (a player who lost them all)
```

`authenticator` is how the first admin gets a second step before the account pages are reachable. `two-step-off` is
for a player who lost every second step and every recovery code and whom you know to be the owner; the password
stays. Both end the account's kept sign-ins and are written to the audit log; a game connection that is open at that
moment stays until it closes.

Tables `totp`, `passkeys`, `passkey_users` (new ones).

**The look** is the website's (`src/account-look.mjs`: its colours, its display font, its header), so the pages read
as part of it while living at an address of their own. With `account.siteUrl` set, the header shows the website's
menu and links back to it, with "Account" as this page's own entry in it; the website's pages have the same menu,
where "Account" leads here. The entries are a copy (`SITE_MENU`), to be kept in step with the website's. The two
font files and the icon are in `src/assets/` and are served by the account listener itself: the pages load nothing
from anywhere else. The font is Rajdhani, under the SIL Open Font License (`src/assets/fonts/OFL.txt`).

One check decides every sign-in (`src/accounts.mjs`), for the game, the admin dashboard and these pages; wrong tries
count per account name in one counter for all three (`limits.loginFailuresPerAccount`), and per address on the pages
(`account.loginPerIpPerMinute`, and `account.requestsPerMinute` for every request).

The session is a random token in a cookie that is `HttpOnly`, `SameSite=Strict`, `Path=/`, without a `Domain`, and
over TLS `Secure` under the name `__Host-mm_account` (no other name under the same domain can set it). The database
keeps its SHA-256 only (`web_sessions`), so a restart signs nobody out, and a cookie's token is never a game session
token. Every form carries a CSRF token; a POST whose `Origin` or `Sec-Fetch-Site` says it came from elsewhere is
refused. Recovery codes are kept as hashes (`recovery_codes`). `game_session_info` keeps when and from where each game
session was opened, for the list. All three tables are new ones.

### Email

Optional twice over: the server needs a mail service (`account.mail`) and the pages' address (`account.origin`), and a
player needs to give an address. Without a mail service none of this shows.

- A player adds an address on `/email` (after a fresh sign-in). It counts only once confirmed: a message with a link
  goes to it, the link opens a page with one button, and pressing it confirms. The address is used for a lost password
  and for notices about the account's security (password, two-step sign-in, address changed; account deleted), and is
  shown to nobody.
- The message that asks to confirm an address names no account: it goes to an address nobody has confirmed yet, and
  an account's name is a player's own words.
- A lost password: `/recover` takes the account's name and answers the same whether or not there is such an account,
  whether or not it has an address; the page answers first and looks the name up afterwards, and does the same work
  on the database either way, so the time tells nothing either. A link goes to the confirmed address: good once, for
  30 minutes; a newer one replaces an older; a password change made another way ends it. A link that is not mailed
  (the limits below) is not made, so it replaces none.
- A reset link is for a browser that is signed out: opened while signed in, the page says so and the link stays good.
- **The link stands for the password only.** On an account with two-step sign-in the second step is still asked for
  before the new password is put in place, and two-step sign-in stays on.
- A link's token is random, kept as its hash (`mail_tokens`), and used up when the page's form is sent, not when the
  link is opened (mail services open links to look at them). The token is the one thing these pages take from an
  address; it goes on in the form.
- Mail is sent by a small SMTP client of our own (`src/mail.mjs`), over TLS or STARTTLS with the certificate checked;
  without encryption only to a service on the same machine, and then without a password. It refuses to go on in the
  clear when a service does not offer STARTTLS. An address that could name more than one mailbox or add a header is
  refused. One silence may last 15 seconds and one message a minute in all.
- Limits, each per hour: links asked for by one account 3, from one network address 10, to one mailbox 5 (whoever
  asks), links in all 200; notices 200, counted apart so that a flood of links cannot hold back the notice of a
  changed password. Over a limit the email page says that nothing was sent and changes nothing.

### Your data, and deleting an account

`/data` gives one JSON file with what is kept about the account (after a fresh sign-in): the account, email,
sign-ins with their addresses, ratings, season records, matches, tournaments, friends, direct messages, replays
uploaded, bans, mutes and reports filed. Not in it: secrets (the password's hash, token hashes, passkey keys, the
authenticator's setup key), and what others recorded about the account (reports by other players, the moderators'
log).

`/delete` (a fresh sign-in, and the account's name typed) removes the account (`src/account-data.mjs`):

- **Removed at once**: ratings, season records, friends, direct messages (sent and received), the email address,
  passkeys, the authenticator, recovery codes, every sign-in, the role, mutes, past bans, reports about the player,
  replays the player uploaded, entries in tournaments that have not begun, the last network address. The game
  connection, the party, the queue and the lobby are left first.
- **Kept, without the name**: finished matches stay for the other players. The row in `players` stays as a stone in
  its place, named `Deleted player N` from that moment, with no password; it cannot log in and is found by no name.
  N is the account's number, so one deleted player's games can still be told from another's. A running tournament
  keeps the bracket's entry, and a match still being played ends for the others, both under the stone's name; the
  deleted account gets no rating from it and is on no ladder. Reports the player filed about others stay, without
  the name.
- **The name in the records that stay.** Where a column holds exactly a name (who banned, who muted, who handled a
  report, who set a role, who made a tournament) an equal name becomes "Deleted player". Words are searched only in
  rows that are the account's own: the moderators' log about it or by it, the reports it filed, bans it gave,
  tournaments it made; there the name becomes "Deleted player" and the account's known addresses "(removed)". JSON
  is read as JSON, and only its words change, never its keys. A match's details are the other players' record too
  (slots and results, no names) and are left as they are. **What other people wrote about other accounts is not searched**: a moderator's
  note that happens to mention the name in someone else's ban stays as written, and so does a ban on an address
  alone. So an account named `the` or `false` changes nobody else's records by deleting itself, and an account named
  like the service's own actors (`operator`, `config`) does not take their name out of the records.
- **The name is reserved for 90 days**, as a hash (`reserved_names`), and reads as taken; then it is free.
- **A banned account is held**: the account is gone all the same and the name leaves the row at once, but its hash
  stays reserved for as long as the ban runs, and no new account is made from its last network address meanwhile
  (the refusal there says only that, not whose ban or why). Staff still see the ban, under `Deleted player N`, and
  can lift it by that name or the old one. When the ban has ended the hourly sweep removes the ban's rows and the
  address, and the name's 90 days start. The address goes after 90 days in any case: addresses change hands.
- **An admin account is not deleted from the page**: the operator takes the role away first (`src/admin.mjs`, and out
  of `moderation.admins`), so that the name, free again after 90 days, makes nobody an admin.
- **Backups** still hold the account until they run out (`account.backupDays`, as HOSTING.md sets them up: 14 days);
  the pages say so. Logs and Discord posts made earlier are outside the database and are not changed.

Tables `emails`, `mail_tokens`, `reserved_names`; column `players.deleted_at` (added to an older database).

### Sign in with browser (the game's side)

The game has no browser inside, so it cannot ask for a passkey or lead through two steps. Instead it asks the server
for a code, shows it, and opens the account pages; the player, signed in there, types the code and confirms; the
game's waiting connection is then logged in as with `login`. All of it on the game's ordinary control connection
(TLS where the server has it), before any log-in:

| The game sends | The server answers |
|---|---|
| `{"t":"hello","client":…,"version":…}` | `{"t":"welcome",…,"browserLogin":true}` when the server offers it; with `account.origin` set also `"accountPage":"https://account.example.com/"` and `"recoverPage":"https://account.example.com/recover"` |
| `{"t":"browser_login"}` | `{"t":"browser_login","code":"K7PM-2XQD","url":"https://account.example.com/link","expiresIn":300}` |
| (nothing: it waits) | `{"t":"auth","token":…,"player":…,"role":…}` once the player confirmed: the same message as after `login`, and the token resumes the same way ("keep me signed in") |
| | `{"t":"error","re":"browser_login","message":"the code expired; ask for a new one","expired":true}` when the code ran out; the connection stays open for a new `browser_login` or a `login` |
| | `{"t":"error","re":"browser_login","message":…}` when the player confirmed but the account may not log in (a ban, with the fields a refused `login` has) |
| `{"t":"browser_login_cancel"}` | nothing; the code is over (the player closed the dialog) |

What the game does:

1. Send `browser_login`. Show `code` large, with words like "Type this code on the account page", and open `url` in
   the system's browser. **Open `url` exactly as given and never add the code to it.** `url` is `""` when the server
   does not know its pages' address; then only show the code and tell the player to open the account page.
2. Wait for `auth` (log in as usual) or an `error` with `re: "browser_login"` (show `message`; with `expired`, offer
   to ask again). `expiresIn` is in seconds, for a countdown.
3. If the player closes the dialog, send `browser_login_cancel`. Closing the connection ends the code as well.

A refused `login` with `twoStep: true` means this account can only get in this way: say so and offer the button.

Rules the server keeps, whatever a client does:

- The code is in no link. The page takes it from the form the player fills in, never from the address: a link with a
  code in it could be sent to a player, whose confirming would sign the sender's game in to that player's account.
  For the same reason the page shows what is waiting (when it was asked, whether from the same network address as
  the browser or a different one, which game version) and asks before anything happens. It does not show the
  address itself: whoever types a code seen somewhere would learn where that game is.
- Typing a code needs a fresh sign-in on the pages (the password again after ten minutes): a browser left signed in
  is not enough to sign a game in.
- A code works once and for five minutes, and belongs to the connection that asked. It is over when that connection
  closes, logs in another way, asks again (the newer code replaces it) or takes it back.
- Wrong, used, expired and unknown codes get the same answer on the page. An account may type ten wrong codes in a
  quarter of an hour; asking counts against the address's log-in limit; one connection may ask five times; five codes
  may wait per address and 500 in all.
- A connection that waits for the browser is kept open for the code's time in place of the short time a connection
  otherwise has to log in (`limits.authTimeoutMs`), and gets that short time again when the code is over. A
  `browser_login_cancel` with no code waiting changes nothing, so it is no way to stay connected without logging in.
- The log-in itself is the ordinary one: the ban check, the takeover of an older connection, the session list (the
  session shows as "browser" with how the browser was signed in).

`accountPage` and `recoverPage` are the pages behind the sign-in screen's "Manage Account" and "Forgot Password?":
whole addresses, which the game opens as written (a web address only) and adds nothing to. A server without
`account.origin` sends neither, and the game then says that the server has no account pages.

A client that is connected before the player chooses can show the button only when `welcome` said `browserLogin`.
The game connects only when a button is pressed, so it always shows the button and reads a refusal instead: a
`browser_login` answered with "browser sign-in is not set up on this server" (or, by a server from before this,
"unknown request browser_login") is shown as "this server does not offer sign-in with the browser".

The game's side is ACCT-3 in the engine's `docs/ENGINE_LOG.md`.

The admin dashboard runs no script and so cannot ask for a passkey. An admin whose account has passkeys but no
authenticator app adds an app on the account pages to sign in to the dashboard (a recovery code works too, once
each).

## Public pages and API

`web.enabled: true` starts a read-only HTTP listener on `web.host:web.port` (127.0.0.1:4320):

| Page | JSON | What |
|---|---|---|
| `/leaderboard/solo` (`team`, `ffa`; `?limit=` up to 100) | `/api/leaderboard/solo` | `{pool, rows: [{rank, name, rating, wins, losses, streak, division}]}` |
| `/players/NAME` | `/api/players/NAME` | `{name, ratings: {pool: {rating, peak, wins, losses, streak, division, rank}}, recent: [match]}` |
| `/matches/ID` | `/api/matches/ID` | `{id, kind, queue, pool, map, ranked, week, status, createdAt, completedAt, replay, replayUrl?, players: [{name, slot, team, outcome, ratingBefore, ratingAfter}]}` |
| `/matches/ID/replay` | | the stored replay as a download, only with `web.replays: true` |
| `/tournaments`, `/tournaments/ID` | `/api/tournaments`, `/api/tournaments/ID` | the tournaments and their brackets |

Only what any logged-in player already sees in the game: never an address, an account id, a session, a report, a
moderation record or the hidden casual ratings. GET and HEAD only; `Cache-Control: public, max-age=web.cacheSeconds`;
the JSON has `Access-Control-Allow-Origin: *` (community sites may read it); at most `web.requestsPerMinute` per address
(429 with `Retry-After`).

## Discord notices

`discord.webhookUrl` (a channel webhook, `https://` only; empty by default: off) turns on two posts, after Empire
League's notifier: "Looking for a ranked 1v1" when a player (not a party) joins the ranked 1v1 queue
(`discord.queueNotices`), and "Ranked 1v1 result" with both new ratings and the map when a ranked 1v1 result is
confirmed (`discord.resultNotices`; it links to the public match page when `discord.siteUrl` is set). Names are
escaped and mentions are switched off; no address, report or moderation detail is ever posted. At most
`discord.perPlayerPerHour` posts name one player. Posts go out one at a time in the background with retries on 429 /
5xx; a failure is logged (`discord_failed`) and never affects a match.

## Tournaments

Single elimination, 1v1. A moderator or admin creates one; players register during its window; at the window's end
(or `tournament_start` by staff) the players are seeded by their 1v1 rating into a bracket of the next power of two
(seed 1 meets seed 2 only in the final; byes go to the top seeds). The server offers each ready match as a
`match_found` (with `match.tournament: {id, name, round, position}`, kind `tournament`) as soon as both players are
online and not in another match (it takes them out of a queue or an open lobby); then `accept`, `match_start`, the
game and the usual `result` flow. Tournament games change no rating.

- An offer that is declined or not accepted in time is made again after `tournaments.retrySeconds`. A player who is not
  there `noShowMinutes` after the match became ready loses by **walkover** to one who was (accepted an offer, or is
  online and free); if both or neither were, the one who accepted wins, else the higher seed.
- A **contested** result makes the match `disputed`; staff online get `tournament_disputed {id, round, position,
  match}` and settle it with `tournament_set_winner`.
- Requests: `tournaments` -> `tournaments {tournaments: [{id, name, status: registration|running|completed|cancelled,
  players, maxPlayers, maxRating, locked, registrationEndsAt, startedAt, completedAt, winner}]}`; `tournament_get {id}`
  -> `tournament {tournament}` (the summary plus `maps` per round, `noShowMinutes`, `players: [{name, rating, seed}]`,
  `bracket: [{round, position, player1, player2, winner, status: waiting|ready|playing|done|walkover|bye|disputed|cancelled,
  match, map, readyAt}]`, and `chat` for its players and staff); `tournament_join {id, password?}` (refused above
  `maxRating` or with a wrong password; tries per address limited as lobby passwords are), `tournament_leave {id}`
  (registration only), `tournament_chat {id, text}` -> `tournament_chat {id, from, text, at}` to its players (mutes
  and the chat rate apply). Registered players online get `tournament {tournament}` whenever it changes.
- Staff: `tournament_create {name, maxPlayers (2..tournaments.maxPlayers), registrationMinutes, noShowMinutes?,
  maxRating?, password?, maps?: [map id per round; the last repeats]}`, `tournament_start {id}`, `tournament_cancel
  {id}`, `tournament_set_winner {id, round, position, winner}`; each is in the audit log.
- Public: `/tournaments`, `/tournaments/ID` and `/api/tournaments[/ID]` on the public listener (no chat).
- Tables `tournaments`, `tournament_players`, `tournament_matches` (new ones). After a restart a match that was being
  offered or played is offered again (its game, if it was running, is not counted).
- Not done yet: team tournaments, double elimination, check-in before the start.
- A running tournament match can be watched like any other (`live`, `watch`), first in the list.

## Seasons

Off unless `seasons.enabled`. A season is a calendar quarter in UTC (`2026-Q4`). The server opens the current one
when it first runs with seasons on; when a quarter has ended (checked every `seasons.checkMinutes`) it keeps every
shown rating (solo, team, FFA) of each player who played that season as a record (rating, peak, wins, losses, rank)
and soft-resets the rating to `1000 + (rating - 1000) * seasons.softReset` (0.5 by default), with peak, wins, losses
and streak starting again. Hidden casual ratings are not touched.

- `seasons` -> `seasons {enabled, current, seasons: [{id, startedAt, closedAt}]}`; `season {season, pool}` ->
  `season {season, pool, rows: [{rank, name, rating, peak, wins, losses, division}]}` (a closed season's final
  standings); `season_records {name?}` -> `season_records {name, records: [{season, pool, rating, peak, wins, losses,
  rank, division}]}`.
- Public: `/seasons`, `/seasons/ID/POOL` (and under `/api`); a player's page lists past seasons.
- Tables `seasons`, `season_records` (new). The reset itself writes the `ratings` rows, so rolling back to an older
  image after a reset keeps the reset ratings (the records stay in the new tables).

## Protocol

Newline-delimited JSON on the TCP port; every message has `t`. Requests: `hello` (`client`, `version`), `register`, `login`, `resume`,
`profile` (`name` optional), `leaderboard` (`pool`), `maps`, `weekly`, `queue_join`, `queue_leave`, `accept`,
`decline`, `rooms`, `room_create`, `room_join`, `room_leave`, `room_chat`, `room_ready`, `room_start`, `room_set`,
`room_settings`, `friends`, `friend_add`, `friend_accept`, `friend_remove`, `dm`, `dm_history`, `presence`,
`party_invite`, `party_accept`, `party_decline`, `party_leave`, `party_chat`, `party_set`, `history`, `replay_chunk`,
`replay_get`, `live`, `watch`, `unwatch`, `live_ready`, `live_feed`, `room_kick`, `room_move`, `room_slot`, `room_host`, `host_addr`, `punch_request`, `relay_request`, `link`, `result`, `report_player`, `mod_ban`, `mod_unban`,
`mod_mute`, `mod_unmute`, `mod_kick`, `mod_role`, `mod_broadcast`, `mod_reports`, `mod_report_resolve`, `mod_bans`,
`mod_mutes`, `mod_audit`, `mod_lookup`, `tournaments`, `tournament_get`, `tournament_create`, `tournament_start`,
`tournament_cancel`, `tournament_set_winner`, `tournament_join`, `tournament_leave`, `tournament_chat`, `seasons`,
`season`, `season_records`, `browser_login`, `browser_login_cancel`. Events: `welcome`, `auth`, `browser_login`, `profile`,
`leaderboard`, `maps`, `weekly`, `queue`, `match_found`, `match_accepted`, `match_cancelled`, `match_start`,
`match_resumed`, `connect`, `punch`, `relay`, `rooms`, `room`, `chat`, `friends`, `friend_request`, `presence`, `dm`,
`dm_history`, `party`, `party_invite`, `party_invite_closed`, `party_chat`, `history`, `replay_chunk`,
`replay_stored`, `live`, `watching`, `watch_data`, `live_want`, `live_stop`, `result_recorded`, `room_kicked`, `banned`, `kicked`, `signed_out`, `muted`, `unmuted`, `broadcast`, `report_filed`, `mod_report`,
`mod_done`, `mod_reports`, `mod_bans`, `mod_mutes`, `mod_audit`, `mod_lookup`, `tournaments`, `tournament`,
`tournament_chat`, `tournament_disputed`, `seasons`, `season`, `season_records`, `error`.

A connection whose first line is `{"t":"relay","token":...}` becomes a byte pipe to its partner. On the UDP port the
rendezvous takes `{"t":"reg","token","slot"}` and answers `{"t":"wait"}` until both sides are there, then
`{"t":"peer","ip","port"}` to each.
