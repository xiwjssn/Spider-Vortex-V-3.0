'use strict';

/**
 * Self-contained build report: no imports from utils/, so the file can be
 * dropped onto a running server through the dashboard command editor and
 * answer "has the newest code been installed?" immediately.
 *
 * It inspects the files that are actually on disk next to this command,
 * because that is what survives a deploy - not what happens to be cached
 * in the memory of a long-running process.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const startedAt = Date.now();

function read(relative) {
  try { return fs.readFileSync(path.join(root, relative), 'utf8'); }
  catch { return ''; }
}

function git(args) {
  try {
    return execFileSync('git', args, { cwd: root, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
  } catch { return ''; }
}

function commitInfo() {
  const hash = git(['rev-parse', '--short=7', 'HEAD']);
  if (hash) return { commit: hash, date: git(['log', '-1', '--format=%cI']) };
  const env = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT || '';
  return { commit: env ? env.slice(0, 7) : 'unknown', date: '' };
}

const CHECKS = [
  { key: 'fill-mode', label: 'وضع التعبئة (أي خروج = إضافة الرابط)', files: ['utils/memberGuard.js'], needles: ['setMode(', 'mode === \'any\''] },
  { key: 'unlock-by-link', label: 'حذف التثبيت بالرابط/الاسم', files: ['cmds/guard.js'], needles: ['resolveUserId(api, rest)'] },
  { key: 'self-warning', label: 'تحذير عند تثبيت حساب البوت', files: ['cmds/guard.js'], needles: ['حساب البوت نفسه'] },
  { key: 'debug-mode', label: 'وضع التشخيص (*قفل تشخيص)', files: ['utils/memberGuard.js'], needles: ['setDebug('] },
  { key: 'participant-filter', label: 'تجاهل الحساب إذا كان موجوداً أصلاً', files: ['utils/botRuntime.js'], needles: ['getParticipants'] }
];

function checks() {
  return CHECKS.map(check => {
    const ok = check.files.every(file => {
      const body = read(file);
      return body.length > 0 && check.needles.every(needle => body.includes(needle));
    });
    return { key: check.key, label: check.label, ok };
  });
}

function formatStamp(iso) {
  const date = iso ? new Date(iso) : new Date();
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('ar', {
      timeZone: 'Africa/Tripoli', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: true
    }).format(date);
  } catch { return date.toISOString(); }
}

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
  formatStamp,
  checks,
  name: 'نسخة',
  aliases: ['version', 'اصدار', 'إصدار', 'build'],
  description: 'يبيّن الكوميت الموجود على السيرفر والميزات المثبتة فعلاً',

  async execute(api, event) {
    const info = commitInfo();
    const state = event.runtime?.getState?.() || {};
    const results = checks();
    const lines = ['🧾 النسخة على السيرفر'];
    lines.push('• الكوميت: ' + (info.commit === 'unknown' ? 'غير معروف (ما فيه git)' : info.commit));
    if (info.date) lines.push('• تاريخ الكوميت: ' + formatStamp(info.date));
    lines.push('• مدة تشغيل البوت: ' + formatUptime(state.uptimeMs || Date.now() - startedAt));
    lines.push('• Node: ' + process.version);
    lines.push('', 'الميزات الموجودة في الملفات:');
    for (const check of results) {
      lines.push('• ' + check.label + ': ' + (check.ok ? 'موجودة ✅' : 'ناقصة ❌'));
    }
    const missing = results.filter(check => !check.ok).map(check => check.label);
    lines.push('');
    lines.push(missing.length
      ? '❌ ناقص على السيرفر: ' + missing.join(' + ')
      : '✅ كل ميزات آخر نسخة موجودة على السيرفر.');
    lines.push('• إن كانت الميزة موجودة لكن الأمر ما يستجيب: أعد تشغيل السيرفر (Restart) لتُحمّل الملفات في الذاكرة.');
    return api.sendMessage(lines.join('\n'), event.threadID, event.messageID);
  }
};
