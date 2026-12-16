/** Escaped HTML templating. Interpolated values are escaped unless wrapped with raw(). */
export class Raw {
  constructor(readonly value: string) {}
  toString(): string {
    return this.value;
  }
}

export function raw(s: string): Raw {
  return new Raw(s);
}

export function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function render(v: unknown): string {
  if (v instanceof Raw) return v.value;
  if (Array.isArray(v)) return v.map(render).join('');
  if (v === null || v === undefined || v === false) return '';
  return esc(v);
}

export function html(strings: TemplateStringsArray, ...values: unknown[]): Raw {
  let out = strings[0] ?? '';
  for (let i = 0; i < values.length; i++) out += render(values[i]) + (strings[i + 1] ?? '');
  return new Raw(out);
}

const STYLE = `
:root{--bg:#f6f5f2;--card:#fff;--ink:#1d1d1f;--muted:#66666e;--line:#e3e1dc;--accent:#155e75;--ok:#166534;--warn:#92400e;--bad:#991b1b}
*{box-sizing:border-box}body{margin:0;font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:var(--bg);color:var(--ink)}
header{display:flex;justify-content:space-between;align-items:center;padding:14px 24px;border-bottom:1px solid var(--line);background:var(--card)}
header .brand{font-weight:700;letter-spacing:.02em;color:var(--ink);text-decoration:none}header form{margin:0}
main{max-width:880px;margin:0 auto;padding:24px}
h1{font-size:22px;margin:0 0 16px}h2{font-size:17px;margin:28px 0 10px}
.card{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px 18px;margin:0 0 14px}
.muted{color:var(--muted)}.small{font-size:13px}.mono{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;word-break:break-all}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}.spacer{flex:1}
button,.btn{display:inline-block;font:inherit;padding:7px 14px;border-radius:7px;border:1px solid var(--accent);background:var(--accent);color:#fff;text-decoration:none;cursor:pointer}
button.secondary,.btn.secondary{background:transparent;color:var(--accent)}button.danger{background:var(--bad);border-color:var(--bad)}
input[type=email],input[type=password],select{font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:7px;width:100%;max-width:360px;background:#fff}
label{display:block;margin:10px 0 4px;font-weight:600}
.pill{display:inline-block;padding:1px 9px;border-radius:99px;font-size:12px;border:1px solid var(--line)}
.pill.ok{color:var(--ok);border-color:#bbf7d0;background:#f0fdf4}.pill.warn{color:var(--warn);border-color:#fde68a;background:#fffbeb}.pill.bad{color:var(--bad);border-color:#fecaca;background:#fef2f2}
.flash{padding:10px 14px;border-radius:8px;margin:0 0 16px;background:#ecfeff;border:1px solid #a5f3fc}.flash.error{background:#fef2f2;border-color:#fecaca}
.caption{white-space:pre-wrap;background:#fafaf9;border:1px solid var(--line);border-radius:8px;padding:10px 12px}
.media{display:flex;gap:8px;flex-wrap:wrap;margin:10px 0}.media img,.media video{max-height:320px;max-width:100%;border-radius:8px;border:1px solid var(--line);background:#000}
table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}th{font-size:13px;color:var(--muted);font-weight:600}
`;

export function layout(o: { title: string; body: Raw; userEmail?: string; csrf?: string; flash?: { kind: 'info' | 'error'; text: string } }): string {
  return html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="same-origin"><title>${o.title} · Tern</title><style>${raw(STYLE)}</style></head>
<body><header><a class="brand" href="/app">Tern</a>
${o.userEmail
    ? html`<div class="row small"><span class="muted">${o.userEmail}</span><form method="post" action="/logout"><input type="hidden" name="_csrf" value="${o.csrf}"><button class="secondary" type="submit">Sign out</button></form></div>`
    : ''}
</header><main>${o.flash ? html`<div class="flash ${o.flash.kind === 'error' ? 'error' : ''}">${o.flash.text}</div>` : ''}${o.body}</main></body></html>`.value;
}
