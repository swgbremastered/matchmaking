// Watching a running match. A player's game records the match as it goes (the replay it uploads at the end); while
// somebody watches, the service asks one player's game (the feeder) for that recording as it grows and passes it on, and
// the watcher's own game plays it. A watcher is no peer of the game: it cannot slow it, and nothing it sends reaches it.
//
//   player's game:  live_ready {match}                        it can send its recording (at the start, and after a resume)
//                   <- live_want {match, feed, turn, delay}    send it from the start of that turn (0: the whole file), only
//                                                             what is older than `delay` seconds; <- live_stop {match}
//                   live_feed {match, feed, data (base64)}     the next bytes, for the live_want with that number
//   watcher:        live                                       -> live {enabled, delay, matches: [...]}
//                   watch {match, offset?}                     -> watching {match, delay, info}, then watch_data {match,
//                                                             offset, data, last, complete}; offset: go on after a lost link
//                   unwatch {match}
//
// The recording is text and its "u <turn> <1 at a turn's start> ..." lines count turns that are the same for every
// player, so when the feeder leaves, another player's game goes on from the last whole turn. When the match is over the
// stored replay supplies the rest at once.
const CHUNK = 24 * 1024;               // raw bytes per watch_data (base64 keeps a line under maxLineBytes)
const BACKLOG = 256 * 1024;            // bytes waiting in a watcher's socket before it gets more
const FEED_MAX = 40 * 1024;            // raw bytes in one live_feed

// The start of the recording's last turn in `text` (its line's offset and number), or null.
export function lastTurn(text) {
  for (let at = text.length; (at = text.lastIndexOf("\nu ", at - 1)) >= 0;) {
    const m = /^\nu (\d+) 1 /.exec(text.slice(at, at + 24));
    if (m) return { offset: at + 1, turn: Number(m[1]) };
    if (at === 0) break;
  }
  return null;
}
// Where turn `turn` starts in a whole recording (-1: it has no such turn).
export function turnOffset(text, turn) {
  if (turn <= 0) return 0;
  const at = text.indexOf(`\nu ${turn} 1 `);
  return at < 0 ? -1 : at + 1;
}

export class Live {
  constructor({ mm, config = {} }) {
    this.mm = mm;
    this.config = { enabled: true, delaySeconds: 120, maxBytes: 32 * 1024 * 1024, maxWatchers: 50, finishSeconds: 30, graceSeconds: 3, abandonSeconds: 180, ...config };
    this.ready = new Map();     // matchId -> Set of playerIds whose game can send
    this.streams = new Map();   // matchId -> stream (made by its first watcher)
  }

  open(match) {
    return this.config.enabled && match?.state === "playing" && !match.locked && Boolean(this.ready.get(match.id)?.size);
  }

  info(match) {
    return {
      id: match.id, kind: match.kind, ranked: match.ranked, queue: match.queueId, map: match.map.name, startedAt: match.startedAt,
      tournament: match.tournament ?? undefined, version: match.version || undefined, watching: this.streams.get(match.id)?.watchers.size ?? 0,
      players: [...match.participants.map((p) => ({ name: p.name, slot: p.slot, team: p.team, rating: p.shown ?? p.rating, civ: p.civ ?? "" })),
        ...(match.ai ?? []).map((a) => ({ name: a.name, slot: a.slot, team: a.team, rating: null, civ: a.civ, ai: true }))]
    };
  }

  list() {
    return [...this.mm.matches.values()].filter((m) => this.open(m)).map((m) => this.info(m))
      .sort((a, b) => Boolean(b.tournament) - Boolean(a.tournament) || b.watching - a.watching || b.startedAt - a.startedAt).slice(0, 100);
  }

  handle(conn, m) {
    switch (m.t) {
      case "live":
        this.mm.requirePlayer(conn);
        this.mm.send(conn, { t: "live", now: Date.now(), enabled: this.config.enabled, delay: this.config.delaySeconds, matches: this.list() });
        return true;
      case "live_ready": {
        const { match, me } = this.mm.matchOf(conn, m.match);
        if (!this.config.enabled || match.state !== "playing") return true;
        if (!this.ready.has(match.id)) this.ready.set(match.id, new Set());
        this.ready.get(match.id).add(me.playerId);
        this.feed(match.id);
        return true;
      }
      case "live_feed": this.take(conn, m); return true;
      case "watch": this.watch(conn, m); return true;
      case "unwatch": this.leave(String(m.match ?? ""), conn); return true;
      default: return false;
    }
  }

  watch(conn, m) {
    const player = this.mm.requirePlayer(conn);
    const id = String(m.match ?? "");
    const match = this.mm.matches.get(id);
    let s = this.streams.get(id);
    if (match ? !this.open(match) && !(s && this.config.enabled && !match.locked) : !s) throw new Error("that game cannot be watched live");
    if (this.mm.activeMatch(player.id)) throw new Error("finish your own game first");
    if ((match ?? s).version !== (conn.version ?? "")) throw new Error(`that game is played with version ${(match ?? s).version || "unknown"}, you have ${conn.version || "an older one"}`);
    if (s && !s.watchers.has(conn) && s.watchers.size >= this.config.maxWatchers) throw new Error("that game has no room for more watchers");
    if (!s) {
      s = { id, version: match.version, info: null, chunks: [], size: 0, tail: "", turn: 0, feeder: null, feed: 0, watchers: new Map(), over: false, done: false, complete: false, timer: null };
      this.streams.set(id, s);
    }
    for (const other of this.streams.values()) if (other !== s) this.leave(other.id, conn);  // one game at a time
    const offset = Number.isSafeInteger(m.offset) && m.offset >= 0 && m.offset <= s.size ? m.offset : 0;
    s.watchers.set(conn, { offset, waiting: false });
    if (match) s.info = this.info(match);
    this.mm.send(conn, { t: "watching", match: id, delay: this.config.delaySeconds, offset, info: s.info });
    this.mm.log.event?.("info", "watch", { match: id, player: player.name, watchers: s.watchers.size });
    this.feed(id);
    this.pump(s, conn);
  }

  leave(id, conn) {
    const s = this.streams.get(id);
    if (!s || !s.watchers.delete(conn) || s.watchers.size) return;
    if (s.feeder !== null) this.mm.sendTo(s.feeder, { t: "live_stop", match: id });
    s.feeder = null;                  // the next watcher's request goes on from the turn we have
    s.tail = "";
    if (s.over) this.drop(s);
  }

  drop(s) {
    clearTimeout(s.timer);
    this.streams.delete(s.id);
  }

  // Asks a player's game for the recording, when it is watched and nobody sends it.
  feed(id) {
    const s = this.streams.get(id);
    const match = this.mm.matches.get(id);
    if (!s || !match || s.done || s.over || s.feeder !== null || !s.watchers.size) return;
    const ready = this.ready.get(id) ?? new Set();
    const p = match.participants.find((x) => ready.has(x.playerId) && !match.gone.has(x.playerId) && !match.reports.has(x.slot) && this.mm.online.has(x.playerId));
    if (!p) {                         // until one comes back (live_ready), the match ends, or it stays like this
      this.settle(s, this.mm.store.replay(id) ? this.config.graceSeconds : this.config.abandonSeconds);
      return;
    }
    clearTimeout(s.timer);
    s.feeder = p.playerId;
    s.tail = "", s.feed += 1;
    this.mm.sendTo(p.playerId, { t: "live_want", match: id, feed: s.feed, turn: s.turn, delay: this.config.delaySeconds });
  }

  take(conn, m) {
    const player = this.mm.requirePlayer(conn);
    const s = this.streams.get(String(m.match ?? ""));
    if (!s || s.done || s.over || s.feeder !== player.id || m.feed !== s.feed) return;
    const data = Buffer.from(String(m.data ?? ""), "base64");
    if (data.length > FEED_MAX) throw new Error("that is too much at once");
    s.tail += data.toString("latin1");
    const last = lastTurn(s.tail);    // only whole turns go out: another feeder can then go on from here
    if (!last || last.offset === 0) {
      if (s.size + s.tail.length > this.config.maxBytes) this.finish(s, false);
      return;
    }
    const whole = s.tail.slice(0, last.offset);
    s.tail = s.tail.slice(last.offset);
    s.turn = last.turn;
    this.append(s, Buffer.from(whole, "latin1"));
  }

  append(s, data) {
    if (s.size + data.length > this.config.maxBytes) return this.finish(s, false);
    if (data.length) s.chunks.push(data), s.size += data.length;
    for (const conn of s.watchers.keys()) this.pump(s, conn);
    return undefined;
  }

  bytes(s) {
    if (s.chunks.length > 1) s.chunks = [Buffer.concat(s.chunks)];
    return s.chunks[0] ?? Buffer.alloc(0);
  }

  pump(s, conn) {
    const w = s.watchers.get(conn);
    if (!w || w.waiting) return;
    if (conn.socket.destroyed) return void this.leave(s.id, conn);
    const data = this.bytes(s);
    while (w.offset < data.length || (s.done && !w.told)) {
      if (conn.socket.writableLength > BACKLOG) {
        w.waiting = true;
        conn.socket.once("drain", () => { w.waiting = false; this.pump(s, conn); });
        return;
      }
      const part = data.subarray(w.offset, w.offset + CHUNK);
      const last = s.done && w.offset + part.length >= data.length;
      this.mm.send(conn, { t: "watch_data", match: s.id, offset: w.offset, data: part.toString("base64"), last, complete: last ? s.complete : undefined });
      w.offset += part.length;
      if (last) w.told = true;
    }
    if (w.told) this.leave(s.id, conn);
  }

  finish(s, complete) {
    if (s.done) return;
    clearTimeout(s.timer);
    s.done = true, s.complete = complete, s.over = true;
    if (s.feeder !== null) this.mm.sendTo(s.feeder, { t: "live_stop", match: s.id });
    s.feeder = null, s.tail = "";
    for (const conn of [...s.watchers.keys()]) this.pump(s, conn);
    if (!s.watchers.size) this.drop(s);
  }

  // The stored replay has the rest of a match that is over.
  finishFrom(s, data) {
    const text = data.toString("latin1");
    const at = turnOffset(text, s.turn);
    if (at < 0) return false;
    this.append(s, Buffer.from(text.slice(at), "latin1"));
    this.finish(s, true);
    return true;
  }

  // ---- what the match does -----------------------------------------------------------------------------------------
  onClose(conn) {
    for (const s of [...this.streams.values()]) this.leave(s.id, conn);
  }
  onPlayerGone(match, playerId) {     // disconnected, or its game ended or was left
    this.ready.get(match.id)?.delete(playerId);
    const s = this.streams.get(match.id);
    if (!s || s.feeder !== playerId) return;
    s.feeder = null;
    this.feed(match.id);
  }
  onResolved(match) {
    this.ready.delete(match.id);
    const s = this.streams.get(match.id);
    if (!s || s.done) return;
    s.over = true, s.feeder = null, s.tail = "";
    if (!s.watchers.size) return void this.drop(s);
    this.settle(s, this.mm.store.replay(match.id) ? this.config.graceSeconds : this.config.finishSeconds);
  }
  onReplay(id) {
    const s = this.streams.get(id);
    if (s && !s.done && (s.over || s.feeder === null)) this.settle(s, this.config.graceSeconds);
  }
  // After a moment for the other players' replays (one who left early has a shorter one): the longest, or what there is.
  settle(s, seconds) {
    clearTimeout(s.timer);
    s.timer = setTimeout(() => {
      if (s.done || (!s.over && s.feeder !== null)) return;
      const kept = this.mm.store.replay(s.id);
      if (!kept || !this.finishFrom(s, Buffer.from(kept.data))) this.finish(s, false);
    }, seconds * 1000);
    s.timer.unref?.();
  }
  stop() {
    for (const s of this.streams.values()) clearTimeout(s.timer);
    this.streams.clear();
  }
}
