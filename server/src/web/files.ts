import type { Request, Response, Router } from 'express';
import type { AppContext } from '../context.js';
import { MEDIA_IN_USE, deleteFiles, endsOfFiles, fileRule, keepFiles, storageOf } from '../media/library.js';
import { MEDIA_LIMITS, MediaError } from '../media/store.js';
import { PlanError } from '../plans/common.js';
import { getRole, getWorkspace, type Role } from '../repo.js';
import { html, raw, type Raw } from './html.js';
import { tr } from './i18n/index.js';
import type { LayoutOptions } from './layout.js';
import { MultipartError, boundaryOf, multipart } from './multipart.js';
import { csrfField, errorPage, flashFrom, form, page, whyNot } from './page.js';
import { currentSession, isOwnForm, requireCsrf, requireLogin } from './session.js';

const PER_PAGE = 50;
const DAY = 86_400_000;
/** For one form. Apache refuses more than 1 GiB unless somebody changed it. */
const MAX_FORM = MEDIA_LIMITS.videoMaxBytes;
/** How many forms with files one person can send at the same time. */
const MAX_AT_ONCE = 3;

interface File {
  id: string;
  filename: string;
  kind: 'image' | 'video';
  bytes: number;
  created_at: number;
  made_with_ai: number;
  keep: number;
  in_use: number;
}

/** The media library: what is in it, how big it is, and deleting what nobody needs any more. `membership` answers visitors who are not in a workspace. */
export function filePages(r: Router, ctx: AppContext, membership: (req: Request, res: Response, wsId: string) => Role | undefined): void {
  const { db } = ctx;

  const files = (wsId: string, more: string, ...params: Array<string | number>): File[] =>
    db.all<File & Record<string, any>>(`SELECT m.id, m.filename, m.kind, m.byte_size AS bytes, m.created_at, m.ai_model IS NOT NULL AS made_with_ai, m.keep, ${MEDIA_IN_USE} AS in_use FROM media m WHERE m.workspace_id = ? AND m.status = 'ready' ${more}`, wsId, ...params);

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

  /** Why this person cannot add files right now, in their language. */
  const refusal = (res: Response, workspaceId: string, bytes: number): string | undefined =>
    whyNot(ctx, res, () => ctx.media.check({ workspaceId, userId: currentSession(res)!.user.id, bytes }));

  const uploadCard = (res: Response, wsId: string, failed: Raw | undefined): Raw => {
    const { t: all, number } = tr(res);
    const t = all.files.upload;
    const closed = refusal(res, wsId, 1);
    if (closed) return html`<h2>${t.title}</h2><div class="card">${closed}</div>`;
    return html`<h2>${t.title}</h2><form class="card" method="post" action="/app/w/${wsId}/files" enctype="multipart/form-data">${csrfField(currentSession(res)!)}${failed ?? ''}
      <label for="files" style="margin-top:0">${t.pick}</label><input id="files" type="file" name="files" multiple required accept="image/jpeg,image/png,image/webp,video/mp4,video/quicktime" aria-describedby="files-help">
      <p class="small muted" id="files-help" style="margin-top:8px">${t.help(number(MEDIA_LIMITS.imageMaxBytes / 1024 ** 2), number(PER_PAGE))}</p>
      <button type="submit">${t.now}</button><p class="small muted" style="margin-top:12px">${t.then}</p></form>`;
  };

  const filesPage = (req: Request, res: Response, wsId: string, role: Role, o: { status?: number; flash?: LayoutOptions['flash']; failed?: Raw } = {}): void => {
    const { t: all, number, size, day } = tr(res);
    const t = all.files;
    const isOwner = role === 'owner';
    const storage = storageOf(db, wsId);
    const bySize = req.query['sort'] === 'size';
    const pages = Math.max(1, Math.ceil(storage.files / PER_PAGE));
    const current = Math.min(pages, Math.max(1, Math.trunc(Number(req.query['page'])) || 1));
    const shown = files(wsId, `ORDER BY ${bySize ? 'm.byte_size DESC' : 'm.created_at DESC'}, m.id LIMIT ? OFFSET ?`, PER_PAGE, (current - 1) * PER_PAGE);

    const address = (sorted: boolean, at = 1) => `/app/w/${wsId}/files${sorted || at > 1 ? `?${new URLSearchParams({ ...(sorted ? { sort: 'size' } : {}), ...(at > 1 ? { page: String(at) } : {}) })}` : ''}`;
    const rule = fileRule(ctx);
    const ends = endsOfFiles(ctx, wsId, shown.map((f) => f.id));
    /** Until when a file stays, if that is known. Half a day less than UTC says: it must not be gone before that day anywhere in the world. */
    const stay = (f: File): string | undefined => {
      const at = ends.get(f.id);
      return at !== undefined ? t.until(day(at - DAY / 2)) : rule && f.keep && !f.in_use ? t.stays : undefined;
    };
    // The token only goes along with this button: the form itself is sent as an address, which others may see.
    const { csrfToken } = currentSession(res)!;
    const button = (to: string, label: string) => html`<button class="secondary" type="submit" formmethod="post" formaction="/app/w/${wsId}/files/${to}" name="_csrf" value="${csrfToken}">${label}</button>`;
    const sort = (label: string, sorted: boolean) => (sorted === bySize ? html`<strong aria-current="true">${label}</strong>` : html`<a href="${address(sorted)}">${label}</a>`);
    const row = (f: File) => html`<li style="grid-template-columns:${isOwner ? 'auto ' : ''}52px minmax(0,1fr)">${
      isOwner ? html`<input type="checkbox" name="file" value="${f.id}" aria-label="${t.select(f.filename)}" style="width:20px;height:20px;margin:0;accent-color:var(--sea)"${f.in_use ? raw(' disabled') : ''}>` : ''
    }${show(wsId, f, html`<span class="small muted">${size(f.bytes)}, ${t.added(day(f.created_at))}${f.made_with_ai ? `, ${t.madeWithAi}` : ''}</span>${f.in_use ? html`<span class="small">${t.inUse}</span>` : ''}${stay(f) ? html`<span class="small">${stay(f)}</span>` : ''}`)}</li>`;
    page(
      res,
      t.title,
      html`<div style="max-width:760px"><p class="crumb"><a href="/app/w/${wsId}">${getWorkspace(db, wsId)!.name}</a></p><h1>${t.title}</h1>
      ${uploadCard(res, wsId, o.failed)}
      ${storage.files === 0
        ? html`<div class="card muted">${t.none}</div>`
        : html`<h2>${t.library}</h2><p class="row"><span>${t.summary(number(storage.files), size(storage.bytes))}</span><span class="spacer"></span><span class="small">${sort(t.newest, false)}</span><span class="small">${sort(t.largest, true)}</span></p>
          ${rule ? html`<p class="small muted">${t.rule(number(rule.days))}${isOwner ? ` ${t.ruleKeep}` : ''}</p>` : ''}
          ${isOwner
            ? html`<form method="get" action="/app/w/${wsId}/files/delete"><ul class="posts">${shown.map(row)}</ul><div class="row"><button class="secondary" type="submit">${t.remove.select}</button>${rule ? button('keep', t.keep) : ''}${rule && shown.some((f) => f.keep) ? button('unkeep', t.unkeep) : ''}</div></form>`
            : html`<ul class="posts">${shown.map(row)}</ul>`}
          ${pages > 1
            ? html`<nav class="row" style="margin-top:20px" aria-label="${t.pages}">${current > 1 ? html`<a class="btn secondary slim" href="${address(bySize, current - 1)}">${t.back}</a>` : ''}<span class="small muted">${t.pageOf(number(current), number(pages))}</span>${
                current < pages ? html`<a class="btn secondary slim" href="${address(bySize, current + 1)}">${t.next}</a>` : ''
              }</nav>`
            : ''}`}</div>`,
      o.status ?? 200,
      o.flash ?? flashFrom(req, res),
    );
  };

  r.get('/app/w/:ws/files', requireLogin, (req, res) => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (role) filesPage(req, res, wsId, role);
  });

  const uploading = new Map<string, number>();
  r.post('/app/w/:ws/files', requireLogin, async (req, res) => {
    const wsId = String(req.params['ws']);
    const role = membership(req, res, wsId);
    if (!role) return;
    const { t: all, lang } = tr(res);
    const t = all.files.upload;
    const userId = currentSession(res)!.user.id;
    const answer = (status: number, text: string, failed?: Raw) => filesPage(req, res, wsId, role, { status, flash: { kind: 'error', text }, failed });

    // The size is known before the files are here. Say no at once, not after half an hour.
    const boundary = boundaryOf(req.headers['content-type']);
    const size = Number(req.headers['content-length']);
    if (!boundary) return void isOwnForm(ctx, req, res, undefined);
    if (!(size <= MAX_FORM)) return answer(413, t.tooMuch);
    const closed = refusal(res, wsId, size);
    if (closed) return answer(422, closed);
    const running = uploading.get(userId) ?? 0;
    if (running >= MAX_AT_ONCE) return answer(429, t.tooMany);

    const mayAdd = () => getRole(db, wsId, userId) !== undefined;
    let added = 0;
    let isOwn = false;
    const failed: Array<{ name: string; why: string }> = [];
    uploading.set(userId, running + 1);
    try {
      for await (const part of multipart(req, boundary)) {
        if (part.filename === undefined) {
          if (part.name !== '_csrf') continue;
          let token = '';
          for await (const piece of part.data) if (token.length < 200) token += piece.toString('latin1');
          if (!isOwnForm(ctx, req, res, token)) return;
          isOwn = true;
          continue;
        }
        if (!isOwn) return void isOwnForm(ctx, req, res, undefined);
        if (part.filename === '') continue;
        const name = part.filename.slice(0, 120);
        if (added + failed.length >= PER_PAGE) {
          failed.push({ name, why: t.why.tooManyFiles });
          continue;
        }
        try {
          await ctx.media.receive({ workspaceId: wsId, userId, filename: part.filename, mayAdd }, part.data);
          added++;
        } catch (err) {
          if (err instanceof PlanError) failed.push({ name, why: ctx.extensions.problem(err.message, tr(res)) });
          else if (err instanceof MediaError) failed.push({ name, why: err.code === 'unsupported_type' ? t.why.type : err.code === 'too_large' ? t.why.size : t.why.broken });
          else throw err;
        }
      }
    } catch (err) {
      // Somebody closed the page, or the connection broke.
      if (req.destroyed && !req.complete) return;
      if (err instanceof MultipartError) return answer(400, t.incomplete);
      throw err;
    } finally {
      const left = (uploading.get(userId) ?? 1) - 1;
      if (left > 0) uploading.set(userId, left);
      else uploading.delete(userId);
    }
    if (!isOwn) return void isOwnForm(ctx, req, res, undefined);
    // Whoever has left the workspace in the meantime must not see its files.
    const now = membership(req, res, wsId);
    if (!now) return;
    if (failed.length > 0) {
      return answer(422, t.someFailed(added), html`<ul style="margin:0 0 18px;padding-left:20px" lang="${lang}">${failed.map((f) => html`<li><strong>${f.name}</strong>: ${f.why}</li>`)}</ul>`);
    }
    if (added === 0) return answer(422, t.nothing);
    res.redirect(303, `/app/w/${wsId}/files?msg=files_added`);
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

  for (const [path, keep] of [['keep', true], ['unkeep', false]] as const) {
    r.post(`/app/w/:ws/files/${path}`, form, requireLogin, requireCsrf(ctx), (req, res) => {
      const wsId = asOwner(req, res);
      if (!wsId) return;
      const chosen = picked(wsId, req.body?.file).map((f) => f.id);
      if (chosen.length > 0) keepFiles(db, wsId, chosen, keep, currentSession(res)!.user.id);
      res.redirect(303, `/app/w/${wsId}/files${chosen.length > 0 ? `?msg=${keep ? 'files_stay' : 'files_unkept'}` : ''}`);
    });
  }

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
