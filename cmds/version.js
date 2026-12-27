'use strict';

const buildInfo = require('../utils/buildInfo');

function formatUptime(milliseconds) {
  const seconds = Math.max(0, Math.floor(Number(milliseconds || 0) / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const parts = [];
  if (days) parts.push(days + ' يوم');
  if (hours) parts.push(hours + ' ساعة');
  if (minutes) parts.push(minutes + ' دقيقة');
  if (!days && !hours) parts.push((seconds % 60) + ' ثانية');
  return parts.join(' و ');
}

module.exports = {
  formatUptime,
  name: 'نسخة',
  aliases: ['version', 'اصدار', 'إصدار', 'build', 'تحديث'],
  description: 'يبيّن النسخة المشغّلة فعلياً على السيرفر وما إذا كانت أحدث الميزات مثبتة',

  async execute(api, event) {
    const build = buildInfo.getBuild();
    const state = event.runtime?.getState?.() || {};
    const lines = ['🧾 النسخة المشغّلة على السيرفر'];
    lines.push('• الكوميت: ' + (build.commit === 'unknown' ? 'غير معروف (السيرفر ما عنده git)' : build.commit));
    if (build.commitDate) lines.push('• تاريخ الكوميت: ' + buildInfo.formatStamp(build.commitDate));
    lines.push('• شُغّل السيرفر: ' + buildInfo.formatStamp(build.startedAtIso));
    lines.push('• مدة التشغيل: ' + formatUptime(state.uptimeMs || Date.now() - build.startedAt));
    lines.push('• Node: ' + build.node);
    lines.push('', 'الميزات في هذه النسخة:');
    for (const feature of build.features) {
      lines.push('• ' + feature.label + ': ' + (feature.ok ? 'موجودة ✅' : 'غير موجودة ❌'));
    }
    const ready = build.features.find(feature => feature.key === 'fill-mode')?.ok;
    lines.push('');
    lines.push(ready
      ? '✅ آخر نسخة مثبتة — أرسل *قفل وضع الكل لتشغيل التعبئة.'
      : '❌ النسخة القديمة ما زالت تعمل — اسحب الكوميت الجديد من تبويب GitHub في Wispbyte ثم أعد التشغيل.');
    return api.sendMessage(lines.join('\n'), event.threadID, event.messageID);
  }
};
