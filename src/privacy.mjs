// The privacy page of the account pages: what the service keeps about a player, why, for how long, and what the
// player can do about it. A DRAFT until the person who runs the service has read it (and, best, someone who knows
// the law): the page says so itself until account.privacyDraft is set to false. It describes what this program does;
// when the program changes what it keeps, change this page with it.
import { esc } from "./web-util.mjs";

export function privacyBody(config, mailOn) {
  const site = esc(config.siteName);
  const operator = config.operator ? esc(config.operator) : "<b>[who runs this service: not filled in yet]</b>";
  const contact = config.contact ? esc(config.contact) : "<b>[how to reach them: not filled in yet]</b>";
  const days = Number(config.backupDays);
  return `<section class="prose">${config.privacyDraft ? '<p class="bad"><b>Draft.</b> This page has not been checked yet by the people who run the service. It describes what the software does.</p>' : ""}
<h1>Privacy</h1>
<p>${site} online play is run by ${operator}. Questions about your data, and requests you cannot do yourself on these pages, go to ${contact}.</p>

<h2>What is kept, and why</h2>
<ul>
<li><b>Your account</b>: the name you chose, when it was made, and your password as a salted hash (the password itself is never stored). Needed to let you sign in.</li>
<li><b>Your games</b>: the matches you played, their results, your ratings and season records, entries in tournaments, and replays you uploaded. This is the ladder: it is shown to other players and on the public pages under your account name.</li>
<li><b>Friends and messages</b>: your friends list and the direct messages you sent and received, so that they can be delivered and read again. Lobby, party and tournament chat is passed on and kept only while the lobby, party or tournament lasts.</li>
<li><b>Sign-ins</b>: for each browser and each game that is signed in: when, from which network address, and which browser or game version. So that you can see and end them, and to keep others out.</li>
<li><b>Two-step sign-in</b>, if you switch it on: an authenticator app's setup key (stored encrypted), your passkeys' public keys and the names you gave them, and recovery codes as hashes.</li>
${mailOn ? "<li><b>An email address</b>, only if you give one: used to reset a lost password and to tell you about changes to your account's security. Nothing else is sent to it and nobody else sees it.</li>" : ""}
<li><b>Your last network address</b> (IP address), and addresses in the sign-in lists above: to limit wrong password tries and to enforce bans.</li>
<li><b>Moderation</b>: reports you filed or that were filed about you, and bans or mutes on your account with their reasons, so that the rules can be enforced fairly.</li>
<li><b>Server logs</b>: technical records of requests and sign-ins (account name, network address, time). Used to find faults and abuse; the people who run the service decide how long they are kept.</li>
</ul>
<p>The account pages use cookies only to keep you signed in and to protect forms. There is no advertising, no tracking and no analytics, and nothing is loaded from other sites.</p>

<h2>Who sees it</h2>
<ul>
<li>Other players and visitors see your account name, ratings and match history.</li>
<li>The service's moderators and administrators see reports, bans and, where needed to enforce them, network addresses.</li>
<li>If the service posts results or notices to its Discord server, those posts carry account names and stay there under Discord's own terms.</li>
<li>${mailOn ? "The mail service that delivers our messages sees the address and the message. " : ""}Nothing is sold or given to anyone else.</li>
</ul>

<h2>How long</h2>
<ul>
<li>As long as the account exists. Sign-ins end by themselves when they run out; the service may remove old replays after a time it sets.</li>
<li>Backups of the database are kept for ${days} days, then deleted. Something you delete today is gone from the backups after that time.</li>
</ul>

<h2>What you can do</h2>
<ul>
<li><b>See and download</b> what is kept about your account: <a href="/data">Your data</a>. Not in the file: your password (it is not stored), and what others recorded about you (reports by other players, the moderators' log); ask for those at the address above.</li>
<li><b>Correct</b>: change your password${mailOn ? ", your email address" : ""} and your sign-in methods on these pages.</li>
<li><b>Delete</b> the account: <a href="/delete">Delete the account</a>. Removed at once: ratings and season records, friends, messages, the email address, passkeys, sign-ins, replays you uploaded. The games you played stay in the other players' histories with "Deleted player" and a number in place of your name (the same number for all your games, so they can still be told from another deleted player's). Also kept without your name: your place in a tournament that is running, and reports you filed about other players. In the moderators' records your name is replaced where it is recorded as a name and in what was recorded about you; a note a moderator wrote about someone else is not searched for it. The name stays reserved for 90 days, kept as a hash and not as the name, and is then free. What other players wrote to each other stays theirs.</li>
<li>If the account is <b>banned</b> when it is deleted, the ban, the reserved name and the last network address are kept until the ban ends (the address for 90 days at most), so that deleting is no way around a ban. A ban on a network address stays until it is lifted.</li>
<li>For anything else (an objection, a question, a request you cannot do here), write to ${contact}.</li>
</ul>
</section>`;
}
