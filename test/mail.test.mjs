// The mail sender against a mail service of the test's own on 127.0.0.1: plain (this machine only), STARTTLS, TLS.
// No mail leaves this computer.
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import tls from "node:tls";
import { Mailer, normalEmail } from "../src/mail.mjs";
import { selfSigned } from "./selfsigned.mjs";

// A mail service that takes one message per connection and remembers what it was told.
async function fakeService({ implicitTls = false, starttls = false, pair = null, refuseRcpt = false } = {}) {
  const seen = [];
  const serve = (socket, secure) => {
    const got = { secure, lines: [], auth: null, from: null, to: [], data: null };
    seen.push(got);
    let buffer = "";
    let inData = false;
    const say = (line) => socket.write(`${line}\r\n`);
    const onData = (chunk) => {
      buffer += chunk.toString("utf8");
      for (let i; (i = buffer.indexOf("\r\n")) >= 0;) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            say("250 queued");
          } else got.data += `${line.startsWith("..") ? line.slice(1) : line}\n`;
          continue;
        }
        got.lines.push(line.startsWith("AUTH") ? "AUTH (hidden)" : line);
        if (line.startsWith("EHLO")) {
          socket.write(`250-test.local\r\n${starttls && !got.secure ? "250-STARTTLS\r\n" : ""}250 AUTH PLAIN\r\n`);
        } else if (line === "STARTTLS") {
          say("220 go ahead");
          socket.off("data", onData);
          const upgraded = new tls.TLSSocket(socket, { isServer: true, secureContext: tls.createSecureContext(pair) });
          upgraded.on("error", () => {});
          got.secure = true;
          socket = upgraded;
          socket.on("data", onData);
        } else if (line.startsWith("AUTH PLAIN ")) {
          got.auth = Buffer.from(line.slice(11), "base64").toString().split("\0");
          got.authSecure = got.secure;
          say("235 ok");
        } else if (line.startsWith("MAIL FROM:")) {
          got.from = line.slice(10);
          say("250 ok");
        } else if (line.startsWith("RCPT TO:")) {
          got.to.push(line.slice(8));
          say(refuseRcpt ? "550 no such user someone@example.net" : "250 ok");
        } else if (line === "DATA") {
          inData = true;
          got.data = "";
          say("354 go on");
        } else if (line === "QUIT") socket.end("221 bye\r\n");
        else say("500 what");
      }
    };
    socket.on("data", onData);
    socket.on("error", () => {});
    say("220 test.local ready");
  };
  const server = implicitTls ? tls.createServer(pair, (s) => serve(s, true)) : net.createServer((s) => serve(s, false));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, seen, stop: () => new Promise((resolve) => server.close(resolve)) };
}

test("mail: addresses that could do more than name one mailbox are refused", () => {
  assert.equal(normalEmail("  Player.One+swgb@example.com "), "Player.One+swgb@example.com");
  for (const bad of ["", "nobody", "a@b", "a b@example.com", "a@example.com\r\nBcc: x@example.com", "a@example.com,b@example.com", "<a@example.com>", "a@exa mple.com",
    "a@-example.com", "ä@example.com", `${"a".repeat(65)}@example.com`, `a@${"b".repeat(250)}.com`, null, undefined, "a@example.com>\r\nRCPT TO:<x@example.com"])
    assert.equal(normalEmail(bad), "", String(bad));
  assert.throws(() => new Mailer({ host: "mail.example.com", security: "none", from: "a@example.com" }), /this machine only/);
  assert.throws(() => new Mailer({ host: "127.0.0.1", security: "none", user: "u", from: "a@example.com" }), /without encryption/);
  assert.throws(() => new Mailer({ host: "127.0.0.1", security: "ssl", from: "a@example.com" }), /"tls", "starttls" or "none"/);
  assert.throws(() => new Mailer({ host: "127.0.0.1", from: "nobody" }), /email address/);
});

test("mail: a message is handed over whole, to one recipient, with our own headers", async () => {
  const service = await fakeService();
  const mailer = new Mailer({ host: "127.0.0.1", port: service.port, security: "none", from: "accounts@example.com", name: "SWGB Remastered" });
  await mailer.send({ to: "player@example.net", subject: "Reset the password\r\nBcc: evil@example.org", text: "Hello,\n.a line that starts with a dot\n\nGrüße\nhttps://account.example.com/reset?t=abc" });
  const got = service.seen[0];
  assert.equal(got.from, "<accounts@example.com>");
  assert.deepEqual(got.to, ["<player@example.net>"]);
  assert.equal(got.auth, null);
  const [head, ...body] = got.data.split("\n\n");
  assert.match(head, /^From: "SWGB Remastered" <accounts@example\.com>\nTo: <player@example\.net>\nSubject: Reset the password\?\?Bcc: evil@example\.org\nDate: .* \+0000\nMessage-ID: <[0-9a-f]{32}@example\.com>\n/);
  assert.ok(!/^Bcc:/m.test(head));  // the line break in the subject made no header
  assert.match(head, /Content-Type: text\/plain; charset=utf-8/);
  assert.equal(body.join("\n\n"), "Hello,\n.a line that starts with a dot\n\nGrüße\nhttps://account.example.com/reset?t=abc\n");
  await assert.rejects(mailer.send({ to: "a@example.com\r\nRCPT TO:<x@example.com>", subject: "x", text: "x" }), /not an email address/);
  assert.equal(service.seen.length, 1);
  await service.stop();
  // a refusal by the service is an error whose words do not repeat what the service said (it may name an address)
  const strict = await fakeService({ refuseRcpt: true });
  const refused = new Mailer({ host: "127.0.0.1", port: strict.port, security: "none", from: "accounts@example.com" });
  await assert.rejects(refused.send({ to: "player@example.net", subject: "x", text: "x" }), (error) => /refused \(550\)/.test(error.message) && !error.message.includes("someone@"));
  await strict.stop();
  // a service that keeps talking, a byte at a time, never lets a silence run out: the whole message has its own time
  const drip = net.createServer((socket) => {
    const timer = setInterval(() => socket.write("2"), 40);
    socket.on("close", () => clearInterval(timer)).on("error", () => {});
  });
  await new Promise((resolve) => drip.listen(0, "127.0.0.1", resolve));
  const slow = new Mailer({ host: "127.0.0.1", port: drip.address().port, security: "none", from: "a@example.com", timeoutMs: 200, deadlineMs: 400 });
  const began = Date.now();
  await assert.rejects(slow.send({ to: "p@example.net", subject: "x", text: "x" }), /took too long|closed|mail/);
  assert.ok(Date.now() - began < 2000);
  await new Promise((resolve) => drip.close(resolve));
  // nobody there
  await assert.rejects(new Mailer({ host: "127.0.0.1", port: strict.port, security: "none", from: "a@example.com", timeoutMs: 500 }).send({ to: "p@example.net", subject: "x", text: "x" }), /mail|closed/);
});

test("mail: STARTTLS and TLS: the password goes only over an encrypted, verified connection", async () => {
  const pair = selfSigned({ names: ["localhost"] });
  const trust = { ca: pair.cert, servername: "localhost" };
  const options = { host: "127.0.0.1", user: "accounts", password: "test-only-mail-pw", from: "accounts@example.com" };
  const message = { to: "player@example.net", subject: "Hello", text: "Hi" };
  // STARTTLS
  const upgrade = await fakeService({ starttls: true, pair });
  await new Mailer({ ...options, port: upgrade.port, security: "starttls", tlsOptions: trust }).send(message);
  assert.deepEqual(upgrade.seen[0].auth, ["", "accounts", "test-only-mail-pw"]);
  assert.equal(upgrade.seen[0].authSecure, true);
  assert.deepEqual(upgrade.seen[0].lines.slice(0, 4), ["EHLO localhost", "STARTTLS", "EHLO localhost", "AUTH (hidden)"]);
  assert.match(upgrade.seen[0].data, /Subject: Hello/);
  // a certificate nobody vouches for: nothing is sent, least of all the password
  await assert.rejects(new Mailer({ ...options, port: upgrade.port, security: "starttls", tlsOptions: { servername: "localhost" } }).send(message));
  assert.equal(upgrade.seen[1].auth, null);
  assert.equal(upgrade.seen[1].data, null);
  await upgrade.stop();
  // a service that does not offer STARTTLS: we stop, and do not go on in the clear
  const plain = await fakeService();
  await assert.rejects(new Mailer({ ...options, port: plain.port, security: "starttls", tlsOptions: trust }).send(message), /offers no STARTTLS/);
  assert.equal(plain.seen[0].auth, null);
  assert.equal(plain.seen[0].from, null);
  await plain.stop();
  // TLS from the first byte
  const direct = await fakeService({ implicitTls: true, pair });
  await new Mailer({ ...options, port: direct.port, security: "tls", tlsOptions: trust }).send(message);
  assert.deepEqual(direct.seen[0].auth, ["", "accounts", "test-only-mail-pw"]);
  assert.deepEqual(direct.seen[0].to, ["<player@example.net>"]);
  await assert.rejects(new Mailer({ ...options, port: direct.port, security: "tls", tlsOptions: { servername: "localhost" } }).send(message));
  await direct.stop();
});
