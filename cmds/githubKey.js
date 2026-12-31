'use strict';

/**
 * Save a GitHub access token for `*مزامنة` without any terminal or env var.
 *
 * The repository is private, so the anonymous tarball URL answers 404. An
 * owner sends the key once in a private chat; it is stored in data/sync.json
 * (mode 0600, never in the repo) and the message that carried it is deleted.
 */

const { readSyncSettings, writeSyncSettings, maskToken } = require('./sync');

function looksLikeToken(value) {
  const text = String(value || '').trim();
  return /^(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})$/.test(text);
}

module.exports = {
  name: 'مفتاح',
  aliases: ['token', 'github', 'توكن'],
  description: 'يحفظ مفتاح GitHub لمزامنة المستودع الخاص (بالخاص فقط)',
  adminOnly: true,
  looksLikeToken,

  async execute(api, event) {
    const threadID = event.threadID;
    const send = text => api.sendMessage(text, threadID, event.messageID);
    if (event.isGroup) return send('🔒 أرسل هذا الأمر في الخاص فقط — المفتاح سرّي.');
    if (!event.isOwner) return send('🔒 هذا الأمر للمالك فقط.');

    const raw = (event.args || []).join(' ').trim();
    if (!raw) {
      const settings = readSyncSettings();
      if (settings.token) {
        return send('🔑 مفتاح GitHub محفوظ: ' + maskToken(settings.token) +
          '\nآخر تحديث: ' + (settings.updatedAt || '—') +
          '\nلمشاهدته أو تغييره: أنشئ مفتاحاً جديداً وأرسل *مفتاح <المفتاح>.');
      }
      return send('🔑 لا يوجد مفتاح GitHub محفوظ.\n' +
        'لأن المستودع خاص، *مزامنة تحتاج مفتاحاً:\n' +
        '1) GitHub → Settings → Developer settings → Personal access tokens → Fine-grained tokens\n' +
        '2) Repository access: اختر مستودع البوت فقط\n' +
        '3) Permissions → Contents: Read-only\n' +
        '4) انسخ المفتاح وأرسله هنا: *مفتاح github_pat_...\n' +
        'أو اجعل المستودع عاماً (Settings → General → Change visibility → Public) ولا تحتاج مفتاحاً إطلاقاً.');
    }

    // Accept the key with or without the "*مفتاح" prefix left in the args.
    const candidate = raw.replace(/^\*?(مفتاح|token|github|توكن)\s*/i, '').trim();
    if (!looksLikeToken(candidate)) {
      return send('❌ هذا لا يبدو مفتاح GitHub صالحاً.\n' +
        'المفتاح يبدأ بـ github_pat_ أو ghp_ وأطواله 20+ حرفاً.\n' +
        'لو نسخته من GitHub تأكد أنك نسخته كاملاً بدون مسافات.');
    }

    try {
      writeSyncSettings({ token: candidate });
    } catch (error) {
      return send('❌ تعذّر حفظ المفتاح: ' + String(error?.message || error).slice(0, 160));
    }

    // Never leave the secret lying in the conversation.
    try {
      if (typeof api.unsendMessage === 'function' && event.messageID) await api.unsendMessage(event.messageID);
    } catch { /* not all clients expose unsend */ }

    return send('✅ تم حفظ مفتاح GitHub (' + maskToken(candidate) + ').\n' +
      'الآن أرسل *مزامنة وسيعمل التنزيل من المستودع الخاص.');
  }
};
