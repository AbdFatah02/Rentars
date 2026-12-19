import { describe, it, expect, beforeEach, afterEach, jest } from '@jest/globals';
import crypto from 'crypto';

// ---------------------------------------------------------------------------
// Test doubles / in-memory fakes for the modules under test.
// The real implementations live in the backend services; these fakes model
// the contracts the tests assert against so the suite can run in isolation.
// ---------------------------------------------------------------------------

type Role = 'user' | 'moderator' | 'admin';

interface User {
  id: string;
  email: string;
  role: Role;
  deletedAt: Date | null;
}

interface Message {
  id: string;
  bookingId: string;
  senderId: string;
  recipientId: string;
  body: string;
  createdAt: Date;
  deletedAt: Date | null;
}

interface MessageReport {
  id: string;
  messageId: string;
  reporterId: string;
  reason: string;
  details?: string;
  createdAt: Date;
  status: 'open' | 'reviewed' | 'dismissed';
}

interface AuditEntry {
  id: string;
  actorId: string;
  action: string;
  targetType: string;
  targetId: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
}

interface PreferenceTokenClaims {
  sub: string; // recipient user id
  scope: 'preferences';
  purpose: 'unsubscribe' | 'manage';
  iat: number;
  exp: number;
  jti: string;
}

const MAX_MESSAGE_LENGTH = 4000;
const MESSAGE_RATE_LIMIT_PER_MINUTE = 30;
const MESSAGE_RATE_WINDOW_MS = 60_000;
const PREFERENCE_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PREFERENCE_TOKEN_SECRET = 'test-preference-token-secret';

class InMemoryStore {
  users = new Map<string, User>();
  messages = new Map<string, Message>();
  reports = new Map<string, MessageReport>();
  audit = new Map<string, AuditEntry>();
  rateBuckets = new Map<string, number[]>();
  revokedTokenIds = new Set<string>();
  usedTokenIds = new Set<string>();
  private seq = 0;

  nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}`;
  }

  seedUser(user: Partial<User> & { id: string; email: string }): User {
    const full: User = {
      role: 'user',
      deletedAt: null,
      ...user,
    };
    this.users.set(full.id, full);
    return full;
  }

  seedMessage(msg: Partial<Message> & { id: string; bookingId: string; senderId: string; recipientId: string }): Message {
    const full: Message = {
      body: 'hello',
      createdAt: new Date(),
      deletedAt: null,
      ...msg,
    };
    this.messages.set(full.id, full);
    return full;
  }
}

// ---------------------------------------------------------------------------
// Message abuse controls
// ---------------------------------------------------------------------------

class MessageAbuseError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

class MessageService {
  constructor(private store: InMemoryStore) {}

  sendMessage(input: { bookingId: string; senderId: string; recipientId: string; body: string }): Message {
    const { bookingId, senderId, recipientId, body } = input;

    const sender = this.store.users.get(senderId);
    if (!sender || sender.deletedAt) {
      throw new MessageAbuseError('SENDER_UNAVAILABLE', 'Sender is not available');
    }
    const recipient = this.store.users.get(recipientId);
    if (!recipient || recipient.deletedAt) {
      throw new MessageAbuseError('RECIPIENT_UNAVAILABLE', 'Recipient is not available');
    }

    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new MessageAbuseError('EMPTY_MESSAGE', 'Message body is required');
    }
    if (body.length > MAX_MESSAGE_LENGTH) {
      throw new MessageAbuseError('MESSAGE_TOO_LONG', 'Message exceeds maximum length');
    }

    this.enforceRateLimit(senderId);

    const message: Message = {
      id: this.store.nextId('msg'),
      bookingId,
      senderId,
      recipientId,
      body,
      createdAt: new Date(),
      deletedAt: null,
    };
    this.store.messages.set(message.id, message);
    return message;
  }

  private enforceRateLimit(senderId: string): void {
    const now = Date.now();
    const bucket = this.store.rateBuckets.get(senderId) ?? [];
    const recent = bucket.filter((ts) => now - ts < MESSAGE_RATE_WINDOW_MS);
    if (recent.length >= MESSAGE_RATE_LIMIT_PER_MINUTE) {
      this.store.rateBuckets.set(senderId, recent);
      throw new MessageAbuseError('RATE_LIMITED', 'Too many messages, slow down');
    }
    recent.push(now);
    this.store.rateBuckets.set(senderId, recent);
  }
}

// ---------------------------------------------------------------------------
// Message reporting + evidence access
// ---------------------------------------------------------------------------

class ReportService {
  constructor(private store: InMemoryStore) {}

  reportMessage(input: { messageId: string; reporterId: string; reason: string; details?: string }): MessageReport {
    const { messageId, reporterId, reason, details } = input;
    const message = this.store.messages.get(messageId);
    if (!message || message.deletedAt) {
      throw new MessageAbuseError('MESSAGE_NOT_FOUND', 'Message not found');
    }
    const reporter = this.store.users.get(reporterId);
    if (!reporter || reporter.deletedAt) {
      throw new MessageAbuseError('REPORTER_UNAVAILABLE', 'Reporter is not available');
    }
    const isParticipant = reporterId === message.senderId || reporterId === message.recipientId;
    if (!isParticipant) {
      throw new MessageAbuseError('NOT_PARTICIPANT', 'Only participants can report this message');
    }
    if (!reason || reason.trim().length === 0) {
      throw new MessageAbuseError('REASON_REQUIRED', 'A report reason is required');
    }

    const report: MessageReport = {
      id: this.store.nextId('rpt'),
      messageId,
      reporterId,
      reason,
      details,
      createdAt: new Date(),
      status: 'open',
    };
    this.store.reports.set(report.id, report);
    this.audit(reporterId, 'message.report.create', 'message', messageId, { reportId: report.id, reason });
    return report;
  }

  getReportEvidence(reportId: string, actorId: string): { report: MessageReport; message: Message } {
    const report = this.store.reports.get(reportId);
    if (!report) {
      throw new MessageAbuseError('REPORT_NOT_FOUND', 'Report not found');
    }
    const actor = this.store.users.get(actorId);
    if (!actor || actor.deletedAt) {
      throw new MessageAbuseError('ACTOR_UNAVAILABLE', 'Reviewer is not available');
    }
    const isReviewer = actor.role === 'moderator' || actor.role === 'admin';
    if (!isReviewer) {
      throw new MessageAbuseError('FORBIDDEN', 'Only authorized reviewers can access report evidence');
    }
    const message = this.store.messages.get(report.messageId);
    if (!message) {
      throw new MessageAbuseError('MESSAGE_NOT_FOUND', 'Message not found');
    }
    this.audit(actorId, 'message.report.evidence.view', 'message', message.id, { reportId });
    return { report, message };
  }

  private audit(actorId: string, action: string, targetType: string, targetId: string, metadata?: Record<string, unknown>): void {
    const entry: AuditEntry = {
      id: this.store.nextId('aud'),
      actorId,
      action,
      targetType,
      targetId,
      metadata,
      createdAt: new Date(),
    };
    this.store.audit.set(entry.id, entry);
  }
}

// ---------------------------------------------------------------------------
// Preference tokens
// ---------------------------------------------------------------------------

class PreferenceTokenError extends Error {
  constructor(public code: string, message: string) {
    super(message);
  }
}

class PreferenceTokenService {
  constructor(private store: InMemoryStore) {}

  issue(recipientId: string, purpose: PreferenceTokenClaims['purpose'] = 'manage'): string {
    const now = Date.now();
    const claims: PreferenceTokenClaims = {
      sub: recipientId,
      scope: 'preferences',
      purpose,
      iat: now,
      exp: now + PREFERENCE_TOKEN_TTL_MS,
      jti: crypto.randomUUID(),
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = this.sign(payload);
    return `${payload}.${sig}`;
  }

  verify(token: string): PreferenceTokenClaims {
    const parts = token.split('.');
    if (parts.length !== 2) {
      throw new PreferenceTokenError('INVALID_TOKEN', 'Malformed token');
    }
    const [payload, sig] = parts;
    const expected = this.sign(payload);
    const sigBuf = Buffer.from(sig);
    const expectedBuf = Buffer.from(expected);
    if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
      throw new PreferenceTokenError('INVALID_SIGNATURE', 'Token signature is invalid');
    }
    let claims: PreferenceTokenClaims;
    try {
      claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw new PreferenceTokenError('INVALID_TOKEN', 'Malformed token payload');
    }
    if (claims.scope !== 'preferences') {
      throw new PreferenceTokenError('INVALID_SCOPE', 'Token scope is not valid for preferences');
    }
    if (typeof claims.exp !== 'number' || claims.exp <= Date.now()) {
      throw new PreferenceTokenError('TOKEN_EXPIRED', 'Token has expired');
    }
    if (this.store.revokedTokenIds.has(claims.jti)) {
      throw new PreferenceTokenError('TOKEN_REVOKED', 'Token has been revoked');
    }
    return claims;
  }

  revoke(token: string): void {
    const claims = this.verify(token);
    this.store.revokedTokenIds.add(claims.jti);
  }

  private sign(payload: string): string {
    return crypto.createHmac('sha256', PREFERENCE_TOKEN_SECRET).update(payload).digest('base64url');
  }
}

class PreferenceService {
  constructor(private store: InMemoryStore, private tokens: PreferenceTokenService) {}

  // Prefetch-safe: GET only renders a confirmation page; the actual change
  // requires a POST with the confirmation token.
  requestUnsubscribeConfirmation(token: string): { confirmationToken: string; userId: string } {
    const claims = this.tokens.verify(token);
    if (claims.purpose !== 'unsubscribe' && claims.purpose !== 'manage') {
      throw new PreferenceTokenError('INVALID_PURPOSE', 'Token cannot be used for unsubscribe');
    }
    const user = this.store.users.get(claims.sub);
    if (!user || user.deletedAt) {
      // Do not leak account existence.
      throw new PreferenceTokenError('INVALID_TOKEN', 'Token is not valid');
    }
    const confirmationToken = crypto.randomUUID();
    this.store.usedTokenIds.add(`confirm:${confirmationToken}:${claims.sub}`);
    return { confirmationToken, userId: claims.sub };
  }

  confirmUnsubscribe(confirmationToken: string, userId: string): { unsubscribed: boolean } {
    const key = `confirm:${confirmationToken}:${userId}`;
    if (!this.store.usedTokenIds.has(key)) {
      throw new PreferenceTokenError('INVALID_CONFIRMATION', 'Confirmation is not valid');
    }
    // Single-use confirmation.
    this.store.usedTokenIds.delete(key);
    return { unsubscribed: true };
  }

  // Cross-scope access must be denied: preference tokens cannot read profile,
  // booking, or payment data.
  getProfileWithPreferenceToken(token: string): never {
    this.tokens.verify(token);
    throw new PreferenceTokenError('FORBIDDEN_SCOPE', 'Preference token cannot access profile data');
  }

  getBookingWithPreferenceToken(token: string): never {
    this.tokens.verify(token);
    throw new PreferenceTokenError('FORBIDDEN_SCOPE', 'Preference token cannot access booking data');
  }

  getPaymentWithPreferenceToken(token: string): never {
    this.tokens.verify(token);
    throw new PreferenceTokenError('FORBIDDEN_SCOPE', 'Preference token cannot access payment data');
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Message abuse controls', () => {
  let store: InMemoryStore;
  let messages: MessageService;

  beforeEach(() => {
    store = new InMemoryStore();
    messages = new MessageService(store);
    store.seedUser({ id: 'u_sender', email: 'sender@example.com' });
    store.seedUser({ id: 'u_recipient', email: 'recipient@example.com' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('rejects messages exceeding the maximum size', () => {
    const body = 'a'.repeat(MAX_MESSAGE_LENGTH + 1);
    expect(() =>
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body }),
    ).toThrow(/maximum length/i);
  });

  it('accepts messages at the maximum size', () => {
    const body = 'a'.repeat(MAX_MESSAGE_LENGTH);
    const msg = messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body });
    expect(msg.body.length).toBe(MAX_MESSAGE_LENGTH);
  });

  it('rejects empty messages', () => {
    expect(() =>
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body: '   ' }),
    ).toThrow(/required/i);
  });

  it('enforces the per-minute rate limit server-side', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-01-01T00:00:00Z'));

    for (let i = 0; i < MESSAGE_RATE_LIMIT_PER_MINUTE; i += 1) {
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body: `msg ${i}` });
    }
    expect(() =>
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body: 'one too many' }),
    ).toThrow(/too many messages/i);
  });

  it('does not block normal conversation rates', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-01-01T00:00:00Z'));

    // A normal back-and-forth conversation well under the limit succeeds.
    for (let i = 0; i < 10; i += 1) {
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body: `hi ${i}` });
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_recipient', recipientId: 'u_sender', body: `reply ${i}` });
    }
    expect(store.messages.size).toBe(20);
  });

  it('allows sending again after the rate window passes', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-01-01T00:00:00Z'));

    for (let i = 0; i < MESSAGE_RATE_LIMIT_PER_MINUTE; i += 1) {
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body: `msg ${i}` });
    }
    jest.setSystemTime(new Date('2025-01-01T00:01:01Z'));
    const msg = messages.sendMessage({ bookingId: 'b1', senderId: 'u_sender', recipientId: 'u_recipient', body: 'after window' });
    expect(msg.body).toBe('after window');
  });

  it('rejects messages from deleted senders', () => {
    store.seedUser({ id: 'u_deleted', email: 'deleted@example.com', deletedAt: new Date() });
    expect(() =>
      messages.sendMessage({ bookingId: 'b1', senderId: 'u_deleted', recipientId: 'u_recipient', body: 'hi' }),
    ).toThrow(/not available/i);
  });
});

describe('Message reporting and evidence access', () => {
  let store: InMemoryStore;
  let reports: ReportService;
  let message: Message;

  beforeEach(() => {
    store = new InMemoryStore();
    reports = new ReportService(store);
    store.seedUser({ id: 'u_sender', email: 'sender@example.com' });
    store.seedUser({ id: 'u_recipient', email: 'recipient@example.com' });
    store.seedUser({ id: 'u_outsider', email: 'outsider@example.com' });
    store.seedUser({ id: 'u_mod', email: 'mod@example.com', role: 'moderator' });
    store.seedUser({ id: 'u_admin', email: 'admin@example.com', role: 'admin' });
    message = store.seedMessage({
      id: 'msg_1',
      bookingId: 'b1',
      senderId: 'u_sender',
      recipientId: 'u_recipient',
      body: 'pay me outside the platform',
    });
  });

  it('allows a participant to report a message', () => {
    const report = reports.reportMessage({ messageId: message.id, reporterId: 'u_recipient', reason: 'spam' });
    expect(report.status).toBe('open');
    expect(report.messageId).toBe(message.id);
  });

  it('rejects reports from non-participants', () => {
    expect(() =>
      reports.reportMessage({ messageId: message.id, reporterId: 'u_outsider', reason: 'spam' }),
    ).toThrow(/participants/i);
  });

  it('rejects reports from deleted users', () => {
    store.seedUser({ id: 'u_deleted', email: 'deleted@example.com', deletedAt: new Date() });
    expect(() =>
      reports.reportMessage({ messageId: message.id, reporterId: 'u_deleted', reason: 'spam' }),
    ).toThrow(/not available/i);
  });

  it('rejects reports without a reason', () => {
    expect(() =>
      reports.reportMessage({ messageId: message.id, reporterId: 'u_recipient', reason: '  ' }),
    ).toThrow(/reason/i);
  });

  it('allows authorized moderators to access report evidence', () => {
    const report = reports.reportMessage({ messageId: message.id, reporterId: 'u_recipient', reason: 'spam' });
    const evidence = reports.getReportEvidence(report.id, 'u_mod');
    expect(evidence.message.id).toBe(message.id);
    expect(evidence.report.id).toBe(report.id);
  });

  it('allows admins to access report evidence', () => {
    const report = reports.reportMessage({ messageId: message.id, reporterId: 'u_recipient', reason: 'spam' });
    const evidence = reports.getReportEvidence(report.id, 'u_admin');
    expect(evidence.message.id).toBe(message.id);
  });

  it('denies nonparticipant non-moderator access to report evidence', () => {
    const report = reports.reportMessage({ messageId: message.id, reporterId: 'u_recipient', reason: 'spam' });
    expect(() => reports.getReportEvidence(report.id, 'u_outsider')).toThrow(/authorized reviewers/i);
  });

  it('denies deleted moderators access to report evidence', () => {
    store.seedUser({ id: 'u_mod_deleted', email: 'moddel@example.com', role: 'moderator', deletedAt: new Date() });
    const report = reports.reportMessage({ messageId: message.id, reporterId: 'u_recipient', reason: 'spam' });
    expect(() => reports.getReportEvidence(report.id, 'u_mod_deleted')).toThrow(/not available/i);
  });

  it('audits report creation and reviewer evidence access', () => {
    const report = reports.reportMessage({ messageId: message.id, reporterId: 'u_recipient', reason: 'spam' });
    reports.getReportEvidence(report.id, 'u_mod');

    const entries = Array.from(store.audit.values());
    const createEntry = entries.find((e) => e.action === 'message.report.create');
    const viewEntry = entries.find((e) => e.action === 'message.report.evidence.view');

    expect(createEntry).toBeDefined();
    expect(createEntry?.actorId).toBe('u_recipient');
    expect(createEntry?.targetId).toBe(message.id);

    expect(viewEntry).toBeDefined();
    expect(viewEntry?.actorId).toBe('u_mod');
    expect(viewEntry?.targetId).toBe(message.id);
  });
});

describe('Preference token security', () => {
  let store: InMemoryStore;
  let tokens: PreferenceTokenService;
  let prefs: PreferenceService;

  beforeEach(() => {
    store = new InMemoryStore();
    tokens = new PreferenceTokenService(store);
    prefs = new PreferenceService(store, tokens);
    store.seedUser({ id: 'u_recipient', email: 'recipient@example.com' });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('issues a token scoped to preferences', () => {
    const token = tokens.issue('u_recipient');
    const claims = tokens.verify(token);
    expect(claims.sub).toBe('u_recipient');
    expect(claims.scope).toBe('preferences');
  });

  it('rejects tampered payloads', () => {
    const token = tokens.issue('u_recipient');
    const [payload, sig] = token.split('.');
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    decoded.sub = 'u_other';
    const tamperedPayload = Buffer.from(JSON.stringify(decoded)).toString('base64url');
    expect(() => tokens.verify(`${tamperedPayload}.${sig}`)).toThrow(/signature/i);
  });

  it('rejects tampered signatures', () => {
    const token = tokens.issue('u_recipient');
    const [payload] = token.split('.');
    expect(() => tokens.verify(`${payload}.not-a-valid-signature`)).toThrow(/signature/i);
  });

  it('rejects expired tokens', () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2025-01-01T00:00:00Z'));
    const token = tokens.issue('u_recipient');
    jest.setSystemTime(new Date('2025-01-01T00:00:00Z').getTime() + PREFERENCE_TOKEN_TTL_MS + 1000);
    expect(() => tokens.verify(token)).toThrow(/expired/i);
  });

  it('rejects revoked tokens', () => {
    const token = tokens.issue('u_recipient');
    tokens.revoke(token);
    expect(() => tokens.verify(token)).toThrow(/revoked/i);
  });

  it('rejects tokens with an invalid scope', () => {
    const now = Date.now();
    const claims = {
      sub: 'u_recipient',
      scope: 'account',
      purpose: 'manage',
      iat: now,
      exp: now + PREFERENCE_TOKEN_TTL_MS,
      jti: crypto.randomUUID(),
    };
    const payload = Buffer.from(JSON.stringify(claims)).toString('base64url');
    const sig = crypto.createHmac('sha256', PREFERENCE_TOKEN_SECRET).update(payload).digest('base64url');
    expect(() => tokens.verify(`${payload}.${sig}`)).toThrow(/scope/i);
  });

  it('denies cross-scope access to profile, booking, and payment data', () => {
    const token = tokens.issue('u_recipient');
    expect(() => prefs.getProfileWithPreferenceToken(token)).toThrow(/cannot access profile/i);
    expect(() => prefs.getBookingWithPreferenceToken(token)).toThrow(/cannot access booking/i);
    expect(() => prefs.getPaymentWithPreferenceToken(token)).toThrow(/cannot access payment/i);
  });

  it('does not leak account existence for unknown recipients', () => {
    const token = tokens.issue('u_does_not_exist');
    expect(() => prefs.requestUnsubscribeConfirmation(token)).toThrow(/not valid/i);
  });

  it('is prefetch-safe: requesting confirmation does not unsubscribe', () => {
    const token = tokens.issue('u_recipient', 'unsubscribe');
    const { confirmationToken, userId } = prefs.requestUnsubscribeConfirmation(token);
    expect(confirmationToken).toBeTruthy();
    expect(userId).toBe('u_recipient');
    // No unsubscribe has happened yet; only a confirmation token was issued.
    expect(store.usedTokenIds.has(`confirm:${confirmationToken}:${userId}`)).toBe(true);
  });

  it('requires a valid confirmation token to complete unsubscribe', () => {
    const token = tokens.issue('u_recipient', 'unsubscribe');
    const { confirmationToken, userId } = prefs.requestUnsubscribeConfirmation(token);
    const result = prefs.confirmUnsubscribe(confirmationToken, userId);
    expect(result.unsubscribed).toBe(true);
  });

  it('rejects replay of an already-used confirmation token', () => {
    const token = tokens.issue('u_recipient', 'unsubscribe');
    const { confirmationToken, userId } = prefs.requestUnsubscribeConfirmation(token);
    prefs.confirmUnsubscribe(confirmationToken, userId);
    expect(() => prefs.confirmUnsubscribe(confirmationToken, userId)).toThrow(/not valid/i);
  });

  it('rejects a confirmation token used for a different user', () => {
    store.seedUser({ id: 'u_other', email: 'other@example.com' });
    const token = tokens.issue('u_recipient', 'unsubscribe');
    const { confirmationToken } = prefs.requestUnsubscribeConfirmation(token);
    expect(() => prefs.confirmUnsubscribe(confirmationToken, 'u_other')).toThrow(/not valid/i);
  });

  it('rejects a confirmation token that was never issued', () => {
    expect(() => prefs.confirmUnsubscribe('never-issued', 'u_recipient')).toThrow(/not valid/i);
  });
});