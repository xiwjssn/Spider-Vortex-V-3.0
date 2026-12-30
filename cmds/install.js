'use strict';

/**
 * Dependency installer for hosts without a working "npm install" button.
 * Runs npm inside the project directory and reports the tail of the output,
 * plus whether the optional E2EE library is resolvable afterwards.
 */

const path = require('node:path');
const { execFile } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
let running = false;

function runNpm(args, timeout = 280000) {
  return new Promise(resolve => {
    execFile('npm', args, { cwd: ROOT, timeout, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
      const output = String(stdout || '') + String(stderr || '');
      resolve({ ok: !error, output, error: error ? String(error.message || error) : '' });
    });
  });
}

function canResolve(name) {
  try { require.resolve(name, { paths: [ROOT] }); return true; }
  catch { return false; }
}

module.exports = {
  name: 'تركيب',
  aliases: ['install', 'npm'],
  description: 'يثبّت اعتماديات المشروع (بما فيها مكتبة الخاص E2EE) من داخل البوت',
  adminOnly: true,

  async execute(api, event) {
    const threadID = event.threadID;
    const send = text => api.sendMessage(text, threadID, event.messageID);
    const mode = String(event.args?.[0] || '').toLowerCase();

    if (['فحص', 'check', 'حالة'].includes(mode)) {
      return send('📦 فحص المكتبات:\n' +
        '• messengerlibmob (خاص مشفّر): ' + (canResolve('messengerlibmob') ? 'مثبتة ✅' : 'غير مثبتة ❌') +
        '\n• fca-nx (مجموعات): ' + (canResolve('fca-nx') ? 'مثبتة ✅' : 'غير مثبتة ❌') +
        '\n\nللتركيب: *تركيب');
    }

    if (running) return send('⏳ عملية تركيب شغّالة أصلاً، انتظر لين تخلص.');
    running = true;
    try {
      await send('⏳ جاري تثبيت الاعتماديات من npm… قد يأخذ دقيقة أو دقيقتين.');
      const result = await runNpm(['install', '--omit=dev', '--no-audit', '--no-fund']);
      const tail = result.output.trim().split('\n').slice(-12).join('\n').slice(-900);
      const e2ee = canResolve('messengerlibmob');
      const lines = ['📦 نتيجة التركيب: ' + (result.ok ? 'نجح ✅' : 'فشل ❌')];
      if (tail) lines.push('', tail);
      lines.push('', '• مكتبة الخاص المشفّر (messengerlibmob): ' + (e2ee ? 'مثبتة ✅' : 'غير مثبتة ❌'));
      lines.push(e2ee
        ? 'أعد تشغيل السيرفر (Restart) لتُحمّل، ثم أرسل *نسخة.'
        : 'لو فشل تثبيتها من GitHub، جرّب زر «تثبيت الاعتماديات npm» في لوحة Wispbyte.');
      if (!result.ok && result.error) lines.push('', 'الخطأ: ' + result.error.slice(0, 200));
      return send(lines.join('\n'));
    } catch (error) {
      return send('❌ خطأ غير متوقع: ' + String(error?.message || error).slice(0, 180));
    } finally {
      running = false;
    }
  }
};
