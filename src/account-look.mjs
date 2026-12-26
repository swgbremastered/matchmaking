// The look of the account pages: the website's own (its colours, display font, header and menu), so that the pages
// read as a part of it although they live at an address of their own. Nothing is loaded from anywhere else: the two
// font files and the icon are served by the account listener itself.
import { readFileSync } from "node:fs";
import { esc } from "./web-util.mjs";

const asset = (file) => readFileSync(new URL(`./assets/${file}`, import.meta.url));

// path -> [content type, bytes]
export const ASSETS = new Map([
  ["/fonts/rajdhani-600.woff2", ["font/woff2", asset("fonts/rajdhani-600.woff2")]],
  ["/fonts/rajdhani-700.woff2", ["font/woff2", asset("fonts/rajdhani-700.woff2")]],
  ["/favicon.svg", ["image/svg+xml", asset("favicon.svg")]]
]);

// The website's menu, shown when account.siteUrl says where the website is: the same entries in the same order as
// in the website's own pages (its *.html, <nav class="menu">), where "Account" leads here. null: this page's place.
export const SITE_MENU = Object.freeze([["Overview", "/"], ["Features", "/features"], ["Guide", "/guide"], ["FAQ", "/faq"], ["Ladder", "/ladder"],
  ["Art", "/remastered-art"], ["Account", null], ["Download", "/download"]]);

// The numbers are the website's (its styles.css: flat panels, square corners, the buttons it shares with the launcher
// and the game). When the website's look changes, change them here too.
const STYLE = `@font-face{font-family:Rajdhani;font-weight:600;font-display:swap;src:url(/fonts/rajdhani-600.woff2) format("woff2")}
@font-face{font-family:Rajdhani;font-weight:700;font-display:swap;src:url(/fonts/rajdhani-700.woff2) format("woff2")}
:root{color-scheme:dark;--corner:2px;--bg:#090e18;--card:#101926;--line:#263750;--line-hi:#3c5478;--ink:#eef3fb;--muted:#9eb0c9;--accent:#ffbe5b;--bad:#ff9a9a;
--btn-main:#f0b352;--btn-main-hover:#ffc870;--btn-main-down:#d1963a;--btn-main-ink:#0f1520;--btn:#131e2e;--btn-hover:#1b3148;--btn-down:#0a1420;--btn-edge:#58728e;
--btn-ink:#e8f0f8;--btn-light:#68d6fa;--display:Rajdhani,Eurostile,"Bank Gothic",system-ui,sans-serif}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;background:radial-gradient(ellipse at top,#142335,transparent 55rem),#080e16;color:var(--ink);
font:1rem/1.65 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;-webkit-font-smoothing:antialiased}
.wrap{width:min(72rem,calc(100% - 3rem));margin-inline:auto}
h1,h2{font-family:var(--display);letter-spacing:.06em;text-transform:uppercase;line-height:1.15;margin:0 0 .65em;font-weight:700}
h1{font-size:1.9rem}h2{font-size:1.25rem}
p{margin:.5em 0}a{color:var(--accent);text-underline-offset:.2em}
.site-header{background:#090f18;border-bottom:1px solid #354153}
.header-inner{display:flex;align-items:center;justify-content:space-between;gap:1rem;min-height:4.8rem}
.brand{font:italic 900 1.75rem/1 "Arial Black",system-ui,sans-serif;letter-spacing:-.055em;color:#eff3fa;text-decoration:none}.brand span{color:var(--accent)}
.menu{display:flex;align-items:center;flex-wrap:wrap;gap:clamp(.85rem,2.3vw,2.4rem)}
.menu a,.tabs a{font:700 1rem/1.2 var(--display);letter-spacing:.065em;text-transform:uppercase;text-decoration:none;color:#b9c7d8;padding-block:.8rem;border-bottom:2px solid transparent}
.menu a:hover,.menu a[aria-current],.tabs a:hover,.tabs a[aria-current]{color:#fff;border-color:var(--accent)}
.menu .menu-download{border-radius:var(--corner);padding:.6rem 1.1rem;border:1px solid #a88349;color:#ffcb74}
.menu .menu-download:hover{color:#111822;background:var(--accent)}
.tabs{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:.4rem 1.5rem;margin-top:.6rem;border-bottom:1px solid var(--line)}
.tabs nav{display:flex;flex-wrap:wrap;gap:.2rem 1.7rem}.tabs a{font-size:.95rem;margin-bottom:-1px}
.who{display:flex;align-items:center;gap:.8rem;color:var(--muted);margin:0}.who b{color:var(--ink);font-weight:600}
main{flex:1;padding:1.6rem 0 3rem}
section,.login{border:1px solid var(--line);background:var(--card);border-radius:var(--corner);padding:1.35rem 1.25rem;margin-bottom:1rem}
section{overflow-x:auto}section>:last-child,.login>:last-child{margin-bottom:0}
.login{max-width:27rem;margin:7vh auto 0;padding:1.8rem 1.6rem}.login form{display:grid;gap:.9rem;margin:.8rem 0}.login button{width:100%}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:.55rem .6rem;border-top:1px solid var(--line);vertical-align:middle}
th{font:700 .85rem/1.2 var(--display);letter-spacing:.08em;text-transform:uppercase;color:var(--muted);border-top:0}
.muted{color:var(--muted)}.bad{color:var(--bad)}.bad:empty{display:none}
.note{border-color:#a88349}.note.bad{border-color:#a04a4a}
label{font:600 .95rem/1.3 var(--display);letter-spacing:.05em;text-transform:uppercase;color:#c9d6e8}
input,select{font:1rem/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;letter-spacing:normal;text-transform:none;padding:.55rem .7rem;margin-top:.25rem;
border:1px solid var(--line);border-radius:var(--corner);background:var(--bg);color:#fff;max-width:100%}
label input{width:100%}input:focus{outline:2px solid var(--accent);outline-offset:2px}
button{cursor:pointer;font:700 1rem/1.2 var(--display);letter-spacing:.08em;text-transform:uppercase;padding:.65rem 1.2rem;border:0;border-radius:var(--corner);
background:var(--btn-main);color:var(--btn-main-ink)}
button:hover{background:var(--btn-main-hover)}button:active{background:var(--btn-main-down)}
button:focus-visible,a:focus-visible{outline:2px solid var(--btn-light);outline-offset:3px}
.who button,td button{background:var(--btn);box-shadow:inset 0 0 0 1px var(--btn-edge);color:var(--btn-ink);padding:.45rem .85rem;font-size:.9rem}
.who button:hover,td button:hover{background:var(--btn-hover)}.who button:active,td button:active{background:var(--btn-down)}
form.inline{display:inline-flex;flex-wrap:wrap;align-items:center;gap:.5rem;margin:.15rem 0}form.inline input{margin-top:0}
form.stack{display:grid;gap:.9rem;max-width:24rem}
code.codes{display:block;white-space:pre;font:1.05rem/1.8 ui-monospace,Consolas,monospace}code.key{font:1.1rem/1.6 ui-monospace,Consolas,monospace;letter-spacing:.08em}
ol{padding-left:1.3rem}li{margin:.4rem 0}
.site-footer{border-top:1px solid var(--line);background:#0b131f;color:var(--muted);font-size:.9rem;padding:1rem 0}.site-footer a{color:var(--muted)}
.prose{max-width:48rem}.prose h2{margin-top:1.4em}.prose li{margin:.3rem 0}
@media (max-width:56rem){.header-inner{display:block;padding:.95rem 0 .5rem}.menu{margin-top:.8rem;gap:.3rem 1rem}.menu a{font-size:.95rem}}`;

// One page. `tabs` is the row under the header (the account's own menu), `siteUrl` where the website is.
export function accountPage(title, body, { siteName = "", siteUrl = "", tabs = "" } = {}) {
  const brand = siteName === "SWGB Remastered" ? "SWGB<span>:R</span>" : esc(siteName);
  const here = `<a href="/" aria-current="page">Account</a>`;
  const menu = siteUrl ? SITE_MENU.map(([label, path]) => (path === null ? here : `<a href="${esc(siteUrl + path)}"${label === "Download" ? ' class="menu-download"' : ""}>${label}</a>`)).join("") : here;
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="theme-color" content="#0c111c"><title>${esc(title)}</title><link rel="icon" type="image/svg+xml" href="/favicon.svg"><style>${STYLE}</style></head>
<body><header class="site-header"><div class="wrap header-inner"><a class="brand" href="${esc(siteUrl || "/")}" aria-label="${esc(siteName)} home">${brand}</a>
<nav class="menu" aria-label="Main navigation">${menu}</nav></div></header>
${tabs ? `<div class="wrap tabs">${tabs}</div>` : ""}<main class="wrap">${body}</main>
<footer class="site-footer"><div class="wrap">${esc(siteName)} account: the account you play online with. <a href="/privacy">Privacy</a></div></footer></body></html>`;
}
