'use strict';

/**
 * Private-chat (DM) control for the bot account.
 *
 * An Owner/Admin sends `*قوائم` to the bot in a private conversation. The bot
 * answers with the numbered list of the account's private conversations; the
 * admin replies with one number, and from that moment every command typed in
 * that DM is executed against the chosen conversation - same commands, same
 * code path as groups, only the target thread changes.
 *
 * No second library is involved: the Messenger client already receives DM
 * events and can send to user threads.
 */

const LIST_LIMIT = 30;
const DEFAULT_TTL_MS = 15 * 60 * 1000;

function isPrivateThread(event) {
  if (!event) return false;
  if (event.isGroup === true) return false;
  if (event.isGroup === false) return true;
  // FCA marks a 1:1 conversation with the thread id equal to the other person's id.
  return String(event.threadID || '') === String(event.senderID || '');
}

function threadLabel(thread) {
  const name = String(thread?.name || thread?.threadName || '').trim();
  if (name) return name.slice(0, 60);
  const participants = Array.isArray(thread?.participantIDs) ? thread.participantIDs.length : 0;
  return participants ? 'محادثة (' + participants + ' مشارك)' : 'محادثة';
}

class DmControl {
  constructor({ now = () => Date.now(), ttlMs = DEFAULT_TTL_MS } = {}) {
    this.now = now;
    this.ttlMs = ttlMs;
    this.sessions = new Map();
  }

  prune() {
    const now = this.now();
    for (const [key, session] of this.sessions) {
      if (now - session.at > this.ttlMs) this.sessions.delete(key);
    }
  }

  begin(senderID) {
    this.prune();
    const key = String(senderID || '');
    const session = { senderID: key, stage: 'picking', threads: [], target: null, at: this.now() };
    this.sessions.set(key, session);
    return session;
  }

  offer(senderID, threads) {
    const session = this.begin(senderID);
    session.threads = (Array.isArray(threads) ? threads : []).slice(0, LIST_LIMIT).map(thread => ({
      threadID: String(thread.threadID),
      name: threadLabel(thread),
      isGroup: thread.isGroup === true
    }));
    return session;
  }

  isPicking(senderID) {
    this.prune();
    return this.sessions.get(String(senderID || ''))?.stage === 'picking';
  }

  pick(senderID, body) {
    this.prune();
    const session = this.sessions.get(String(senderID || ''));
    if (!session || session.stage !== 'picking') return { ok: false, reason: 'no-session' };
    const match = String(body || '').trim().match(/^\d{1,2}$/);
    if (!match) return { ok: false, reason: 'bad-number' };
    const index = Number(match[0]);
    const target = session.threads[index - 1];
    if (!target) return { ok: false, reason: 'out-of-range' };
    session.stage = 'running';
    session.target = target;
    session.at = this.now();
    return { ok: true, target };
  }

  target(senderID) {
    this.prune();
    const session = this.sessions.get(String(senderID || ''));
    return session?.stage === 'running' ? session.target : null;
  }

  end(senderID) {
    return this.sessions.delete(String(senderID || ''));
  }

  describe(senderID) {
    const session = this.sessions.get(String(senderID || ''));
    if (!session) return null;
    return { stage: session.stage, target: session.target, count: session.threads.length, ageMs: this.now() - session.at };
  }

  listText(session) {
    if (!session.threads.length) {
      return '📭 ما لقيت محادثات خاصة في حساب البوت.\nتأكد أن الحساب متصل، ثم أرسل *قوائم مرة ثانية.';
    }
    const lines = ['🗂️ محادثات البوت الخاصة (' + session.threads.length + '):', ''];
    session.threads.forEach((thread, index) => {
      lines.push((index + 1) + '. ' + thread.name + (thread.isGroup ? ' · مجموعة' : ''));
    });
    lines.push('', 'أرسل رقم المحادثة فقط (١، ٢، ٣…) وسأخبرك بعدها كيف تشغّل الأوامر فيها.');
    return lines.join('\n');
  }

  confirmText(target) {
    return '✅ تم اختيار: ' + target.name + '\n' +
      'الآيدي: ' + target.threadID + '\n\n' +
      'من الآن كل أمر تكتبه هنا يُنفّذ في هذه المحادثة بنفس أوامر المجموعات.\n' +
      'مثال: ' + 'قفل وضع الكل' + '\n\n' +
      '• لتغيير المحادثة: *قوائم\n' +
      '• للإنهاء والعودة للخاص: *خروج';
  }
}

/**
 * Runtime glue: consumes the messages that belong to the DM-control flow.
 * Returns { handled: true } when the message was fully served here, or
 * { handled: false, event } with the event rewritten to the chosen thread.
 */
async function handleDmControl({ event, body, prefix, dmControl, listThreads, send, logger } = {}) {
  const sender = String(event?.senderID || '');
  const raw = String(body || '').trim();
  const bare = raw.startsWith(prefix) ? raw.slice(prefix.length).trim() : raw;
  const firstWord = (bare.split(/\s+/)[0] || '').toLowerCase();

  if (['قوائم', 'قائمه', 'lists', 'list'].includes(firstWord)) {
    try {
      const threads = await listThreads();
      const privateThreads = (Array.isArray(threads) ? threads : [])
        .filter(thread => thread && thread.isGroup !== true && /^\d{5,40}$/.test(String(thread.threadID)));
      const session = dmControl.offer(sender, privateThreads);
      await send(dmControl.listText(session));
    } catch (error) {
      await send('⚠️ تعذّر جلب المحادثات: ' + String(error?.message || error).slice(0, 140));
    }
    return { handled: true };
  }

  if (['خروج', 'انهاء', 'إنهاء', 'exit', 'stop'].includes(firstWord)) {
    const ended = dmControl.end(sender);
    await send(ended ? '👋 تم إنهاء التحكم عن بُعد. الأوامر في هذه المحادثة صارت عادية.' : 'ℹ️ لا توجد جلسة تحكم مفتوحة.');
    return { handled: true };
  }

  if (dmControl.isPicking(sender)) {
    const picked = dmControl.pick(sender, raw);
    const info = dmControl.describe(sender);
    await send(picked.ok
      ? dmControl.confirmText(picked.target)
      : picked.reason === 'out-of-range'
        ? '⚠️ الرقم غير موجود. أرسل رقماً من ١ إلى ' + ((info && info.count) || 0) + '.'
        : '⚠️ أرسل رقم المحادثة فقط (مثل ٢).');
    return { handled: true };
  }

  const target = dmControl.target(sender);
  if (!target) return { handled: false, event };
  // The command runs against the chosen conversation; the DM message id is
  // dropped because it cannot be quoted inside another thread.
  logger?.info?.('DM_CONTROL_ROUTE', { senderID: sender, target: target.threadID });
  return { handled: false, event: { ...event, threadID: target.threadID, messageID: null } };
}


/**
 * Merge every known source of 1:1 conversations into one list.
 *
 * Inbox listing only returns groups for this account (encrypted threads are
 * invisible to GraphQL), so the E2EE registry and the threads we have actually
 * seen a message from are the real sources.
 */
function mergePrivateThreads({ registry = [], e2eeIds = [], inboxThreads = [], userInfo = [] } = {}) {
  const isUid = value => /^\d{5,40}$/.test(String(value || ''));
  const byId = new Map();
  const add = (id, name) => {
    const key = String(id || '');
    if (!isUid(key)) return;
    const clean = String(name || '').trim().slice(0, 60);
    const seen = byId.get(key);
    if (!seen || (!seen.name && clean)) byId.set(key, { threadID: key, name: clean, isGroup: false });
  };

  for (const entry of registry || []) add(entry?.threadID ?? entry?.id, entry?.name);
  for (const id of e2eeIds || []) add(id, '');
  for (const thread of inboxThreads || []) {
    if (thread && thread.isGroup === true) continue;
    add(thread?.threadID, thread?.name);
  }
  for (const user of userInfo || []) {
    add(user?.userID ?? user?.id, user?.name || user?.fullName || user?.firstName);
  }

  return [...byId.values()].map(thread => ({
    ...thread,
    name: thread.name || 'محادثة ' + thread.threadID.slice(-4)
  }));
}

module.exports = { DmControl, mergePrivateThreads, isPrivateThread, threadLabel, handleDmControl, LIST_LIMIT, DEFAULT_TTL_MS };
