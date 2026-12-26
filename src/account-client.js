// The account pages' one script (served as /account.js): passkeys need the browser's own API, which a plain form
// cannot reach. It only carries bytes between the browser's passkey prompt and the server; every check is the
// server's. A button with data-passkey="sign-in" or "register" starts it; data-csrf is the page's form token and
// data-next where a sign-in should lead.
(() => {
  "use strict";

  const encode = (buffer) => {
    let text = "";
    for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
    return btoa(text).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  };
  const decode = (text) => {
    const raw = atob(String(text).replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
    return bytes;
  };

  const say = (text) => {
    const note = document.getElementById("passkey-note");
    if (note) note.textContent = text;
  };

  async function post(path, csrf, body) {
    const res = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf": csrf },
      body: JSON.stringify(body || {}) });
    let answer = {};
    try {
      answer = await res.json();
    } catch (error) { /* an answer without a body */ }
    if (!res.ok) throw new Error(answer.error || "That did not work.");
    return answer;
  }

  const withIds = (list) => (list || []).map((c) => Object.assign({}, c, { id: decode(c.id) }));

  async function register(button) {
    const csrf = button.dataset.csrf;
    const options = await post("/passkeys/register/options", csrf);
    options.challenge = decode(options.challenge);
    options.user = Object.assign({}, options.user, { id: decode(options.user.id) });
    options.excludeCredentials = withIds(options.excludeCredentials);
    const made = await navigator.credentials.create({ publicKey: options });
    const name = document.getElementById("passkey-name");
    const answer = await post("/passkeys/register/verify", csrf, { name: name ? name.value : "", response: {
      id: made.id, rawId: encode(made.rawId), type: made.type, clientExtensionResults: made.getClientExtensionResults(),
      authenticatorAttachment: made.authenticatorAttachment || undefined,
      response: { clientDataJSON: encode(made.response.clientDataJSON), attestationObject: encode(made.response.attestationObject),
        transports: made.response.getTransports ? made.response.getTransports() : [] } } });
    location.assign(answer.next);
  }

  async function signIn(button) {
    const csrf = button.dataset.csrf;
    const options = await post("/passkeys/sign-in/options", csrf);
    options.challenge = decode(options.challenge);
    options.allowCredentials = withIds(options.allowCredentials);
    const used = await navigator.credentials.get({ publicKey: options });
    const answer = await post("/passkeys/sign-in/verify", csrf, { next: button.dataset.next || "", response: {
      id: used.id, rawId: encode(used.rawId), type: used.type, clientExtensionResults: used.getClientExtensionResults(),
      authenticatorAttachment: used.authenticatorAttachment || undefined,
      response: { clientDataJSON: encode(used.response.clientDataJSON), authenticatorData: encode(used.response.authenticatorData),
        signature: encode(used.response.signature), userHandle: used.response.userHandle ? encode(used.response.userHandle) : undefined } } });
    location.assign(answer.next);
  }

  for (const button of document.querySelectorAll("[data-passkey]")) {
    if (!window.PublicKeyCredential || !navigator.credentials) {
      button.disabled = true;
      say("This browser has no passkeys.");
      continue;
    }
    button.addEventListener("click", (event) => {
      event.preventDefault();
      button.disabled = true;
      say("");
      (button.dataset.passkey === "register" ? register(button) : signIn(button)).catch((error) => {
        button.disabled = false;
        // the browser's own refusals (cancelled, timed out, no passkey here) come as NotAllowedError
        say(error && error.name === "NotAllowedError" ? "No passkey was used. Try again, or use another way." : (error && error.message) || "That did not work.");
      });
    });
  }
})();
