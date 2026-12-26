/** What another project can use when it builds on Tern. docs/extensions.md explains how. */
export { start } from './server.js';
export type { Charge, Contacts, Deletion, Extension, ImageCharge, LoggedError, MenuItem, NewImage, NewLogin, NewMember, Notice, ToolCall, XCharge } from './extension.js';

// For tests, and for tools that work on the data without running the server.
export { createApp, type TernApp } from './app.js';
export { loadConfig, SERVER_VERSION, type Config } from './config.js';
export { createContext, type AppContext } from './context.js';
export { Db, type AuditEvent, type Row } from './db.js';
export type { Logger } from './log.js';
export { letterHtml, letterText, type Letter, type Mailer } from './mail.js';

// Refusing something in a way that the AI app and the user understand.
export { ToolError } from './mcp/util.js';
export { PlanError } from './plans/common.js';

export type { Plan, PlanService, PlanStatus } from './plans/service.js';
export type { TernOAuthProvider } from './oauth/provider.js';

// People and workspaces.
export {
  MAX_NAME,
  cleanName,
  createUser,
  createWorkspace,
  getRole,
  getUserByEmail,
  getUserById,
  getWorkspace,
  listConnections,
  listMembers,
  listMemberships,
  removeMembership,
  setMembership,
  setUserPassword,
  type MembershipView,
  type Role,
  type User,
  type Workspace,
} from './repo.js';
export { acceptInvitation, changeRole, invitationOf, leaveWorkspace, listInvitations, removePerson, withdrawInvitationsBy, PeopleError, type Invitation } from './people.js';
export { listChannels, listNetworkConnections, loginEndsAt } from './networks/store.js';
export { LABELS, usesKeys, type ProviderId } from './networks/types.js';
export { addressesOf, configuredProviders } from './networks/index.js';
export { guideTo, missingSettings, type PageLogin } from './networks/setup.js';
export { GROUPS } from './web/routes.js';
export { hasLink } from './networks/x-text.js';
export { MEDIA_LIMITS, type NewFile } from './media/store.js';
export { MEDIA_IN_USE, deleteFiles, fileRule, storageOf, type FileRule, type Storage } from './media/library.js';
export { languageOf } from './notices.js';
export { listBackups, type Backup, type Backups } from './backup.js';

// Pages that look and behave like Tern's own.
export { Raw, esc, html, raw } from './web/html.js';
export { LANGUAGES, sameLanguage, speak, tr, translation, type Lang, type Texts, type Translation } from './web/i18n/index.js';
export { COLORS, glide } from './web/brand.js';
export type { LayoutOptions } from './web/layout.js';
export { csrfField, errorPage, form, ownFormsOnly, page } from './web/page.js';
export { LoginLimiter, createSession, currentSession, destroySession, keepNext, networkOf, requireCsrf, requireLogin, safeNext, takeNext, type WebSession } from './web/session.js';
export { signIn } from './web/two-factor.js';
export { passkeysOf, type Passkey } from './passkeys.js';
export { turnOffTwoFactor, twoFactorOf, type TwoFactor } from './two-factor.js';

export { newId, randomToken, sha256Hex, timingSafeEqualStr } from './crypto.js';

// How long Tern keeps things, for a privacy policy.
export { INVITATION_WORKS_MS } from './people.js';
export { KEEP_IP_DAYS } from './plans/executor.js';
export { SESSION_TTL_MS } from './web/session.js';
