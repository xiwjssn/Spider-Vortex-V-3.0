'use strict';

const { parseProfileReference, normalizeUid } = require('../utils/memberGuard');

async function resolveUserId(api, reference) {
  const parsed = parseProfileReference(reference);
  if (parsed.uid) return { uid: parsed.uid, how: 'id' };
  if (parsed.username) {
    if (typeof api?.getUserID !== 'function') {
      throw new Error('هذا الإصدار لا يدعم تحويل اسم المستخدم — استخدم رابط profile.php?id=... أو الآيدي الرقمي.');
    }
    const result = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('انتهت مهلة تحويل اسم المستخدم')), 12000);
      try {
        api.getUserID(parsed.username, (error, value) => {
          clearTimeout(timer);
          if (error) reject(error instanceof Error ? error : new Error(String(error)));
          else resolve(value);
        });
      } catch (error) {
        clearTimeout(timer);
        reject(error);
      }
    });
    const uid = normalizeUid(result);
    if (!uid) throw new Error('لم أستطع استخراج آيدي من هذا الاسم.');
    return { uid, how: 'username' };
  }
  const reasons = {
    empty: 'لم تُرسل رابطاً أو آيدي.',
    'numeric-too-short': 'الآيدي قصير جداً — أرسل الآيدي الكامل أو رابط الملف الشخصي.',
    'invalid-url': 'الرابط غير صالح.',
    'unsupported-host': 'الرابط ليس من فيسبوك.',
    'invalid-id': 'الرابط لا يحتوي آيدي صالحاً.',
    'no-profile-in-url': 'لم أجد ملفاً شخصياً في هذا الرابط.',
    unrecognised: 'صيغة غير مفهومة.'
  };
  throw new Error(reasons[parsed.error] || 'لم أفهم المرجع المطلوب.');
}

function formatAge(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return ms + ' ms';
  return (ms / 1000).toFixed(2) + ' ث';
}

module.exports = {
  name: 'قفل',
  aliases: ['guard', 'قفل_اضافة'],
  description: 'تثبيت أعضاء في المجموعة: يعيد إضافتهم لحظة خروجهم',
  adminOnly: true,

  async execute(api, event) {
    const guard = event.runtime?.memberGuard;
    const threadID = String(event.threadID || '');
    const reply = text => api.sendMessage(text, threadID, event.messageID);
    if (!guard) return reply('⚠️ حماية الأعضاء غير متاحة في هذه الجلسة.');

    const args = Array.isArray(event.args) ? event.args.slice() : [];
    const sub = String(args.shift() || 'حالة').toLowerCase();
    const rest = args.join(' ').trim();

    // Accept a tagged mention as the reference when no text was typed.
    const mentionUid = event.mentions && typeof event.mentions === 'object'
      ? normalizeUid(Object.values(event.mentions)[0])
      : '';

    if (['اضافة', 'أضف', 'add', 'lock'].includes(sub)) {
      // Trailing keyword decides the lifetime of the lock:
      //   مرة / لمرة / once   -> forgotten right after the account is added
      //   دائم / دايم / keep  -> stays in the list and keeps being re-added
      const words = rest.split(/\s+/).filter(Boolean);
      const last = String(words[words.length - 1] || '').toLowerCase();
      const onceWords = ['مرة', 'لمرة', 'مره', 'لمره', 'once', 'one'];
      const keepWords = ['دائم', 'دايم', 'دائمة', 'keep', 'always'];
      let onceFlag = null;
      if (onceWords.includes(last)) { onceFlag = true; words.pop(); }
      else if (keepWords.includes(last)) { onceFlag = false; words.pop(); }
      const reference = words.join(' ').trim();
      if (!reference && !mentionUid) {
        return reply('📌 الاستخدام:\n*قفل اضافة <رابط الملف الشخصي أو الآيدي> [مرة|دائم]\n' +
          '• في وضع التعبئة الافتراضي «مرة»: الحساب يُضاف مرة واحدة ثم يُحذف من القائمة تلقائياً.\n' +
          '• أضف كلمة «دائم» ليُعاد كل مرة.\nمثال:\n*قفل اضافة https://www.facebook.com/profile.php?id=100012345678 مرة');
      }
      try {
        const resolved = mentionUid ? { uid: mentionUid, how: 'mention' } : await resolveUserId(api, reference);
        const mode = guard.getMode(threadID);
        // Fill mode is one-shot by default: the account is used once, reported, then forgotten.
        const once = onceFlag === null ? mode === 'any' : onceFlag;
        const record = guard.lock(threadID, resolved.uid, { addedBy: String(event.senderID || ''), once });
        const total = guard.listLocked(threadID).length;
        let selfUid = '';
        try { selfUid = String(api.getCurrentUserID?.() || ''); } catch { selfUid = ''; }
        const isSelf = selfUid && record.uid === selfUid;
        return reply('🔒 تم تثبيت العضو\n' +
          '• الآيدي: ' + record.uid + '\n' +
          '• الطريقة: ' + resolved.how + '\n' +
          '• المثبّتون في هذه المجموعة: ' + total + '\n' +
          '• الوضع: ' + (mode === 'any' ? 'تعبئة — يُضاف عند خروج أي عضو' : 'حسب الخروج — يُعاد عند خروجه هو') + '\n' +
          '• المدة: ' + (once ? 'لمرة واحدة — يُحذف تلقائياً بعد الإضافة' : 'دائم — يبقى في القائمة') + '\n\n' +
          (mode === 'any'
            ? 'سيُضاف هذا الحساب فور خروج أي عضو من المجموعة (لا يشترط أن يكون هو الخارج).'
            : 'سيُعاد فوراً إلى المجموعة عند خروجه أو إزاحته.') +
          (isSelf
            ? '\n\n⚠️ تنبيه: هذا هو حساب البوت نفسه (' + selfUid + ').\nالبوت ما يقدر يضيف نفسه — لازم تثبّت حساباً آخر هو الذي تريد إضافته، أو حوّل الوضع إلى *قفل وضع الكل وأبقِ الرابط لحساب مختلف.'
            : '') +
          (mode === 'target' && !isSelf
            ? '\n\n💡 تريد إضافته عند خروج أي شخص آخر؟ أرسل: *قفل وضع الكل'
            : ''));
      } catch (error) {
        return reply('❌ فشل التثبيت: ' + String(error?.message || error).slice(0, 160));
      }
    }

    if (['حذف', 'ازالة', 'إزالة', 'remove', 'unlock'].includes(sub)) {
      if (!rest && !mentionUid) {
        const targets = guard.listLocked(threadID);
        return reply(targets.length
          ? '📌 الاستخدام: *قفل حذف <الآيدي أو الرابط>\nولحذف الكل: *قفل مسح\n\nالمثبّتون حالياً:\n' +
            targets.slice(0, 20).map((target, index) => (index + 1) + '. ' + target.uid).join('\n')
          : '📭 لا يوجد أعضاء مثبّتون في هذه المجموعة — القائمة نظيفة.');
      }
      let uid = mentionUid || normalizeUid(rest.split(/\s+/)[0]) || '';
      if (!uid) {
        try { uid = (await resolveUserId(api, rest)).uid; }
        catch (error) { return reply('❌ ' + String(error?.message || error).slice(0, 160)); }
      }
      const removed = guard.unlock(threadID, uid);
      if (!removed) {
        return reply('⚠️ الحساب ' + uid + ' غير مثبّت في هذه المجموعة.\nلمعرفة المثبّتين: *قفل قائمة');
      }
      const left = guard.listLocked(threadID).length;
      return reply('🔓 أُزيل التثبيت عن: ' + removed + '\n• المتبقي في هذه المجموعة: ' + left +
        (left ? '' : '\n✅ القائمة صارت فارغة — البوت لن يضيف أحداً هنا.'));
    }

    if (['قائمة', 'list'].includes(sub)) {
      const targets = guard.listLocked(threadID);
      if (!targets.length) return reply('📭 لا يوجد أعضاء مثبّتون في هذه المجموعة.');
      const lines = targets.slice(0, 30).map((target, index) =>
        (index + 1) + '. ' + target.uid + (target.name ? ' — ' + target.name : '') +
        ' (إعادات: ' + (target.readds || 0) + (target.once ? ' · مرة واحدة' : '') + ')');
      return reply('🔒 الأعضاء المثبّتون (' + targets.length + '):\n' + lines.join('\n'));
    }

    if (['وضع', 'mode'].includes(sub)) {
      const value = String(args[0] || '').toLowerCase();
      const any = ['الكل', 'كل', 'any', 'تعبئة', 'تعبئه', 'fill'].includes(value);
      const only = ['الخروج', 'الخروج', 'خروج', 'target', 'reactive', 'الشخص'].includes(value);
      if (!any && !only) {
        const current = guard.getMode(threadID);
        return reply('⚙️ الوضع الحالي: ' + (current === 'any' ? 'تعبئة — عند خروج أي عضو يُضاف حساب الرابط' : 'حسب الخروج — يُعاد العضو المثبّت فقط إذا خرج هو') +
          '\n\n• *قفل وضع الكل ← تعبئة: أي خروج = إضافة حساب الرابط\n• *قفل وضع الخروج ← الوضع الافتراضي');
      }
      const mode = guard.setMode(threadID, any ? 'any' : 'target');
      return reply(mode === 'any'
        ? '✅ الوضع: تعبئة (الكل)\nسيُضاف حساب الرابط فور خروج أي عضو من المجموعة، حتى لو لم يكن هو من خرج.'
        : '✅ الوضع: حسب الخروج\nسيُعاد العضو المثبّت فقط عندما يخرج هو نفسه.');
    }

    if (['تشخيص', 'debug'].includes(sub)) {
      const arg = String(args[0] || '').toLowerCase();
      const enable = ['on', '1', 'تشغيل', 'نعم', 'true'].includes(arg);
      const disable = ['off', '0', 'ايقاف', 'إيقاف', 'لا', 'false'].includes(arg);
      if (!enable && !disable) {
        const state = guard.status();
        return reply('🔍 وضع التشخيص: ' + (state.debug ? 'مُفعّل' : 'مُعطّل') +
          '\nللتشغيل: *قفل تشخيص on' +
          '\nللإيقاف: *قفل تشخيص off' +
          '\n\nعند التفعيل سأرسل في المجموعة سطراً عند كل حدث خروج، لأعرف هل يصل الحدث من فيسبوك أم لا.');
      }
      const value = guard.setDebug(enable);
      return reply(value
        ? '✅ وضع التشخيص مُفعّل — سأرسل هنا سطراً عند كل خروج عضو، مثبّتاً كان أو لا.'
        : '⏹️ وضع التشخيص مُعطّل.');
    }

    if (['اعادة', 'إعادة', 'readd', 'force'].includes(sub)) {
      const locked = guard.listLocked(threadID);
      if (!locked.length) return reply('📭 لا يوجد أعضاء مثبّتون في هذه المجموعة.');
      if (typeof api.addUserToGroup !== 'function') {
        return reply('❌ هذا الإصدار لا يوفّر addUserToGroup — لا يمكن الإضافة إطلاقاً.');
      }
      let participants = [];
      try {
        const info = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('انتهت المهلة')), 12000);
          try {
            api.getThreadInfo(threadID, (error, value) => {
              clearTimeout(timer);
              error ? reject(error instanceof Error ? error : new Error(String(error))) : resolve(value);
            });
          } catch (error) { clearTimeout(timer); reject(error); }
        });
        participants = Array.isArray(info?.participantIDs) ? info.participantIDs.map(String) : [];
      } catch (error) {
        return reply('❌ تعذّر قراءة أعضاء المجموعة: ' + String(error?.message || error).slice(0, 90));
      }
      const missing = locked.map(target => target.uid).filter(uid => !participants.includes(uid));
      if (!missing.length) return reply('✅ كل الأعضاء المثبّتين موجودون في المجموعة حالياً.');
      const results = [];
      for (const uid of missing.slice(0, 5)) {
        const startedAt = Date.now();
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('انتهت المهلة')), 15000);
            try {
              api.addUserToGroup(uid, threadID, (error, value) => {
                clearTimeout(timer);
                error ? reject(error instanceof Error ? error : new Error(String(error))) : resolve(value);
              });
            } catch (error) { clearTimeout(timer); reject(error); }
          });
          results.push('✅ ' + uid + ' — ' + (Date.now() - startedAt) + ' ms');
        } catch (error) {
          results.push('❌ ' + uid + ' — ' + String(error?.message || error).slice(0, 90));
        }
        await new Promise(resolve => setTimeout(resolve, 1200));
      }
      return reply('🔁 محاولة إعادة يدوية (' + missing.length + ' خارج المجموعة):\n' + results.join('\n'));
    }

    if (['فحص', 'check', 'diag', 'تشخيص'].includes(sub)) {
      const lines = ['🔎 فحص حماية الأعضاء'];
      lines.push('• معرّف المجموعة (threadID): ' + threadID + ' ← استخدمه في صفحة «قفل الأعضاء» بالواجهة');
      lines.push('• إضافة الأعضاء (addUserToGroup): ' +
        (typeof api.addUserToGroup === 'function' ? 'متاحة ✅' : 'غير متاحة ❌'));
      let selfUid = '';
      try { selfUid = String(api.getCurrentUserID?.() || ''); } catch { selfUid = ''; }
      if (selfUid) lines.push('• حساب البوت: ' + selfUid);
      const locked = guard.listLocked(threadID);
      lines.push('• المثبّتون في هذه المجموعة: ' + locked.length);
      if (selfUid && locked.some(target => target.uid === selfUid)) {
        lines.push('⚠️ حساب البوت نفسه مثبّت — لا يستطيع إضافة نفسه إذا خرج!');
      }
      try {
        const info = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('انتهت المهلة')), 12000);
          try {
            api.getThreadInfo(threadID, (error, value) => {
              clearTimeout(timer);
              error ? reject(error instanceof Error ? error : new Error(String(error))) : resolve(value);
            });
          } catch (error) { clearTimeout(timer); reject(error); }
        });
        const participants = Array.isArray(info?.participantIDs) ? info.participantIDs.map(String) : [];
        if (participants.length) lines.push('• عدد الأعضاء: ' + participants.length);
        const admins = (info?.adminIDs || []).map(entry => String(entry?.uid || entry));
        if (selfUid && admins.length) {
          lines.push('• البوت أدمن في المجموعة: ' + (admins.includes(selfUid) ? 'نعم ✅' : 'لا ❌ (قد تفشل الإضافة)'));
        }
        if (participants.length) {
          const outside = locked.filter(target => !participants.includes(target.uid)).map(target => target.uid);
          if (outside.length) lines.push('• مثبّتون خارج المجموعة الآن: ' + outside.join(', '));
        }
      } catch (error) {
        lines.push('• تعذّر قراءة معلومات المجموعة: ' + String(error?.message || error).slice(0, 90));
      }
      lines.push('', 'الأوامر: اضافة | وضع | حذف | قائمة | اعادة | فحص | تشخيص | حالة');
      return reply(lines.join('\n'));
    }

    if (['مسح', 'تفريغ', 'clear'].includes(sub)) {
      const count = guard.clearThread(threadID);
      return reply('🧹 أُزيل تثبيت ' + count + ' عضو من هذه المجموعة.');
    }

    // default: status
    const status = guard.status();
    const last = status.lastReport;
    const lines = [
      '🛡️ حالة حماية الأعضاء',
      '• المجموعات المفعّلة: ' + status.threads,
      '• الأعضاء المثبّتون كلياً: ' + status.locks,
      '• إعادات ناجحة: ' + status.totalReadds,
      '• الوضع في هذه المجموعة: ' + (guard.getMode(threadID) === 'any' ? 'تعبئة (أي خروج)' : 'حسب الخروج'),
      '• قاطع الأمان: ' + (status.circuitOpen ? 'مفتوح (إيقاف مؤقت بعد فشل متكرر)' : 'سليم')
    ];
    if (last) {
      lines.push('• آخر محاولة: ' + (last.ok ? '✅ نجحت' : '❌ فشلت') +
        ' — زمن الاستجابة: ' + formatAge(last.reactionMs) +
        ' — محاولات: ' + last.attempts);
    }
    lines.push('', 'الأوامر: اضافة <رابط> | حذف <آيدي> | قائمة | اعادة | مسح | فحص');
    return reply(lines.join('\n'));
  }
};
