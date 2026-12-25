import type { Response } from 'express';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidScopeError,
  InvalidTargetError,
  InvalidTokenError,
  TooManyRequestsError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { AuthorizationParams, OAuthServerProvider } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { MCP_SCOPE } from '../config.js';
import type { AppContext } from '../context.js';
import { newId, randomToken, sha256Hex } from '../crypto.js';
import { getRole } from '../repo.js';

const PENDING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 5 * 60_000;

/**
 * Claude and other AI services call from a few addresses that all their users share, so a limit per address has to leave room for
 * everybody. Registering is the only step that stores something for a stranger; what nobody uses is removed again.
 */
export const REGISTRATIONS_PER_HOUR = 500;
const REGISTRATION_CHARS = 8000;
export const KEEP_UNUSED_CLIENTS_DAYS = 30;
/** Keys can't be guessed, so renewing them needs no limit per address. This one stops an app that renews in a loop. */
const RENEWALS = { max: 50, windowMs: 15 * 60_000 };

export function canonicalResource(url: string): string {
  const u = new URL(url);
  u.hash = '';
  return u.href.replace(/\/$/, '');
}

function isLoopback(host: string): boolean {
  return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
}

/** Allowed redirect URIs: https, http on loopback (native apps), or a private-use scheme (e.g. cursor://). */
export function redirectUriAllowed(uri: string): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  if (u.protocol === 'https:') return true;
  if (u.protocol === 'http:') return isLoopback(u.hostname);
  return !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:', 'about:', 'ftp:', 'ws:', 'wss:'].includes(u.protocol);
}

export interface PendingAuthorization {
  id: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  scopes: string[];
  resource: string;
}

export class TernOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: OAuthRegisteredClientsStore;

  constructor(private readonly ctx: AppContext) {
    const db = ctx.db;
    this.clientsStore = {
      getClient: (clientId: string) => {
        const r = db.get<{ data: string }>('SELECT data FROM oauth_clients WHERE client_id = ?', clientId);
        return r ? (JSON.parse(r.data) as OAuthClientInformationFull) : undefined;
      },
      registerClient: (client: Omit<OAuthClientInformationFull, 'client_id' | 'client_id_issued_at'>) => {
        const full = client as OAuthClientInformationFull;
        if (!full.client_id) throw new InvalidClientMetadataError('client_id was not generated');
        if (!Array.isArray(full.redirect_uris) || full.redirect_uris.length === 0) {
          throw new InvalidClientMetadataError('redirect_uris is required');
        }
        for (const uri of full.redirect_uris) {
          if (!redirectUriAllowed(String(uri))) {
            throw new InvalidClientMetadataError(`redirect_uri not allowed: ${uri} (use https, or http on localhost)`);
          }
        }
        const grants = full.grant_types ?? ['authorization_code', 'refresh_token'];
        if (grants.some((g) => g !== 'authorization_code' && g !== 'refresh_token')) {
          throw new InvalidClientMetadataError('Only authorization_code and refresh_token grants are supported');
        }
        const data = JSON.stringify(full);
        if (data.length > REGISTRATION_CHARS) throw new InvalidClientMetadataError(`The registration is too long (at most ${REGISTRATION_CHARS} characters)`);
        db.run('INSERT INTO oauth_clients (client_id, data, created_at) VALUES (?, ?, ?)', full.client_id, data, Date.now());
        ctx.log.info('oauth client registered', { clientId: full.client_id, clientName: full.client_name });
        return full;
      },
    };
  }

  private get resource(): string {
    return canonicalResource(this.ctx.cfg.mcpUrl);
  }

  private checkResource(resource: URL | string | undefined): string {
    if (resource === undefined) return this.resource;
    const r = canonicalResource(typeof resource === 'string' ? resource : resource.href);
    if (r !== this.resource) throw new InvalidTargetError(`This server only issues tokens for ${this.resource}`);
    return r;
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    const resource = this.checkResource(params.resource);
    const id = randomToken(24);
    const now = Date.now();
    this.ctx.db.run(
      `INSERT INTO oauth_pending (id, client_id, redirect_uri, code_challenge, state, scopes, resource, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      client.client_id,
      params.redirectUri,
      params.codeChallenge,
      params.state ?? null,
      JSON.stringify(params.scopes ?? []),
      resource,
      now,
      now + PENDING_TTL_MS,
    );
    res.redirect(302, `/oauth/consent?req=${encodeURIComponent(id)}`);
  }

  getPending(id: string): PendingAuthorization | undefined {
    const r = this.ctx.db.get<any>('SELECT * FROM oauth_pending WHERE id = ? AND expires_at > ?', id, Date.now());
    if (!r) return undefined;
    return {
      id: r.id,
      clientId: r.client_id,
      redirectUri: r.redirect_uri,
      codeChallenge: r.code_challenge,
      state: r.state,
      scopes: JSON.parse(r.scopes),
      resource: r.resource,
    };
  }

  /** Called by the consent page after the signed-in user approves. Returns the redirect back to the client. */
  approvePending(pendingId: string, userId: string, workspaceId: string, allWorkspaces = false): string {
    return this.ctx.db.transaction(() => {
      const p = this.getPending(pendingId);
      if (!p) throw new Error('This authorization request has expired. Start the connection again from your app.');
      if (!getRole(this.ctx.db, workspaceId, userId)) throw new Error('You are not a member of that workspace.');
      this.ctx.db.run('DELETE FROM oauth_pending WHERE id = ?', pendingId);
      this.ctx.db.run('UPDATE oauth_clients SET used_at = ? WHERE client_id = ?', Date.now(), p.clientId);
      const code = randomToken(32);
      this.ctx.db.run(
        `INSERT INTO oauth_codes (code_hash, client_id, user_id, workspace_id, redirect_uri, code_challenge, scopes, resource, family_id, all_workspaces, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sha256Hex(code),
        p.clientId,
        userId,
        workspaceId,
        p.redirectUri,
        p.codeChallenge,
        JSON.stringify([MCP_SCOPE]),
        p.resource,
        newId('fam'),
        allWorkspaces,
        Date.now() + CODE_TTL_MS,
      );
      this.ctx.db.audit(workspaceId, userId, 'oauth.authorize', { clientId: p.clientId, allWorkspaces });
      const u = new URL(p.redirectUri);
      u.searchParams.set('code', code);
      if (p.state !== null) u.searchParams.set('state', p.state);
      return u.href;
    });
  }

  denyPending(pendingId: string): string | undefined {
    const p = this.getPending(pendingId);
    if (!p) return undefined;
    this.ctx.db.run('DELETE FROM oauth_pending WHERE id = ?', pendingId);
    const u = new URL(p.redirectUri);
    u.searchParams.set('error', 'access_denied');
    u.searchParams.set('error_description', 'The user denied access.');
    if (p.state !== null) u.searchParams.set('state', p.state);
    return u.href;
  }

  private codeRow(client: OAuthClientInformationFull, code: string): any {
    const r = this.ctx.db.get<any>('SELECT * FROM oauth_codes WHERE code_hash = ?', sha256Hex(code));
    if (!r || r.client_id !== client.client_id) throw new InvalidGrantError('Invalid authorization code');
    return r;
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, authorizationCode: string): Promise<string> {
    const r = this.codeRow(client, authorizationCode);
    if (r.expires_at < Date.now()) throw new InvalidGrantError('Authorization code has expired');
    return r.code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    // Revocations must commit even though the request fails, so errors that follow a revocation are
    // returned from the transaction and thrown after it commits.
    const outcome = this.ctx.db.transaction((): { tokens?: OAuthTokens; error?: Error } => {
      const r = this.codeRow(client, authorizationCode);
      if (r.used_at) {
        // Code replay: revoke everything issued from it.
        this.revokeFamily(r.family_id);
        return { error: new InvalidGrantError('Authorization code was already used') };
      }
      if (r.expires_at < Date.now()) throw new InvalidGrantError('Authorization code has expired');
      if (redirectUri !== undefined && redirectUri !== r.redirect_uri) throw new InvalidGrantError('redirect_uri does not match');
      if (resource !== undefined && canonicalResource(resource.href) !== r.resource) {
        throw new InvalidTargetError('resource does not match the authorization request');
      }
      if (!getRole(this.ctx.db, r.workspace_id, r.user_id)) throw new InvalidGrantError('User is no longer a member of the workspace');
      this.ctx.db.run('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?', Date.now(), r.code_hash);
      return {
        tokens: this.issueTokens({
          clientId: client.client_id,
          userId: r.user_id,
          workspaceId: r.workspace_id,
          scopes: JSON.parse(r.scopes),
          resource: r.resource,
          familyId: r.family_id,
          allWorkspaces: r.all_workspaces === 1,
        }),
      };
    });
    if (outcome.error) throw outcome.error;
    return outcome.tokens!;
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const outcome = this.ctx.db.transaction((): { tokens?: OAuthTokens; error?: Error } => {
      const r = this.ctx.db.get<any>("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'", sha256Hex(refreshToken));
      if (!r || r.client_id !== client.client_id) throw new InvalidGrantError('Invalid refresh token');
      if (r.revoked_at) {
        // A rotated refresh token was presented again: treat the family as compromised.
        this.revokeFamily(r.family_id);
        return { error: new InvalidGrantError('Refresh token was revoked') };
      }
      if (r.expires_at < Date.now()) throw new InvalidGrantError('Refresh token has expired');
      const granted: string[] = JSON.parse(r.scopes);
      if (scopes && scopes.length > 0 && !scopes.every((s) => granted.includes(s))) {
        throw new InvalidScopeError('Requested scope exceeds the original grant');
      }
      if (resource !== undefined && canonicalResource(resource.href) !== r.resource) {
        throw new InvalidTargetError('resource does not match the original grant');
      }
      if (!getRole(this.ctx.db, r.workspace_id, r.user_id)) {
        this.revokeFamily(r.family_id);
        return { error: new InvalidGrantError('User is no longer a member of the workspace') };
      }
      const { n } = this.ctx.db.get<{ n: number }>(
        "SELECT COUNT(*) AS n FROM oauth_tokens WHERE family_id = ? AND kind = 'refresh' AND created_at > ?",
        r.family_id,
        Date.now() - RENEWALS.windowMs,
      )!;
      // The key it came with stays valid, so the app can go on later.
      if (n >= RENEWALS.max) throw new TooManyRequestsError('This connection was renewed too often. Try again in 15 minutes.');
      this.ctx.db.run('UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ?', Date.now(), r.token_hash);
      return {
        tokens: this.issueTokens({
          clientId: client.client_id,
          userId: r.user_id,
          workspaceId: r.workspace_id,
          scopes: scopes && scopes.length > 0 ? scopes : granted,
          resource: r.resource,
          familyId: r.family_id,
          allWorkspaces: r.all_workspaces === 1,
        }),
      };
    });
    if (outcome.error) throw outcome.error;
    return outcome.tokens!;
  }

  private issueTokens(g: {
    clientId: string;
    userId: string;
    workspaceId: string;
    scopes: string[];
    resource: string;
    familyId: string;
    allWorkspaces: boolean;
  }): OAuthTokens {
    const now = Date.now();
    const access = `tern_at_${randomToken(32)}`;
    const refresh = `tern_rt_${randomToken(32)}`;
    const accessTtl = this.ctx.cfg.accessTokenTtlSeconds;
    const insert = (token: string, kind: 'access' | 'refresh', ttl: number) =>
      this.ctx.db.run(
        `INSERT INTO oauth_tokens (token_hash, kind, client_id, user_id, workspace_id, scopes, resource, family_id, all_workspaces, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        sha256Hex(token),
        kind,
        g.clientId,
        g.userId,
        g.workspaceId,
        JSON.stringify(g.scopes),
        g.resource,
        g.familyId,
        g.allWorkspaces,
        now,
        now + ttl * 1000,
      );
    insert(access, 'access', accessTtl);
    insert(refresh, 'refresh', this.ctx.cfg.refreshTokenTtlSeconds);
    return {
      access_token: access,
      token_type: 'Bearer',
      expires_in: accessTtl,
      refresh_token: refresh,
      scope: g.scopes.join(' '),
    };
  }

  private revokeFamily(familyId: string): void {
    this.ctx.db.run('UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND revoked_at IS NULL', Date.now(), familyId);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const r = this.ctx.db.get<any>("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'", sha256Hex(token));
    if (!r || r.revoked_at) throw new InvalidTokenError('Invalid or revoked access token');
    if (r.expires_at < Date.now()) throw new InvalidTokenError('Access token has expired');
    if (!getRole(this.ctx.db, r.workspace_id, r.user_id)) throw new InvalidTokenError('User is no longer a member of the workspace');
    return {
      token,
      clientId: r.client_id,
      scopes: JSON.parse(r.scopes),
      expiresAt: Math.floor(r.expires_at / 1000),
      resource: new URL(r.resource),
      extra: { userId: r.user_id, workspaceId: r.workspace_id, allWorkspaces: r.all_workspaces === 1 },
    };
  }

  async revokeToken(client: OAuthClientInformationFull, request: OAuthTokenRevocationRequest): Promise<void> {
    const r = this.ctx.db.get<any>('SELECT * FROM oauth_tokens WHERE token_hash = ?', sha256Hex(request.token));
    if (!r || r.client_id !== client.client_id) return;
    this.revokeFamily(r.family_id);
  }

  /** Revoke every MCP grant a user gave a client (used from the web app). */
  revokeFamilyById(familyId: string, userId: string): void {
    this.ctx.db.run(
      'UPDATE oauth_tokens SET revoked_at = ? WHERE family_id = ? AND user_id = ? AND revoked_at IS NULL',
      Date.now(),
      familyId,
      userId,
    );
  }
}
