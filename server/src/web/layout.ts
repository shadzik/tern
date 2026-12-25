import type { MenuItem, Notice } from '../extension.js';
import { COLORS, logo, signInArt } from './brand.js';
import { html, raw, type Raw } from './html.js';
import { LANGUAGES, type Lang, type Translation } from './i18n/index.js';

const STYLE = `
:root{--bg:#eef3f6;--card:#fff;--ink:#14202b;--muted:#53646f;--line:#d6e0e7;--sea:#12627d;--sea-dark:#0d4b60;--ok:#17623f;--warn:#7a4800;--bad:#a32015;color-scheme:light}
*{box-sizing:border-box}[hidden]{display:none!important}
body{margin:0;min-height:100vh;display:flex;flex-direction:column;font:16px/1.55 "Avenir Next","Segoe UI Variable Text","Segoe UI",system-ui,Roboto,"Helvetica Neue",sans-serif;background:var(--bg);color:var(--ink)}
a{color:var(--sea);text-underline-offset:3px}a:hover{color:var(--sea-dark)}
:focus-visible{outline:3px solid #1f86a8;outline-offset:2px}
header{background:var(--ink);color:#fff}
header .bar{max-width:1120px;margin:0 auto;padding:14px 24px;display:flex;justify-content:space-between;align-items:center;gap:16px}
header form{margin:0}header .who{display:flex;gap:14px;align-items:center;min-width:0;font-size:14px;color:#c3d0d9}
header .who .me{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}header .who a{color:#fff;font-weight:600;text-decoration:none}header .who a:hover,header .who a[aria-current]{text-decoration:underline}header .who .btn{background:#fff;border-color:#fff;color:var(--ink)}header .who .btn:hover{background:#dcf0f6;border-color:#dcf0f6;text-decoration:none}
header button{background:transparent;border-color:#51636f;color:#fff;padding:5px 13px;font-size:14px}header button:hover{background:#24343f;border-color:#7f95a4}
.menu{display:flex;flex-wrap:wrap;gap:6px 22px;margin:0 auto 0 10px;font-size:15px}.menu a{color:#c3d0d9;text-decoration:none}.menu a:hover,.menu a[aria-current]{color:#fff;text-decoration:underline}
footer{width:100%;max-width:1120px;margin:auto auto 0;padding:0 24px 28px}.bottom{display:flex;flex-wrap:wrap;justify-content:space-between;gap:10px 32px;font-size:14px}.bottom nav{display:flex;flex-wrap:wrap;gap:6px 18px}.bottom a{color:var(--muted)}.bottom strong,.bottom a[aria-current]{color:var(--ink)}.split .bottom{margin-top:28px}
svg{display:block}.brand{display:block;border-radius:4px}
main{width:100%;max-width:1120px;margin:0 auto;padding:32px 24px 64px}
h1{font-size:30px;line-height:1.2;letter-spacing:-.015em;font-weight:700;margin:0 0 20px;overflow-wrap:anywhere}
h2{font-size:19px;line-height:1.3;letter-spacing:-.005em;font-weight:700;margin:32px 0 12px}
section:first-child>h2,aside h2:first-child{margin-top:0}
p{margin:0 0 12px}.card>:last-child,.flash>:last-child{margin-bottom:0}
.columns{display:grid;grid-template-columns:minmax(0,1fr) 340px;gap:40px;align-items:start}
aside h2{font-size:16px;margin:26px 0 10px}aside .card{padding:16px}aside table{font-size:15px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px 22px;margin:0 0 14px}
.muted{color:var(--muted)}.small{font-size:14px}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;overflow-wrap:anywhere}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.spacer{flex:1}.row form{margin:0}.row.end{justify-content:flex-end;flex-wrap:nowrap;gap:8px}td.fit{width:1%;white-space:nowrap}td:first-child:last-child{text-align:left}
button,.btn{display:inline-block;font:inherit;font-weight:600;line-height:1.4;white-space:nowrap;padding:9px 18px;border-radius:9px;border:1px solid var(--sea);background:var(--sea);color:#fff;text-decoration:none;cursor:pointer;transition:background-color .15s,border-color .15s}
button:hover,.btn:hover{background:var(--sea-dark);border-color:var(--sea-dark);color:#fff}
button.secondary,.btn.secondary{background:var(--card);border-color:#b9c8d2;color:var(--ink)}button.secondary:hover,.btn.secondary:hover{background:var(--bg);border-color:#8fa4b1;color:var(--ink)}
button.danger{background:var(--bad);border-color:var(--bad)}button.danger:hover{background:#7c170e;border-color:#7c170e}
button.slim,.btn.slim{padding:5px 13px;font-size:14px}.row:not(.end)>.btn{white-space:normal}
input[type=email],input[type=password],input[type=text],input[type=url],input[type=date],input[type=time],input[type=datetime-local],select,textarea{font:inherit;padding:10px 12px;border:1px solid #b9c8d2;border-radius:9px;width:100%;background:#fff;color:var(--ink)}
select{appearance:none;padding-right:40px;background:#fff url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='8' fill='none' stroke='%2353646f' stroke-width='2'%3E%3Cpath d='M1 1.5l5 5 5-5'/%3E%3C/svg%3E") no-repeat right 14px center}select+p{margin-top:8px}
input[type=file]{font:inherit;width:100%;padding:16px;border:1px dashed #8fa4b1;border-radius:9px;background:var(--bg);color:var(--ink)}::file-selector-button{font:inherit;font-weight:600;margin-right:14px;padding:7px 16px;border:1px solid #b9c8d2;border-radius:9px;background:var(--card);color:var(--ink);cursor:pointer}
textarea{display:block;line-height:1.5;resize:vertical;min-height:64px}[aria-invalid]{border-color:var(--bad)!important;box-shadow:0 0 0 1px var(--bad)}.wrong{color:var(--bad);font-weight:600;font-size:15px;margin:0 0 6px}.help{margin:6px 0 0}
.when{display:grid;grid-template-columns:repeat(2,minmax(0,220px));gap:0 16px}.when input{min-height:46px}.fields>h2+label{margin-top:0}
label{display:block;margin:16px 0 6px;font-weight:600}
input.code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:20px;letter-spacing:.12em}
.scan{display:grid;grid-template-columns:auto minmax(0,1fr);gap:24px;align-items:start}.scan svg{border:1px solid var(--line);border-radius:10px}.scan .mono{font-size:15px;margin:0}
.codes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px 40px;margin:0;padding:0;list-style:none;font:600 19px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
label.check{display:flex;gap:10px;align-items:flex-start;margin:0 0 10px;font-weight:600}label.check input{width:18px;height:18px;margin:3px 0 0;flex:none;accent-color:var(--sea)}.fields :not(.check)+.check{margin-top:16px}
.pill{display:inline-block;padding:2px 11px;border-radius:99px;font-size:13px;font-weight:600;white-space:nowrap;color:var(--muted);background:#e6edf2}
.pill.ok{color:var(--ok);background:#dff2e7}.pill.warn{color:var(--warn);background:#fdeecb}.pill.bad{color:var(--bad);background:#fde3df}
.flash{padding:12px 16px;border-radius:10px;margin:0 0 20px;background:#dcf0f6;color:#0b3f52}.flash.error{background:#fde3df;color:#7c170e}.flash a{color:inherit;font-weight:600}.card .flash{margin:16px 0 0}
.posts{list-style:none;margin:0 0 14px;padding:0;background:var(--card);border:1px solid var(--line);border-radius:14px}
.posts li{display:grid;grid-template-columns:52px minmax(0,1fr) auto;gap:14px;align-items:center;padding:12px 16px}.posts li+li{border-top:1px solid var(--line)}
.posts .name{font-weight:600;color:var(--ink);text-decoration:none;overflow-wrap:anywhere}.posts .name:hover{text-decoration:underline}.posts .small{display:block}
.thumb{width:52px;height:64px;border-radius:8px;background:#dbe6ec;color:var(--sea);display:flex;align-items:center;justify-content:center;overflow:hidden}.thumb img{width:100%;height:100%;object-fit:cover}
.waiting>h2{display:flex;gap:10px;align-items:center}.waiting .count{background:#cf3222;color:#fff;border-radius:99px;min-width:26px;padding:2px 8px;font-size:14px;line-height:22px;text-align:center}
.waiting .posts{border-color:#e9b4ac}
.start{display:grid;grid-template-columns:auto minmax(0,1fr);gap:28px;align-items:center;padding:32px}.start h2{margin:0 0 8px;font-size:22px}
.crumb{display:flex;flex-wrap:wrap;gap:4px 18px;margin:0 0 10px;font-size:14px}
.headline{display:flex;justify-content:space-between;align-items:baseline;gap:16px;margin:32px 0 12px}.headline h2{margin:0}section:first-child>.headline{margin-top:0}
.month{display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:12px 24px;margin:0 0 20px}.month h1{margin:0}
.days,.weekdays{display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:1px}.weekdays{padding:0 1px 6px;font-size:14px;font-weight:600;color:var(--muted)}.weekdays span{padding-left:10px}
.days{list-style:none;margin:0 0 14px;padding:0;background:var(--line);border:1px solid var(--line);border-radius:14px;overflow:hidden}.days>li{position:relative;min-height:108px;padding:8px;background:var(--card)}.days>.out{background:#f5f8fa}
.days time{display:block;font-size:14px;font-weight:600;margin:0 0 6px 2px}.days .out time{color:var(--muted)}.days .long{position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%)}.days [aria-current] .short{display:inline-block;min-width:26px;margin:-3px 0 -2px -6px;border-radius:99px;background:var(--sea);color:#fff;line-height:26px;text-align:center}
.days ul{list-style:none;margin:0;padding:0;display:grid;grid-template-columns:minmax(0,1fr);gap:6px}.entry{display:block;padding:6px 8px;border-left:4px solid #8fa4b1;border-radius:7px;background:var(--bg);color:var(--ink);font-size:13px;line-height:1.35;text-decoration:none}.entry:hover{background:#dfe9ee;color:var(--ink)}.entry:hover .name{text-decoration:underline}
.entry span{display:block;overflow-wrap:anywhere;hyphens:auto}.entry .name{font-weight:600;margin:2px 0;hyphens:manual;display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:3;overflow:hidden}.entry .state{color:var(--muted);font-weight:600}
.entry.ok{border-color:#2b8a5b}.entry.ok .state{color:var(--ok)}.entry.warn{border-color:#d99a1f}.entry.warn .state{color:var(--warn)}.entry.bad{border-color:#cf3222}.entry.bad .state{color:var(--bad)}
.review{display:grid;grid-template-columns:minmax(0,340px) minmax(0,1fr);gap:28px}.review.plain{grid-template-columns:minmax(0,1fr)}
.review h2{margin:0 0 14px}.caption{white-space:pre-wrap;overflow-wrap:anywhere;background:var(--bg);border-radius:10px;padding:14px 16px;margin:0 0 12px}
.sequence h2{margin:0 0 8px}.frames{list-style:none;margin:18px 0 0;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(min(130px,100%),1fr));gap:18px 16px}.frames li{margin:0;min-width:0;overflow-wrap:anywhere}.frames strong{display:block;margin:0 0 6px}.media.frame img,.media.frame video{width:100%;aspect-ratio:9/16;max-height:none;object-fit:contain}
.media{display:flex;gap:10px;flex-wrap:wrap;align-content:flex-start}.media img,.media video{max-height:560px;max-width:100%;border-radius:10px;background:var(--ink)}.media.many{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:start}.media.cover img{max-height:230px}
.actions{position:sticky;bottom:16px;display:flex;gap:12px;align-items:center;flex-wrap:wrap;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px 18px;box-shadow:0 8px 28px rgba(20,32,43,.14)}.actions form{margin:0}
.times{display:grid;grid-template-columns:fit-content(60%) minmax(0,1fr);gap:8px 20px;margin:0}.times dt{color:var(--muted)}.times dd{margin:0;font-weight:600;overflow-wrap:anywhere}
.account+.account{margin-top:14px;padding-top:14px;border-top:1px solid var(--line)}
details+details{margin-top:12px;padding-top:12px;border-top:1px solid var(--line)}summary{font-weight:600;cursor:pointer}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:8px 8px 8px 0;border-bottom:1px solid var(--line);vertical-align:middle;overflow-wrap:anywhere}tr:last-child td{border-bottom:0}th{font-size:14px;color:var(--muted);font-weight:600}td:last-child,th:last-child{padding-right:0;text-align:right}td form{margin:0}
.wide header{background:var(--sea)}.wide main{max-width:none;padding:0}
.center main{max-width:560px;flex:1;display:flex;flex-direction:column;justify-content:center}.center .card{padding:32px}.center h1{font-size:25px;margin:18px 0 14px}
.split{display:grid;grid-template-columns:minmax(0,1.15fr) minmax(0,1fr);min-height:100vh}
.sea{position:relative;overflow:hidden;background:var(--sea);color:#fff;padding:40px 48px;display:flex;flex-direction:column;justify-content:space-between}
.sea>*{position:relative}.sea .art{position:absolute;top:0;left:0;width:100%;height:100%}.sea p{margin:0;max-width:17ch;font-size:34px;line-height:1.18;font-weight:700;letter-spacing:-.02em}
.route{fill:none;stroke:#fff;stroke-opacity:.5;stroke-width:4;stroke-linecap:round;stroke-dasharray:0 15}
.split main{max-width:440px;margin:auto;padding:40px 32px}.split main h1{margin-bottom:8px}.split main button{width:100%;margin:22px 0 18px;padding:11px 18px}
@media (prefers-reduced-motion:no-preference){.bird{animation:glide 1.4s cubic-bezier(.2,.7,.2,1) both}@keyframes glide{from{transform:translate(-60px,18px)}}}
@media (max-width:900px){.columns{grid-template-columns:minmax(0,1fr);gap:8px}aside h2:first-child{margin-top:26px}.weekdays,.days>li,.days .short{display:none}.days{display:block;background:none;border:0;border-radius:0;overflow:visible}.days>.has:not(.out){display:block;min-height:0;margin:0 0 12px;padding:14px;border:1px solid var(--line);border-radius:14px}.days time{margin:0 0 10px;font-size:16px}.days .long{position:static;width:auto;height:auto;clip-path:none}.days [aria-current] .long{color:var(--sea)}.entry{font-size:15px;padding:10px 12px}}
@media (max-width:760px){header .who .me{display:none}.row.end{flex-direction:column;align-items:stretch}.scan{grid-template-columns:minmax(0,1fr);gap:16px}.codes{gap:10px 16px;font-size:17px}.row.end button{width:100%}main{padding:24px 16px 48px}footer{padding:0 16px 24px}header .bar{padding:12px 16px}header .bar.two{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px 16px}.two .who{justify-content:flex-end}.two .menu{order:1;grid-column:1/-1;margin:0}header .bar.visitor{grid-template-columns:auto minmax(0,1fr) auto}.visitor .menu{grid-column:1/3}.visitor .who{display:contents}.visitor .who a{grid-area:2/3;justify-self:end;font-size:15px}.visitor .who .btn{grid-area:1/2/2/4;font-size:14px}h1{font-size:25px}.actions{padding:10px 12px;gap:8px;bottom:10px}.actions button,.actions .btn{padding:9px 13px;font-size:15px}.actions>a:not(.btn){display:none}.review{grid-template-columns:minmax(0,1fr)}.media img,.media video{max-height:440px}
.split{grid-template-columns:minmax(0,1fr);grid-template-rows:240px auto}.sea{padding:22px 20px}.sea p{font-size:22px;max-width:12ch}.sea .art{left:auto;right:-44px;top:18px;width:320px}.split main{margin:0 auto;width:100%;padding:28px 20px 40px}
.posts li{grid-template-columns:44px minmax(0,1fr);gap:12px;padding:12px}.thumb{width:44px;height:55px;align-self:start;margin-top:3px}.posts .end{grid-column:2}.start{grid-template-columns:minmax(0,1fr);gap:18px;padding:24px 20px}.card{padding:18px 16px}.center .card{padding:24px 20px}}
`;

export interface LayoutOptions {
  translation: Translation;
  /** The address of this page, to come back to after switching the language. */
  here: string;
  /** Where the logo leads. */
  home: string;
  /** The same page in each language, if each one has an address of its own. */
  addresses?: Record<Lang, string>;
  /** For search engines and other websites: a description, for example. */
  head?: Raw;
  title: string;
  body: Raw;
  userEmail?: string;
  csrf?: string;
  /** Links in the header, next to the logo. */
  menu?: MenuItem[];
  /** What a page adds to its own header, after everything else in it. Only decoration, since the links are in `menu`. */
  bar?: Raw;
  /** Links at the bottom, next to the languages. */
  footer?: MenuItem[];
  /** Lines from extensions, above everything else. */
  notices?: Notice[];
  flash?: { kind: 'info' | 'error'; text: string };
  /**
   * 'center' is for a single question or message, 'signin' has the picture next to the form. 'once' is for what cannot be
   * shown again: it has no links at the bottom, because they would lead away from it. 'wide' leaves the whole width to the
   * page, below a header that belongs to it.
   */
  look?: 'page' | 'center' | 'signin' | 'once' | 'wide';
}

export function layout(o: LayoutOptions): string {
  const { t, lang } = o.translation;
  const languages = html`<nav class="languages" aria-label="${t.language}">${(Object.keys(LANGUAGES) as Lang[]).map((l) =>
    l === lang
      ? html`<strong lang="${l}" aria-current="true">${LANGUAGES[l]}</strong>`
      : html`<a href="/language/${l}?next=${encodeURIComponent(o.addresses?.[l] ?? o.here)}" lang="${l}" hreflang="${l}" rel="nofollow">${LANGUAGES[l]}</a>`,
  )}</nav>`;
  const path = o.here.split('?')[0];
  const links = (items: MenuItem[]) => items.map((m) => html`<a href="${m.href}"${m.href === path ? raw(' aria-current="page"') : ''}>${m.label}</a>`);
  const start = (o.menu ?? []).filter((m) => !m.end);
  const end = (o.menu ?? []).filter((m) => m.end);
  const menu = start.length ? html`<nav class="menu" aria-label="${t.menu}">${links(start)}</nav>` : '';
  const bottom = html`<div class="bottom">${languages}${o.footer?.length ? html`<nav class="links" aria-label="${t.aboutService}">${links(o.footer)}</nav>` : ''}</div>`;
  const notices = (o.notices ?? []).map((n) => html`<div class="flash ${n.kind === 'error' ? 'error' : ''}">${n.text}${n.link ? html` <a href="${n.link.href}">${n.link.label}</a>` : ''}</div>`);
  const main = html`<main>${notices}${o.flash ? html`<div class="flash ${o.flash.kind === 'error' ? 'error' : ''}" role="status">${o.flash.text}</div>` : ''}${o.body}${o.look === 'signin' ? bottom : ''}</main>`;
  const page =
    o.look === 'signin'
      ? html`<body><div class="split"><div class="sea">${signInArt()}<div><a class="brand" href="${o.home}">${logo(44, 'dark')}</a></div><p>${t.tagline}</p></div>${main}</div></body>`
      : html`<body class="${o.look === 'center' || o.look === 'wide' ? o.look : ''}"><header><div class="bar${menu ? (end.length ? ' two visitor' : ' two') : ''}"><a class="brand" href="${o.home}">${logo(34, 'dark')}</a>${menu}
${o.userEmail
    ? html`<div class="who"><span class="me">${o.userEmail}</span><a href="/account"${path === '/account' ? raw(' aria-current="page"') : ''}>${t.account.menu}</a><form method="post" action="/logout"><input type="hidden" name="_csrf" value="${o.csrf}"><button type="submit">${t.signOut}</button></form></div>`
    : end.length ? html`<div class="who">${end.map((m) => html`<a${m.end === 'button' ? raw(' class="btn slim"') : ''} href="${m.href}">${m.label}</a>`)}</div>` : ''}${o.bar ?? ''}</div></header>${main}${o.look === 'once' ? '' : html`<footer>${bottom}</footer>`}</body>`;
  return html`<!doctype html>
<html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="same-origin"><meta name="theme-color" content="${o.look === 'signin' || o.look === 'wide' ? COLORS.sea : COLORS.ink}"><title>${o.title} · Tern</title>${o.head ?? ''}
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" href="/icon.svg" type="image/svg+xml"><link rel="apple-touch-icon" href="/apple-touch-icon.png">
<style>${raw(STYLE)}</style></head>
${page}</html>`.value;
}
