/**
 * 1-on-1 User Direct Chat Session Manager.
 *
 * Allows students in a group to request a 10-minute private chatbot session
 * in DMs once per calendar day.
 */
import { config } from './config.js';
import { logger } from './logger.js';
import { JsonStore } from './store.js';

export const SESSION_DURATION_MS = 10 * 60 * 1000; // 10 minutes

function todayKey(d = new Date()) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export class SessionManager {
  constructor() {
    this.store = new JsonStore(config.sessionsFile, { users: {} });
    this.timers = new Map(); // userKey -> timerId
  }

  /**
   * Find existing session record by checking any of the user's identifiers or dmJid.
   */
  findRecord(identifiers = [], jid = '') {
    const users = this.store.data.users || {};
    for (const id of identifiers) {
      if (users[id]) return { key: id, record: users[id] };
    }
    if (jid) {
      for (const [k, rec] of Object.entries(users)) {
        if (rec.dmJid === jid) return { key: k, record: rec };
      }
    }
    return null;
  }

  /**
   * Check if a user is eligible to start a new 10-minute session today.
   */
  canStartSession(identifiers = []) {
    const today = todayKey();
    const existing = this.findRecord(identifiers);

    if (existing?.record) {
      const rec = existing.record;
      // 1. Is there an active session currently running?
      if (rec.active) {
        const remainingMs = (rec.expiresAt || 0) - Date.now();
        if (remainingMs > 0) {
          return {
            allowed: false,
            reason: 'active',
            remainingMs,
            dmJid: rec.dmJid,
          };
        }
        // If expired, clean up active flag
        rec.active = false;
        this.store.save();
      }

      // 2. Has the user already used their session for today?
      if (rec.lastDate === today) {
        return {
          allowed: false,
          reason: 'used_today',
          lastDate: rec.lastDate,
        };
      }
    }

    return { allowed: true };
  }

  /**
   * Start a 10-minute session for the user.
   */
  startSession(userKey, dmJid, onExpire = null) {
    const now = Date.now();
    const expiresAt = now + SESSION_DURATION_MS;
    const today = todayKey();

    this.store.data.users[userKey] = {
      lastDate: today,
      active: true,
      startedAt: now,
      expiresAt,
      dmJid,
    };
    this.store.save();

    // Clear any previous timer
    if (this.timers.has(userKey)) {
      clearTimeout(this.timers.get(userKey));
      this.timers.delete(userKey);
    }

    if (typeof onExpire === 'function') {
      const timer = setTimeout(() => {
        this.endSession([userKey], dmJid);
        onExpire();
      }, SESSION_DURATION_MS);
      this.timers.set(userKey, timer);
    }

    logger.info({ userKey, dmJid, expiresAt: new Date(expiresAt).toISOString() }, 'started 10-minute user session');
    return { expiresAt, remainingMs: SESSION_DURATION_MS };
  }

  /**
   * Check if user has an active session right now.
   * Automatically expires it if the 10 minutes have elapsed.
   */
  getActiveSession(identifiers = [], jid = '') {
    const existing = this.findRecord(identifiers, jid);
    if (!existing?.record) return null;

    const rec = existing.record;
    if (!rec.active) return null;

    const now = Date.now();
    if (now >= rec.expiresAt) {
      rec.active = false;
      this.store.save();
      if (this.timers.has(existing.key)) {
        clearTimeout(this.timers.get(existing.key));
        this.timers.delete(existing.key);
      }
      return { expired: true, key: existing.key, dmJid: rec.dmJid };
    }

    return {
      active: true,
      key: existing.key,
      dmJid: rec.dmJid,
      remainingMs: rec.expiresAt - now,
      expiresAt: rec.expiresAt,
    };
  }

  /**
   * Explicitly end an active session (e.g. user sends /end).
   */
  endSession(identifiers = [], jid = '') {
    const existing = this.findRecord(identifiers, jid);
    if (existing?.record) {
      existing.record.active = false;
      this.store.save();
      if (this.timers.has(existing.key)) {
        clearTimeout(this.timers.get(existing.key));
        this.timers.delete(existing.key);
      }
      logger.info({ userKey: existing.key }, 'ended user session');
      return true;
    }
    return false;
  }
}

export const sessionManager = new SessionManager();
