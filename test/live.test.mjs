// Watching a running match: the list, the feed from a player's game in whole turns, another feeder, the end, refusals.
import test from "node:test";
import assert from "node:assert/strict";
import { lastTurn, turnOffset } from "../src/live.mjs";
import { login, pause, playRanked, service, user } from "./helpers.mjs";

// a recording of `turns` turns as player `me` writes it: the turns' updates differ per player, the turns do not
const recording = (me, turns, end = true) => {
  let s = `swgb-replay 1\nmatch m\nme ${me}\nplayers 1 2\nopt seed 7\n`;
  for (let t = 1; t <= turns; t += 1) s += `u ${t} 1 1 90\n${"u ".concat(t, " 0 0 30\n").repeat(me)}c 1 ${t % 256} 65${String(t).padStart(6, "0")}\n`;
  return s + (end ? "end\n" : "");
};
const b64 = (s) => Buffer.from(s, "latin1").toString("base64");
const turnsOf = (s) => [...s.matchAll(/^u (\d+) 1 /gm)].map((x) => Number(x[1]));
const upTo = (n) => Array.from({ length: n }, (_, i) => i + 1);

// what a watcher has been sent, in order
async function got(w, text = "", until = () => false) {
  while (!until(text)) {
    const m = await w.next("watch_data");
    assert.equal(m.t, "watch_data", m.message);
    assert.equal(m.offset, text.length);
    text += Buffer.from(m.data, "base64").toString("latin1");
    if (m.last) return { text, complete: m.complete };
  }
  return { text };
}

test("live: turns are found in a recording", () => {
  const r = recording(1, 12, false);
  const last = lastTurn(r);
  assert.equal(last.turn, 12);
  assert.ok(r.slice(last.offset).startsWith("u 12 1 "));
  assert.equal(turnOffset(r, 12), last.offset);
  assert.equal(turnOffset(r, 0), 0);
  assert.equal(turnOffset(r, 13), -1);
  assert.equal(lastTurn("swgb-replay 1\nmatch m\n"), null);
});

test("live: a match is watched from its start, the feeder changes at a whole turn, the stored replay ends it", async () => {
  const { mm } = await service({ live: { graceSeconds: 0.05, delaySeconds: 60 } });
  const [a, b, w] = [await user(mm.port, "mmtest_a"), await user(mm.port, "mmtest_b"), await user(mm.port, "mmtest_w")];
  const { id } = await playRanked(a, b);
  assert.equal((await w.ask({ t: "live" }, "live")).matches.length, 0);  // no player's game can send yet
  a.send({ t: "live_ready", match: id });
  b.send({ t: "live_ready", match: id });
  await pause(50);
  const list = await w.ask({ t: "live" }, "live");
  assert.equal(list.delay, 60);
  assert.deepEqual(list.matches.map((m) => [m.id, m.players.map((p) => p.name).sort().join()]), [[id, "mmtest_a,mmtest_b"]]);
  assert.match((await a.refused({ t: "watch", match: id })).message, /own game/);
  assert.ok(!a.inbox.some((m) => m.t === "live_want"));  // unwatched: nothing is sent
  const watching = await w.ask({ t: "watch", match: id }, "watching");
  assert.equal(watching.info.players.length, 2);
  // the feeder is one of the two; the other takes over when it goes
  await pause(50);
  const [one, two] = a.inbox.some((m) => m.t === "live_want") ? [a, b] : [b, a];
  const want = await one.next("live_want");
  assert.equal(want.turn, 0);
  assert.equal(want.delay, 60);
  const ra = recording(1, 200, false);
  const cut = turnOffset(ra, 150) + 11;  // in the middle of turn 150
  for (let i = 0; i < cut; i += 700) one.send({ t: "live_feed", match: id, feed: want.feed, data: b64(ra.slice(i, Math.min(cut, i + 700))) });
  let r = await got(w, "", (t) => turnsOf(t).length === 149);
  assert.deepEqual(turnsOf(r.text), upTo(149));  // turn 150 is not whole
  one.close();
  const next = await two.next("live_want");
  assert.equal(next.turn, 150);
  const rb = recording(2, 300);
  two.send({ t: "live_feed", match: id, feed: want.feed, data: b64("rubbish of an old request") });
  two.send({ t: "live_feed", match: id, feed: next.feed, data: b64(rb.slice(turnOffset(rb, 150), turnOffset(rb, 180) + 9)) });
  r = await got(w, r.text, (t) => turnsOf(t).length === 179);
  // a second watcher gets it from the start
  const w2 = await user(mm.port, "mmtest_w2");
  await w2.ask({ t: "watch", match: id }, "watching");
  const two2 = await got(w2, "", (t) => turnsOf(t).length === 179);
  assert.equal(two2.text, r.text);
  assert.equal((await w2.ask({ t: "live" }, "live")).matches[0].watching, 2);
  // the end: the result, then the stored replay
  two.send({ t: "result", match: id, winners: [1] });
  await two.next("result_recorded");
  two.send({ t: "replay_chunk", match: id, offset: 0, data: b64(rb), last: true });
  r = await got(w, r.text);
  assert.equal(r.complete, true);
  assert.deepEqual(turnsOf(r.text), upTo(300));
  assert.ok(r.text.endsWith("end\n"));
  assert.equal((await got(w2, two2.text)).text, r.text);
  await pause(50);
  assert.equal(mm.live.streams.size, 0);
  assert.equal(mm.live.ready.size, 0);
  assert.match((await w.refused({ t: "watch", match: id })).message, /cannot be watched live/);
  for (const c of [b, a, w, w2]) c.close();
  await mm.stop();
});

test("live: a watcher that lost its link goes on where it was; the last one leaving stops the feed", async () => {
  const { mm } = await service();
  const [a, b, w] = [await user(mm.port, "mmtest_a"), await user(mm.port, "mmtest_b"), await user(mm.port, "mmtest_w")];
  const { id } = await playRanked(a, b);
  a.send({ t: "live_ready", match: id });
  await pause(30);
  await w.ask({ t: "watch", match: id }, "watching");
  const want = await a.next("live_want");
  const ra = recording(1, 100, false);
  a.send({ t: "live_feed", match: id, feed: want.feed, data: b64(ra.slice(0, turnOffset(ra, 50) + 9)) });
  const first = await got(w, "", (t) => turnsOf(t).length === 49);
  w.close();
  await a.next("live_stop");
  const again = await login(mm.port, "mmtest_w");
  const back = await again.ask({ t: "watch", match: id, offset: first.text.length }, "watching");
  assert.equal(back.offset, first.text.length);
  const more = await a.next("live_want");
  assert.equal(more.turn, 50);
  a.send({ t: "live_feed", match: id, feed: more.feed, data: b64(ra.slice(turnOffset(ra, 50), turnOffset(ra, 60) + 9)) });
  const r = await got(again, first.text, (t) => turnsOf(t).length === 59);
  assert.equal(r.text, ra.slice(0, turnOffset(ra, 60)));
  // nobody sends the rest: what there is ends the watching, marked as cut short
  mm.live.config.finishSeconds = 0.05;
  a.send({ t: "result", match: id, winners: [1] });
  b.send({ t: "result", match: id, winners: [1] });
  assert.equal((await got(again, r.text)).complete, false);
  for (const c of [a, b, again]) c.close();
  await mm.stop();
});

test("live: another program version, a lobby with a password, a full match and the switch are refused", async () => {
  const { mm } = await service({ live: { maxWatchers: 1 } });
  const [a, b, w, w2] = await Promise.all(["mmtest_a", "mmtest_b", "mmtest_w", "mmtest_x"].map((n) => user(mm.port, n)));
  const { id } = await playRanked(a, b);
  a.send({ t: "live_ready", match: id });
  await pause(30);
  await w.ask({ t: "watch", match: id }, "watching");
  assert.match((await w2.refused({ t: "watch", match: id })).message, /no room/);
  await w.send({ t: "unwatch", match: id });
  mm.matches.get(id).version = "9.9";
  assert.match((await w2.refused({ t: "watch", match: id })).message, /version 9\.9, you have an older one/);
  mm.matches.get(id).version = "", mm.matches.get(id).locked = true;
  assert.match((await w2.refused({ t: "watch", match: id })).message, /cannot be watched/);
  mm.matches.get(id).locked = false, mm.live.config.enabled = false;
  assert.equal((await w2.ask({ t: "live" }, "live")).enabled, false);
  assert.match((await w2.refused({ t: "watch", match: id })).message, /cannot be watched/);
  for (const c of [a, b, w, w2]) c.close();
  await mm.stop();
});

test("live: every player's game is gone and there is no result: the stored replay, or what there is, ends the watching", async () => {
  const { mm } = await service({ live: { graceSeconds: 0.05, abandonSeconds: 0.4 } });
  const [a, b, w] = await Promise.all(["mmtest_a", "mmtest_b", "mmtest_w"].map((n) => user(mm.port, n)));
  const { id } = await playRanked(a, b);
  const ra = recording(1, 40);
  const watch = async () => {
    const me = await login(mm.port, "mmtest_a");
    me.send({ t: "live_ready", match: id });
    await pause(30);
    await w.ask({ t: "watch", match: id }, "watching");
    const want = await me.next("live_want");
    me.send({ t: "live_feed", match: id, feed: want.feed, data: b64(ra.slice(0, turnOffset(ra, 20) + 9)) });
    return { me, r: await got(w, "", (t) => turnsOf(t).length === 19) };
  };
  a.close();
  let { me, r } = await watch();
  me.close();  // back before the time is over: it goes on
  await pause(100);
  me = await login(mm.port, "mmtest_a");
  me.send({ t: "live_ready", match: id });
  const more = await me.next("live_want");
  await pause(500);
  me.send({ t: "live_feed", match: id, feed: more.feed, data: b64(ra.slice(turnOffset(ra, 20), turnOffset(ra, 30) + 9)) });
  r = await got(w, r.text, (t) => turnsOf(t).length === 29);
  me.close();  // for good
  assert.equal((await got(w, r.text)).complete, false);
  ({ me, r } = await watch());
  me.send({ t: "replay_chunk", match: id, offset: 0, data: b64(ra), last: true });
  await pause(50);
  me.close();
  const end = await got(w, r.text);
  assert.equal(end.complete, true);
  assert.equal(end.text, ra);
  for (const c of [b, w]) c.close();
  await mm.stop();
});

test("live: a running tournament match is listed first, with its tournament, and can be watched", async () => {
  const { mm, store } = await service();
  const [staff, a, b, c, d, w] = await Promise.all(["mmtest_to", "mmtest_a", "mmtest_b", "mmtest_c", "mmtest_d", "mmtest_w"].map((n) => user(mm.port, n)));
  store.mod.setRole(staff.auth.player.id, "moderator", "test");
  const cup = (await staff.ask({ t: "tournament_create", name: "Friday Cup", maxPlayers: 2, registrationMinutes: 60, maps: ["test-arena"] }, "tournament")).tournament.id;
  for (const p of [a, b]) await p.ask({ t: "tournament_join", id: cup }, "tournament");
  await staff.ask({ t: "tournament_start", id: cup }, "tournament");
  const { match } = await a.next("match_found");
  for (const p of [a, b]) p.send({ t: "accept", match: match.id });
  await a.next("match_start");
  const other = await playRanked(c, d);   // started later
  a.send({ t: "live_ready", match: match.id });
  c.send({ t: "live_ready", match: other.id });
  await pause(50);
  const { matches } = await w.ask({ t: "live" }, "live");
  assert.deepEqual(matches.map((m) => [m.id, m.tournament?.name]), [[match.id, "Friday Cup"], [other.id, undefined]]);
  const watching = await w.ask({ t: "watch", match: match.id }, "watching");
  assert.equal(watching.info.tournament.name, "Friday Cup");
  const want = await a.next("live_want");
  const r = recording(1, 9, false);
  a.send({ t: "live_feed", match: match.id, feed: want.feed, data: b64(r) });
  assert.deepEqual(turnsOf((await got(w, "", (t) => turnsOf(t).length === 8)).text), upTo(8));
  for (const p of [staff, a, b, c, d, w]) p.close();
  await mm.stop();
});
