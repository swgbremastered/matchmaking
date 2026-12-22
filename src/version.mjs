// The game program's version, as the client says it in `hello` (for example "0.2.1+3668357b"). Two versions can compute
// different games from the same commands, so only equal strings play together: the queue pairs them, a lobby takes only
// its creator's. A client that says none (from before it could, or with its own check switched off) has the version "",
// which is compared like any other: such clients play with each other and with nobody else.
export const VERSION_MAX = 40;

// Printable ASCII only: the string goes into messages and the log.
export const versionOf = (value) => (typeof value === "string" ? value.replace(/[^\x20-\x7e]/g, "").trim().slice(0, VERSION_MAX) : "");

const named = (version) => version || "an older one";

// Short, the reason first: the game shows it in one line.
export const sameVersionText = (who, theirs, mine) => `different versions: ${who} has ${named(theirs)}, you have ${named(mine)}`;
