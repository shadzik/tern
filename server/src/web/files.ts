import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { MEDIA_IN_USE, deleteFiles, storageOf } from '../media/library.js';
import { getWorkspace, type Role } from '../repo.js';
import { html, raw, type Raw } from './html.js';
import { tr } from './i18n/index.js';
import { csrfField, errorPage, flashFrom, form, page } from './page.js';
import { currentSession, requireCsrf, requireLogin } from './session.js';

const PER_PAGE = 50;

interface File {
  id: string;
  filename: string;
  kind: 'image' | 'video';
  bytes: number;
  created_at: number;
  in_use: number;
}

/** The media library: what is in it, how big it is, and deleting what nobody needs any more. `membership` answers visitors who are not in a workspace. */
export function filePages(r: Router, ctx: AppContext, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  const { db } = ctx;

  const files = (wsId: string, more: string, ...params: Array<string | number>): File[] =>
    db.all<File & Record<string, any>>(`SELECT m.id, m.filename, m.kind, m.byte_size AS bytes, m.created_at, ${MEDIA_IN_USE} AS in_use FROM media m WHERE m.workspace_id = ? AND m.status = 'ready' ${more}`, wsId, ...params);

  /** The files that somebody ticked: one is sent as text, several as a list. */
  const picked = (wsId: string, value: unknown): File[] => {
    const ids = (Array.isArray(value) ? value : [value]).filter((id): id is string => typeof id === 'string').slice(0, PER_PAGE);
    return files(wsId, 'AND m.id IN (SELECT value FROM json_each(?)) ORDER BY m.created_at DESC, m.id', JSON.stringify(ids));
  };

  /** A file with its picture. `more` stands below its name. */
  const show = (wsId: string, f: File, more: Raw): Raw => {
    const rec = ctx.media.get(wsId, f.id)!;
    const url = ctx.media.signedUrl(rec, 3600);
    return html`<a class="thumb" href="${url}" tabindex="-1" aria-hidden="true">${
      f.kind === 'image' ? html`<img src="${url}" alt="" loading="lazy">` : html`<svg width="24" height="24" viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>`
    }</a><div><a class="name" href="${url}">${f.filename}</a>${more}</div>`;
  };

  r.get('/app/w/:ws/files', requireLogin, (req, res) => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    const { t: all, number, size, day } = tr(res);
    const t = all.files;
    const isOwner = role === 'owner';
    const storage = storageOf(db, wsId);
    const bySize = req.query['sort'] === 'size';
    const pages = Math.max(1, Math.ceil(storage.files / PER_PAGE));
    const current = Math.min(pages, Math.max(1, Math.trunc(Number(req.query['page'])) || 1));
    const shown = files(wsId, `ORDER BY ${bySize ? 'm.byte_size DESC' : 'm.created_at DESC'}, m.id LIMIT ? OFFSET ?`, PER_PAGE, (current - 1) * PER_PAGE);

    const address = (sorted: boolean, at = 1) => `/app/w/${wsId}/files${sorted || at > 1 ? `?${new URLSearchParams({ ...(sorted ? { sort: 'size' } : {}), ...(at > 1 ? { page: String(at) } : {}) })}` : ''}`;
    const sort = (label: string, sorted: boolean) => (sorted === bySize ? html`<strong aria-current="true">${label}</strong>` : html`<a href="${address(sorted)}">${label}</a>`);
    const row = (f: File) => html`<li style="grid-template-columns:${isOwner ? 'auto ' : ''}52px minmax(0,1fr)">${
      isOwner ? html`<input type="checkbox" name="file" value="${f.id}" aria-label="${t.select(f.filename)}" style="width:20px;height:20px;margin:0;accent-color:var(--sea)"${f.in_use ? raw(' disabled') : ''}>` : ''
    }${show(wsId, f, html`<span class="small muted">${size(f.bytes)}, ${t.added(day(f.created_at))}</span>${f.in_use ? html`<span class="small">${t.inUse}</span>` : ''}`)}</li>`;
    page(
      res,
      t.title,
      html`<div style="max-width:760px"><p class="crumb"><a href="/app/w/${wsId}">${getWorkspace(db, wsId)!.name}</a></p><h1>${t.title}</h1>
      ${storage.files === 0
        ? html`<div class="card muted">${t.none}</div>`
        : html`<p class="row"><span>${t.summary(number(storage.files), size(storage.bytes))}</span><span class="spacer"></span><span class="small">${sort(t.newest, false)}</span><span class="small">${sort(t.largest, true)}</span></p>
          ${isOwner
            ? html`<form method="get" action="/app/w/${wsId}/files/delete"><ul class="posts">${shown.map(row)}</ul><button class="secondary" type="submit">${t.remove.select}</button></form>`
            : html`<ul class="posts">${shown.map(row)}</ul>`}
          ${pages > 1
            ? html`<nav class="row" style="margin-top:20px" aria-label="${t.pages}">${current > 1 ? html`<a class="btn secondary slim" href="${address(bySize, current - 1)}">${t.back}</a>` : ''}<span class="small muted">${t.pageOf(number(current), number(pages))}</span>${
                current < pages ? html`<a class="btn secondary slim" href="${address(bySize, current + 1)}">${t.next}</a>` : ''
              }</nav>`
            : ''}`}</div>`,
      200,
      flashFrom(req, res),
    );
  });

  /** The workspace, if this person is one of its owners. Undefined after an answer that says why not. */
  const asOwner = (req: Request, res: Response): string | undefined => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (role === 'owner') return wsId;
    const { t } = tr(res);
    if (role) errorPage(res, 403, t.error.notAllowed, t.files.ownersOnly, { href: `/app/w/${wsId}/files`, label: t.files.title });
    return undefined;
  };

  r.get('/app/w/:ws/files/delete', requireLogin, (req, res) => {
    const wsId = asOwner(req, res);
    if (!wsId) return;
    const { t: all, size } = tr(res);
    const t = all.files.remove;
    const chosen = picked(wsId, req.query['file']);
    const [stay, go] = [chosen.filter((f) => f.in_use), chosen.filter((f) => !f.in_use)];
    const items = (list: File[]) => html`<ul class="posts">${list.map((f) => html`<li style="grid-template-columns:52px minmax(0,1fr)">${show(wsId, f, html`<span class="small muted">${size(f.bytes)}</span>`)}</li>`)}</ul>`;
    page(
      res,
      t.title,
      html`<div style="max-width:680px"><p class="crumb"><a href="/app/w/${wsId}/files">${all.files.title}</a></p><h1>${t.title}</h1>
      ${go.length > 0 ? html`<p>${t.text}</p>${items(go)}` : html`<div class="card">${stay.length > 0 ? t.allInUse : t.nothing}</div>`}
      ${stay.length > 0 && go.length > 0 ? html`<h2>${t.stay}</h2>${items(stay)}` : ''}
      <form method="post" action="/app/w/${wsId}/files/delete">${csrfField(currentSession(res)!)}${go.map((f) => html`<input type="hidden" name="file" value="${f.id}">`)}
        <div class="row" style="margin-top:20px">${go.length > 0 ? html`<button class="danger" type="submit">${t.now}</button>` : ''}<a href="/app/w/${wsId}/files">${all.account.cancel}</a></div></form></div>`,
    );
  });

  r.post('/app/w/:ws/files/delete', form, requireLogin, requireCsrf(ctx), async (req, res) => {
    const wsId = asOwner(req, res);
    if (!wsId) return;
    const chosen = picked(wsId, req.body?.file);
    const deleted = await deleteFiles(ctx, wsId, chosen.map((f) => f.id), currentSession(res)!.user.id);
    // Somebody may have planned a post with one of them in the meantime.
    res.redirect(303, `/app/w/${wsId}/files${deleted.length < chosen.length ? '?msg=files_kept' : deleted.length > 0 ? '?msg=files_deleted' : ''}`);
  });
}
