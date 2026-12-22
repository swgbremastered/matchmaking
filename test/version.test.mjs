// Program versions: the queue and the lobbies bring only equal ones together (src/version.mjs).
// Over real sockets on 127.0.0.1 only. Test accounts: mmtest_* with test-only passwords.
import test from "node:test";
import assert from "node:assert/strict";
import { loadMapCatalog } from "../src/map-catalog.mjs";
import { QueueEngine } from "../src/queue.mjs";
import { versionOf } from "../src/version.mjs";
import { Client, service } from "./helpers.mjs";

const A = "0.2.1+aaaaaaaa";
const B = "0.2.1+bbbbbbbb";

async function player(port, name, version, request = "register") {
  const c = new Client(port);
  await c.open();
  await c.ask({ t: "hello", client: "swgb-view", ...(version === undefined ? {} : { version }) }, "welcome");
  c.auth = await c.ask({ t: request, name, password: "test-only-pw" }, "auth");
  return c;
}
const queue = (c, extra = {}) => c.ask({ t: "queue_join", queue: "1v1", groups: ["test"], ...extra }, "queue");
const names = (m) => m.match.players.map((p) => p.name).sort();

test("version text: a string of printable characters, at most 40; anything else is none", () => {
  assert.equal(versionOf(A), A);
  assert.equal(versionOf(" 0.2.1\n+x\u00e9 "), "0.2.1+x");
  assert.equal(versionOf("v".repeat(100)).length, 40);
  for (const v of [undefined, null, 7, {}, ["x"]]) assert.equal(versionOf(v), "");
});

test("queue engine: 1v1, team, party and FFA tickets meet only their own version", () => {
  const catalog = loadMapCatalog(undefined, { includeTest: true });
  const prefs = catalog.normalize({});
  let seq = 0;
  const engine = (tickets, options = {}) => {
    const q = new QueueEngine({ catalog, minQueueMs: 0, ...options });
    for (const t of tickets) seq += 1, q.join({ id: `t${seq}`, playerId: seq, name: `p${seq}`, rating: 1000, joinedAt: seq, prefs, ...t });
    return q.matchAll(1_000_000).map((m) => m.participants.map((p) => p.version));
  };
  const one = (version) => ({ queueId: "1v1", version });
  assert.deepEqual(engine([one(A), one(B)]), []);
  assert.deepEqual(engine([one(A), one(B), one(B), one(A)]), [[A, A], [B, B]]);
  assert.deepEqual(engine([one(A), one("")]), []);
  assert.deepEqual(engine([one(""), one(undefined)]).length, 1);  // no version said: they meet each other
  const team = (version, members) => ({ queueId: "team", teamSizes: [2], version,
    ...(members ? { members: Array.from({ length: members }, (_, i) => ({ playerId: `${version}${i}${seq}`, rating: 1000 })) } : {}) });
  assert.deepEqual(engine([team(A), team(A), team(A), team(B)]), []);
  assert.deepEqual(engine([team(A, 2), team(B), team(B)]), []);
  assert.deepEqual(engine([team(A, 2), team(B), team(A), team(A)]), [[A, A, A]]);
  const ffa = (version) => ({ queueId: "ffa", version });
  assert.deepEqual(engine([ffa(A), ffa(B), ffa(A)], { ffaPlayers: 3 }), []);
  assert.deepEqual(engine([ffa(A), ffa(B), ffa(A), ffa(A)], { ffaPlayers: 3 }), [[A, A, A]]);
});

test("ranked queue: different versions wait; each is paired once its own version comes", async () => {
  const { mm } = await service();
  const a = await player(mm.port, "mmtest_va", A);
  const b = await player(mm.port, "mmtest_vb", B);
  const old = await player(mm.port, "mmtest_vo");  // says none
  for (const c of [a, b, old]) await queue(c);
  mm.tick();
  assert.equal(mm.matches.size, 0);
  const a2 = await player(mm.port, "mmtest_va2", A);
  await queue(a2);
  assert.deepEqual(names(await a.next("match_found")), ["mmtest_va", "mmtest_va2"]);
  const old2 = await player(mm.port, "mmtest_vo2");
  await queue(old2);
  assert.deepEqual(names(await old.next("match_found")), ["mmtest_vo", "mmtest_vo2"]);
  assert.equal(mm.matches.size, 2);
  assert.ok(mm.queue.ticketOf(b.auth.player.id));  // b goes on waiting
  for (const c of [a, b, old, a2, old2]) c.close();
  await mm.stop();
});

test("a version is fixed at the log-in: a later hello does not change it; none said before it is none", async () => {
  const { mm } = await service();
  const a = await player(mm.port, "mmtest_fa", A);
  await a.ask({ t: "hello", version: B }, "welcome");
  await a.ask({ t: "hello" }, "welcome");
  const late = new Client(mm.port);
  await late.open();
  late.auth = await late.ask({ t: "register", name: "mmtest_fl", password: "test-only-pw" }, "auth");
  await late.ask({ t: "hello", version: A }, "welcome");
  const room = (await a.ask({ t: "room_create", name: "fixed" }, "room")).room.id;
  assert.equal((await late.refused({ t: "room_join", room })).message, `different versions: the host has ${A}, you have an older one`);
  const b = await player(mm.port, "mmtest_fb", A);
  await b.ask({ t: "room_join", room }, "room");
  for (const c of [a, late, b]) c.close();
  await mm.stop();
});

test("party: members of different versions cannot queue, and the leader reads whose; equal ones can", async () => {
  const { mm } = await service();
  const a = await player(mm.port, "mmtest_pa", A);
  let b = await player(mm.port, "mmtest_pb", B);
  a.send({ t: "party_invite", name: "mmtest_pb" });
  const { party } = await b.next("party_invite");
  await b.ask({ t: "party_accept", party }, "party", (m) => m.party.members.length === 2);
  const join = { t: "queue_join", queue: "team", teamSizes: [2], groups: ["test"] };
  assert.equal((await a.refused(join)).message, `different versions: mmtest_pb has ${B}, you have ${A}`);
  assert.equal(mm.queue.tickets.size, 0);
  // the member updates: the party stays, and its ticket goes to a party of the same version only
  b.close();
  b = await player(mm.port, "mmtest_pb", A, "login");
  await a.ask(join, "queue");
  const others = [await player(mm.port, "mmtest_pc", B), await player(mm.port, "mmtest_pd", B)];
  for (const c of others) await c.ask(join, "queue");
  mm.tick();
  assert.equal(mm.matches.size, 0);
  for (const name of ["mmtest_pe", "mmtest_pf"]) others.push(await player(mm.port, name, A)), await others.at(-1).ask(join, "queue");
  assert.deepEqual(names(await b.next("match_found")), ["mmtest_pa", "mmtest_pb", "mmtest_pe", "mmtest_pf"]);
  for (const c of [a, b, ...others]) c.close();
  await mm.stop();
});

test("lobby: a joiner with another version is told both, before the password; also after the host changed", async () => {
  const { mm } = await service();
  const h = await player(mm.port, "mmtest_ra", A);
  const g = await player(mm.port, "mmtest_rg", A);
  const b = await player(mm.port, "mmtest_rb", B);
  const old = await player(mm.port, "mmtest_ro");
  const room = (await h.ask({ t: "room_create", name: "versions", maxPlayers: 4, password: "test-only-room" }, "room")).room.id;
  const no = await b.refused({ t: "room_join", room });
  assert.deepEqual([no.re, no.message], ["room_join", `different versions: the host has ${A}, you have ${B}`]);
  await g.ask({ t: "room_join", room, password: "test-only-room" }, "room", (m) => m.room.players.length === 2);
  await h.ask({ t: "room_leave" }, "room", (m) => m.room === null);
  assert.match((await b.refused({ t: "room_join", room, password: "test-only-room" })).message, /different versions/);
  assert.equal(mm.rooms.get(room).players.length, 1);
  // a host that says none: a versioned joiner is told so, another without one gets in
  const oldRoom = (await old.ask({ t: "room_create", name: "older" }, "room", (m) => m.room?.name === "older")).room.id;
  assert.equal((await b.refused({ t: "room_join", room: oldRoom })).message, `different versions: the host has an older one, you have ${B}`);
  const old2 = await player(mm.port, "mmtest_ro2");
  await old2.ask({ t: "room_join", room: oldRoom }, "room", (m) => m.room.players.length === 2);
  for (const c of [h, g, b, old, old2]) c.close();
  await mm.stop();
});

test("a log-in with another version takes the player out of the queue, the offered match and the lobby; the same one does not", async () => {
  const { mm } = await service();
  const a = await player(mm.port, "mmtest_ta", A);
  const b = await player(mm.port, "mmtest_tb", A);
  const aId = a.auth.player.id;
  await queue(a);
  const same = await player(mm.port, "mmtest_ta", A, "login");
  assert.ok(mm.queue.ticketOf(aId));
  await queue(b);
  await same.next("match_found");
  await b.next("match_found");
  const newer = await player(mm.port, "mmtest_ta", B, "login");
  const cancelled = await b.next("match_cancelled");
  assert.equal(cancelled.reason, "mmtest_ta logged in with another program version");
  assert.equal(cancelled.requeued, true);
  assert.equal(mm.queue.ticketOf(aId), null);
  assert.equal(mm.matches.size, 0);
  const room = (await newer.ask({ t: "room_create", name: "takeover" }, "room")).room.id;
  const back = await player(mm.port, "mmtest_ta", A, "login");
  assert.equal(mm.rooms.has(room), false);
  for (const c of [a, b, same, newer, back]) c.close();
  await mm.stop();
});
