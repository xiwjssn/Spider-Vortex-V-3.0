'use strict';

/**
 * *قوائم — numbered list of the account's private conversations.
 *
 * `*قوائم`          → list them
 * `*قوائم ٣`        → pick one (Arabic or Latin digits)
 * `*قوائم خروج`     → end remote control
 * `*خروج`           → same, handled by the DM-control glue
 *
 * After a pick, every command typed in the private chat with the bot runs
 * against that conversation with the exact same handlers as groups.
 */

const PICK_WORDS = ['خروج', 'إنهاء', 'انهاء', 'exit', 'stop'];

function toNumber(text) {
  const arabic = '٠١٢٣٤٥٦٧٨٩';
  const persian = '۰۱۲۳۴۵۶۷۸۹';
  const normalized = String(text || '').trim()
    .replace(/[٠-٩]/g, digit => String(arabic.indexOf(digit)))
    .replace(/[۰-۹]/g, digit => String(persian.indexOf(digit)));
  if (!/^\d{1,3}$/.test(normalized)) return null;
  return Number(normalized);
}

async function fetchPrivateThreads(runtime) {
  // Preferred: the runtime merges its seen-DM registry with the E2EE thread list
  // and the inbox (which only carries groups on this account).
  if (typeof runtime.listPrivateConversations === 'function') {
    const merged = await runtime.listPrivateConversations();
    if (Array.isArray(merged)) return merged;
  }
  const fallback = typeof runtime.listMessengerThreads === 'function'
    ? await runtime.listMessengerThreads('inbox')
    : [];
  return (Array.isArray(fallback) ? fallback : [])
    .filter(thread => thread && thread.isGroup !== true && /^\d{5,40}$/.test(String(thread.threadID || '')));
}

module.exports = {
  toNumber,
  fetchPrivateThreads,
  name: 'قوائم',
  aliases: ['قائمه', 'lists', 'list', 'خاص'],
  description: 'يعرض محادثات البوت الخاصة المرقّمة لتشغيل الأوامر داخلها',
  adminOnly: true,

  async execute(api, event) {
    const runtime = event.runtime;
    const dmControl = runtime?.dmControl;
    if (!dmControl) return api.sendMessage('⚠️ وحدة التحكم في الخاص غير محمّلة.', event.threadID, event.messageID);

    const sender = String(event.senderID || '');
    const arg = String((event.args || [])[0] || '').trim();

    if (PICK_WORDS.includes(arg.toLowerCase())) {
      const ended = dmControl.end(sender);
      return api.sendMessage(ended ? '👋 تم إنهاء التحكم عن بُعد.' : 'ℹ️ ما فيه جلسة تحكم مفتوحة.', event.threadID, event.messageID);
    }

    if (arg) {
      const choice = toNumber(arg);
      const info = dmControl.describe(sender);
      if (choice === null) {
        return api.sendMessage('⚠️ أرسل رقم المحادثة فقط، مثل: *قوائم ٢', event.threadID, event.messageID);
      }
      if (!info) {
        return api.sendMessage('⚠️ أرسل *قوائم أولاً لتظهر لك القائمة المرقّمة.', event.threadID, event.messageID);
      }
      const picked = dmControl.pick(sender, String(choice));
      if (!picked.ok) {
        return api.sendMessage(picked.reason === 'out-of-range'
          ? '⚠️ الرقم غير موجود. القائمة فيها ' + info.count + ' محادثة.'
          : '⚠️ أرسل *قوائم أولاً.', event.threadID, event.messageID);
      }
      return api.sendMessage(dmControl.confirmText(picked.target), event.threadID, event.messageID);
    }

    let threads = [];
    try {
      threads = await fetchPrivateThreads(runtime);
    } catch (error) {
      return api.sendMessage('⚠️ تعذّر جلب المحادثات: ' + String(error?.message || error).slice(0, 140), event.threadID, event.messageID);
    }
    const session = dmControl.offer(sender, threads);
    return api.sendMessage(dmControl.listText(session), event.threadID, event.messageID);
  },

  // A bare number right after the list selects the conversation, no prefix needed.
  async handleReply(api, event) {
    const dmControl = event.runtime?.dmControl;
    if (!dmControl) return false;
    const sender = String(event.senderID || '');
    if (!dmControl.isPicking(sender)) return false;
    const choice = toNumber(event.body);
    if (choice === null) return false;
    const picked = dmControl.pick(sender, String(choice));
    const info = dmControl.describe(sender);
    await api.sendMessage(picked.ok
      ? dmControl.confirmText(picked.target)
      : '⚠️ الرقم غير موجود. أرسل رقماً من ١ إلى ' + ((info && info.count) || 0) + '.', event.threadID);
    return true;
  }
};
