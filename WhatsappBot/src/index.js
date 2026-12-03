/**
 * Entry point.
 *
 * Wires the four pieces together:
 *   outbox.jsonl (written by monitor.py)  ->  broadcaster  ->  WhatsApp groups
 *   incoming group message  ->  command parser or Gemini assistant
 *
 * The Python scraper remains the source of truth for everything Sakai. This
 * service never logs into Sakai, never asks anyone for credentials, and holds
 * no student identity beyond the WhatsApp numbers on the admin and mute lists.
 */
import { config, configProblems, redacted } from './config.js';
import { logger } from './logger.js';
import { createWhatsApp } from './whatsapp.js';
import { createBroadcaster } from './broadcaster.js';
import { createAssistant } from './assistant.js';
import { createCommands } from './commands.js';
import { createDaily } from './daily.js';
import { startOutboxWatcher } from './outbox.js';
import { timetableManager } from './timetable.js';
import { sessionManager } from './sessions.js';
import { botState, isMuted } from './store.js';
import {
  contextInfoOf,
  hasImageInMessage,
  isGroupJid,
  jidDigits,
  messageText,
  quotedInfoOf,
  senderIdentifiers,
  senderJid,
} from './util.js';

// Chats that are never worth handling.
const IGNORED_CHATS = ['status@broadcast'];

function isIgnoredChat(jid) {
  return !jid || IGNORED_CHATS.includes(jid) || jid.endsWith('@newsletter');
}

/** Was the bot @mentioned in this message? */
function mentionsBot(msg, botNumbers) {
  const ctx = contextInfoOf(msg);
  const mentioned = ctx?.mentionedJid ?? [];
  return mentioned.some((jid) => botNumbers.includes(jidDigits(jid)));
}

/** Is this a reply to one of the bot's own messages? */
function repliesToBot(msg, botNumbers) {
  const ctx = contextInfoOf(msg);
  if (!ctx?.quotedMessage) return false;
  const candidates = [ctx.participant, ctx.remoteJid].filter(Boolean);
  return candidates.some((jid) => botNumbers.includes(jidDigits(jid)));
}

/** Remove "@2332..." mention tokens so the model sees a clean question. */
function stripMentions(text, botNumbers) {
  let out = text;
  for (const number of botNumbers) {
    out = out.split(`@${number}`).join(' ');
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

async function main() {
  logger.info(redacted(), 'starting whatsapp bot');
  for (const problem of configProblems()) logger.warn(problem);

  botState.data.startedAt = new Date().toISOString();
  botState.save();

  const assistant = createAssistant();

  const whatsapp = createWhatsApp({
    onMessage: async (msg) => {
      const chatJid = msg.key?.remoteJid;
      if (isIgnoredChat(chatJid)) return;

      const text = messageText(msg);
      const quoted = quotedInfoOf(msg);
      const hasImage = hasImageInMessage(msg) || Boolean(quoted?.hasImage);
      if (!text && !hasImage) return;

      const botNumbers = whatsapp.botNumbers();
      const identifiers = senderIdentifiers(msg);
      const isAdmin = identifiers.some((d) => config.adminNumbers.includes(d));
      const muted = isMuted(identifiers);
      const inGroup = isGroupJid(chatJid);
      const dmNotice = `👋 Hey! I'm a group-based bot — I only respond and send class/assignment alerts inside our WhatsApp course group(s).\n\n💡 *Need 1-on-1 help?* Type *${config.commandPrefix}session* in your course group to unlock a 10-minute private chat session with me (once per day)!`;

      // Check for active private 1-on-1 session in DMs
      const activeSession = !inGroup ? sessionManager.getActiveSession(identifiers, chatJid) : null;

      // --- Commands -------------------------------------------------------
      if (text.startsWith(config.commandPrefix)) {
        const parsedCmd = commands.parse(text);

        // In DMs, if user has an active session and wants to end it early
        if (!inGroup && activeSession?.active && ['end', 'stopsession'].includes(parsedCmd?.name)) {
          sessionManager.endSession(identifiers, chatJid);
          await whatsapp.sendNow(
            chatJid,
            `👋 *Session Ended*\n\nYour private session has been closed. You can request another session tomorrow from your course group, or continue chatting with me in the group!`,
            { quoted: msg },
          );
          return;
        }

        // In DMs without an active session, non-admins can only run /id; others get guidance.
        if (!inGroup && !isAdmin && !activeSession?.active && parsedCmd?.name !== 'id') {
          if (!muted) {
            if (parsedCmd?.name === 'session' || parsedCmd?.name === 'chat') {
              await whatsapp.sendNow(
                chatJid,
                `👋 To start a 10-minute private chat session, please send *${config.commandPrefix}session* inside your course WhatsApp group!`,
                { quoted: msg },
              );
            } else {
              await whatsapp.sendNow(chatJid, dmNotice, { quoted: msg });
            }
          }
          return;
        }

        const result = await commands.handle({ msg, chatJid, text, isAdmin });
        if (result === null || result === undefined) return;

        // /session request from a group
        if (typeof result === 'object' && 'sessionRequest' in result) {
          const senderRaw = senderJid(msg) || '';
          const dmJid = senderRaw.includes('@')
            ? senderRaw.split(':')[0] + (senderRaw.endsWith('@lid') ? '@lid' : '@s.whatsapp.net')
            : `${identifiers[0]}@s.whatsapp.net`;

          const check = sessionManager.canStartSession(identifiers);
          if (!check.allowed) {
            if (check.reason === 'active') {
              const remainingMins = Math.max(1, Math.ceil((check.remainingMs || 0) / 60000));
              await whatsapp.sendNow(
                chatJid,
                `⏳ You already have an active 1-on-1 session running right now! Check your DMs with me. It expires in about ${remainingMins} minute${remainingMins === 1 ? '' : 's'}.`,
                { quoted: msg },
              );
            } else {
              await whatsapp.sendNow(
                chatJid,
                `⚠️ You have already used your 10-minute private session for today. Each student gets 1 session per day. You can request another session tomorrow, or ask your questions here in the group using @${config.botName} or ${config.commandPrefix}ask!`,
                { quoted: msg },
              );
            }
            return;
          }

          const userKey = identifiers[0] || jidDigits(senderRaw) || senderRaw;
          sessionManager.startSession(userKey, dmJid, async () => {
            try {
              await whatsapp.sendNow(
                dmJid,
                `⏰ *Time's up!* Your 10-minute private chat session for today has ended. Hope that was helpful!\n\nYou can request another session tomorrow from your course group with *${config.commandPrefix}session*, or chat with me in the group anytime.`,
              );
            } catch (err) {
              logger.debug({ err: err.message }, 'could not send session expiration DM');
            }
          });

          await whatsapp.sendNow(
            chatJid,
            `✅ *1-on-1 Session Started!* I've sent you a direct message. You have *10 minutes* to chat with me privately in DMs.`,
            { quoted: msg },
          );

          await whatsapp.sendNow(
            dmJid,
            `👋 *Hello! Your 10-minute private chat session has started.*\n\nYou can now text me directly, ask questions, or send images here like a personal chatbot—no need to use ${config.commandPrefix}ask or tag me.\n\n⏰ *Time limit:* 10 minutes (1 session per day).\nType *${config.commandPrefix}end* anytime if you want to wrap up early.`,
          );
          return;
        }

        // /ask is routed through the same assistant path as an @mention.
        if (typeof result === 'object' && 'assistantQuestion' in result) {
          const images = hasImage ? await whatsapp.extractImages(msg) : [];
          await answer({
            chatJid,
            msg,
            question: result.assistantQuestion,
            quotedText: quoted?.text || '',
            images,
            identifiers,
            muted,
            isAdmin,
          });
          return;
        }

        await whatsapp.sendNow(chatJid, result, { quoted: msg });
        return;
      }

      // --- Direct Messages (non-commands) ---------------------------------
      if (!inGroup) {
        if (muted) return;

        // 1. Session just expired
        if (activeSession?.expired) {
          await whatsapp.sendNow(
            chatJid,
            `⏰ *Session Expired*\n\nYour 10-minute private chat session for today has ended. You can request another session tomorrow from your course WhatsApp group with *${config.commandPrefix}session*, or continue asking questions in the group!`,
            { quoted: msg },
          );
          return;
        }

        // 2. Active 1-on-1 chatbot session in progress!
        if (activeSession?.active) {
          const images = hasImage ? await whatsapp.extractImages(msg) : [];
          await answer({
            chatJid,
            msg,
            question: text || 'Please check this image and help me.',
            quotedText: quoted?.text || '',
            images,
            identifiers,
            muted,
            isAdmin: true, // grant unthrottled access during their allocated 10-minute private session
          });
          return;
        }

        // 3. No active session and not an admin
        if (!isAdmin) {
          await whatsapp.sendNow(chatJid, dmNotice, { quoted: msg });
          return;
        }
      }

      // --- Assistant triggers (group-only) --------------------------------
      // In groups: only reply on @mention or reply to bot.
      const triggered = mentionsBot(msg, botNumbers) || repliesToBot(msg, botNumbers);
      if (!triggered) return;

      const images = hasImage ? await whatsapp.extractImages(msg) : [];
      await answer({
        chatJid,
        msg,
        question: stripMentions(text, botNumbers),
        quotedText: quoted?.text || '',
        images,
        identifiers,
        muted,
        isAdmin,
      });
    },
  });

  const broadcaster = createBroadcaster({ whatsapp });
  const daily = createDaily({ whatsapp });
  const commands = createCommands({ whatsapp, broadcaster, assistant, daily });

  /** Shared assistant path for /ask, @mentions, DMs, and replies. */
  async function answer({
    chatJid,
    msg,
    question,
    quotedText = '',
    images = [],
    identifiers,
    muted,
    isAdmin = false,
  }) {
    // Muted users get silence, not an explanation.
    if (muted) {
      logger.debug({ chatJid }, 'muted user triggered the assistant, ignoring');
      return;
    }

    const userKey = identifiers[0] ?? senderJid(msg) ?? 'unknown';
    await whatsapp.showTyping(chatJid);

    const result = await assistant.ask({
      chatJid,
      userKey,
      question,
      quotedText,
      images,
      isAdmin,
    });

    if (result.ok) {
      await whatsapp.sendNow(chatJid, result.text, { quoted: msg });
      logger.info({ chatJid, group: isGroupJid(chatJid) }, 'assistant replied');
      return;
    }
    if (result.silent) return;
    if (result.notice) await whatsapp.sendNow(chatJid, result.notice, { quoted: msg });
  }

  const stopWatcher = startOutboxWatcher({
    onEvent: (record) => broadcaster.handleEvent(record),
  });

  await whatsapp.connect();

  // Load or sync timetable on startup
  if (!timetableManager.getEntries().length) {
    try {
      await timetableManager.sync();
    } catch (e) {
      logger.warn({ err: e.message }, 'initial timetable sync failed');
    }
  }

  // Periodic class reminder loop (checks every 60 seconds)
  const reminderTimer = setInterval(() => {
    timetableManager.checkAndDispatchAlerts({ whatsapp, broadcaster }).catch((err) => {
      logger.error({ err: err.message }, 'error in class reminder tick');
    });
    daily.tick().catch((err) => {
      logger.error({ err: err.message }, 'error in daily messages tick');
    });
  }, 60_000);

  const shutdown = (signal) => {
    logger.info({ signal }, 'shutting down');
    clearInterval(reminderTimer);
    stopWatcher();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  logger.error({ err: err.message, stack: err.stack }, 'fatal startup error');
  process.exit(1);
});
