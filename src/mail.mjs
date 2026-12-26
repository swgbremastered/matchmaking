// Sending mail: a small SMTP client (RFC 5321) of our own, for the few plain-text messages the account pages send
// (confirm an address, reset a password, a notice of a change). It talks to one mail service, set in the config, over
// TLS from the start ("tls", port 465) or after STARTTLS ("starttls", port 587). "none" (no encryption) is for a mail
// service on this same machine only, and never sends a password.
import net from "node:net";
import tls from "node:tls";
import { randomBytes } from "node:crypto";

// An address we will write to: one mailbox, plain ASCII, nothing that could add a header or a second recipient.
export function normalEmail(text) {
  const a = String(text ?? "").trim();
  if (a.length > 254 || !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(a)) return "";
  return a;
}

const LOCAL = new Set(["localhost", "127.0.0.1", "::1"]);

export class Mailer {
  // from: the sender's address; name: the name shown with it. tlsOptions: for tests (a certificate of their own).
  constructor({ host, port = 587, security = "starttls", user = "", password = "", from, name = "", timeoutMs = 15_000, deadlineMs = 60_000, tlsOptions = {} }) {
    if (!["tls", "starttls", "none"].includes(security)) throw new Error('mail security is "tls", "starttls" or "none"');
    if (security === "none" && !LOCAL.has(host)) throw new Error('mail security "none" is for a mail service on this machine only');
    if (security === "none" && user) throw new Error("no mail password is sent without encryption");
    if (!normalEmail(from)) throw new Error("mail from is an email address");
    Object.assign(this, { host, port, security, user, password, from, name: String(name).replace(/[^A-Za-z0-9 ._-]/g, ""), timeoutMs, deadlineMs, tlsOptions });
  }

  // The message as it goes over the wire: our own headers only, the text as UTF-8.
  compose({ to, subject, text }) {
    const lines = [
      `From: ${this.name ? `"${this.name}" ` : ""}<${this.from}>`, `To: <${to}>`, `Subject: ${String(subject).replace(/[^\x20-\x7e]/g, "?")}`,
      `Date: ${new Date().toUTCString().replace("GMT", "+0000")}`, `Message-ID: <${randomBytes(16).toString("hex")}@${this.from.split("@")[1]}>`,
      "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: 8bit", "Auto-Submitted: auto-generated", "",
      ...String(text).split(/\r?\n/)
    ];
    return `${lines.map((l) => (l.startsWith(".") ? `.${l}` : l)).join("\r\n")}\r\n.\r\n`;
  }

  async send({ to, subject, text }) {
    const rcpt = normalEmail(to);
    if (!rcpt) throw new Error("not an email address");
    let socket = this.security === "tls"
      ? tls.connect({ host: this.host, port: this.port, servername: net.isIP(this.host) ? undefined : this.host, ...this.tlsOptions })
      : net.connect({ host: this.host, port: this.port });
    const raw = socket;
    let talk = dialogue(socket, this.timeoutMs);
    // timeoutMs is for one silence; deadlineMs for the whole message, however slowly the service keeps talking
    const deadline = setTimeout(() => {
      socket.destroy(new Error("the mail service took too long"));
      raw.destroy();
    }, this.deadlineMs);
    try {
      await talk.expect(220);
      let hello = await talk.ask("EHLO localhost", 250);
      if (this.security === "starttls") {
        if (!/^STARTTLS$/im.test(hello)) throw new Error("the mail service offers no STARTTLS");  // never go on in the clear
        await talk.ask("STARTTLS", 220);
        talk.end();
        socket = tls.connect({ socket, servername: net.isIP(this.host) ? undefined : this.host, ...this.tlsOptions });
        talk = dialogue(socket, this.timeoutMs);
        await talk.secured();
        hello = await talk.ask("EHLO localhost", 250);
      } else if (this.security === "tls") await talk.secured();
      if (this.user) await talk.ask(`AUTH PLAIN ${Buffer.from(`\0${this.user}\0${this.password}`).toString("base64")}`, 235);
      await talk.ask(`MAIL FROM:<${this.from}>`, 250);
      await talk.ask(`RCPT TO:<${rcpt}>`, 250);
      await talk.ask("DATA", 354);
      await talk.ask(this.compose({ to: rcpt, subject, text }).slice(0, -2), 250);
      talk.say("QUIT");
    } finally {
      clearTimeout(deadline);
      talk.end();
      socket.destroy();
      raw.destroy();
    }
  }
}

// Lines to the service and its answers (an answer may run over several lines: "250-..." then "250 ...").
function dialogue(socket, timeoutMs) {
  let buffer = "";
  let waiting = null;
  let failed = null;
  let handshake = null;  // the one waiting for TLS to stand
  let secure = false;    // it stands (the handshake is over; getProtocol() answers before that)
  socket.once("secureConnect", () => {
    secure = true;
    handshake?.();
    handshake = null;
  });
  const fail = (error) => {
    failed ??= error;
    waiting?.reject(failed);
    waiting = null;
    handshake?.(failed);
    handshake = null;
  };
  const feed = () => {
    const lines = buffer.split("\r\n");
    const last = lines.findIndex((l) => /^\d{3}(?: |$)/.test(l));
    if (last < 0 || last === lines.length - 1 || !waiting) return;
    const answer = lines.slice(0, last + 1);
    buffer = lines.slice(last + 1).join("\r\n");
    const { resolve } = waiting;
    waiting = null;
    resolve({ code: Number(answer[last].slice(0, 3)), text: answer.map((l) => l.slice(4)).join("\n") });
  };
  const onData = (chunk) => {
    buffer += chunk.toString("latin1");
    if (buffer.length > 64 * 1024) return fail(new Error("the mail service said too much"));
    feed();
  };
  const onError = (error) => fail(new Error(`mail: ${error.code ?? error.message}`));
  const onClose = () => fail(new Error("the mail service closed the connection"));
  socket.on("data", onData).on("error", onError).on("close", onClose);
  socket.setTimeout(timeoutMs, () => fail(new Error("the mail service did not answer in time")));
  const answer = () => new Promise((resolve, reject) => {
    if (failed) return reject(failed);
    waiting = { resolve, reject };
    feed();
  });
  const expect = async (code) => {
    const a = await answer();
    if (a.code !== code) throw new Error(`the mail service refused (${a.code})`);  // its words may hold an address: not passed on
    return a.text;
  };
  return {
    expect,
    say: (line) => socket.write(`${line}\r\n`),
    ask: (line, code) => {
      socket.write(`${line}\r\n`);
      return expect(code);
    },
    // TLS stands and the service's certificate was accepted; a silence, an error or a close ends the wait too
    secured: () => new Promise((resolve, reject) => {
      const done = (error) => {
        if (error) reject(error);
        else if (socket.authorized) resolve();
        else reject(new Error("the mail service's certificate was not accepted"));
      };
      if (failed) return reject(failed);
      if (secure) return done();
      handshake = done;
    }),
    end: () => {
      socket.off("data", onData).off("error", onError).off("close", onClose);
      socket.setTimeout(0);
      socket.on("error", () => {});
    }
  };
}
