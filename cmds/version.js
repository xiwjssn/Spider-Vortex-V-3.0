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

const FP_SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'coverage', '.cache', 'uploads']);
const FP_EXT = /\.(js|json|md|html|css|sql|yml|yaml)$/i;

function fingerprintFiles(base, directory = base, files = []) {
  let entries = [];
  try { entries = require('node:fs').readdirSync(directory, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    if (FP_SKIP_DIRS.has(entry.name)) continue;
    const full = require('node:path').join(directory, entry.name);
    if (entry.isDirectory()) { fingerprintFiles(base, full, files); continue; }
    if (!entry.isFile() || !FP_EXT.test(entry.name)) continue;
    files.push(require('node:path').relative(base, full).split(require('node:path').sep).join('/'));
  }
  return files;
}

function fingerprint(base = require('node:path').join(__dirname, '..')) {
  const fs = require('node:fs');
  const path = require('node:path');
  const crypto = require('node:crypto');
  const list = fingerprintFiles(base).sort();
  const hash = crypto.createHash('sha1');
  for (const relative of list) {
    try {
      hash.update(relative).update('\0').update(crypto.createHash('sha1').update(fs.readFileSync(path.join(base, relative))).digest('hex')).update('\n');
    } catch {}
  }
  return hash.digest('hex').slice(0, 7);
}

const CHECKS = [
  { key: 'fill-mode', label: 'وضع التعبئة (أي خروج = إضافة الرابط)', files: ['utils/memberGuard.js'], needles: ['setMode(', 'mode === \'any\''] },
  { key: 'unlock-by-link', label: 'حذف التثبيت بالرابط/الاسم', files: ['cmds/guard.js'], needles: ['resolveUserId(api, rest)'] },
  { key: 'self-warning', label: 'تحذير عند تثبيت حساب البوت', files: ['cmds/guard.js'], needles: ['حساب البوت نفسه'] },
  { key: 'debug-mode', label: 'وضع التشخيص (*قفل تشخيص)', files: ['utils/memberGuard.js'], needles: ['setDebug('] },
  { key: 'participant-filter', label: 'تجاهل الحساب إذا كان موجوداً أصلاً', files: ['utils/botRuntime.js'], needles: ['getParticipants'] },
  { key: 'e2ee-dm', label: 'قناة الخاص المشفّر (E2EE)', files: ['utils/e2eeDm.js'], needles: ['MessengerClient', 'registerDevice'] }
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
  fingerprint,
  name: 'نسخة',
  aliases: ['version', 'اصدار', 'إصدار', 'build'],
  description: 'يبيّن الكوميت الموجود على السيرفر والميزات المثبتة فعلاً',

  async execute(api, event) {
    const info = commitInfo();
    const state = event.runtime?.getState?.() || {};
    const results = checks();
    const lines = ['🧾 النسخة على السيرفر'];
    const print = fingerprint();
    lines.push('• الكوميت: ' + (info.commit === 'unknown' ? 'غير معروف (السيرفر ما عنده git)' : info.commit));
    lines.push('• بصمة الملفات: ' + print + ' (تتغير إذا تغيّر أي ملف)');
    if (info.date) lines.push('• تاريخ الكوميت: ' + formatStamp(info.date));
    lines.push('• مدة تشغيل البوت: ' + formatUptime(state.uptimeMs || Date.now() - startedAt));
    lines.push('• Node: ' + process.version);
    lines.push('', 'الميزات الموجودة في الملفات:');
    for (const check of results) {
      lines.push('• ' + check.label + ': ' + (check.ok ? 'موجودة ✅' : 'ناقصة ❌'));
    }
    const e2ee = state.e2eeDm || {};
    const lane = e2ee.lane === 'fca-nx' ? ' · محرّك fca-nx' : '';
    lines.push('', 'قناة الخاص (E2EE) الآن: ' + (e2ee.connected
      ? 'متصلة ✅' + lane
      : e2ee.available === false
        ? 'المكتبة غير مثبتة ❌'
        : 'غير متصلة ❌' + (e2ee.lastError ? ' — ' + String(e2ee.lastError).slice(0, 80) : '') + lane));
    const missing = results.filter(check => !check.ok).map(check => check.label);
    lines.push('');
    lines.push(missing.length
      ? '❌ ناقص على السيرفر: ' + missing.join(' + ')
      : '✅ كل ميزات آخر نسخة موجودة على السيرفر.');
    lines.push('• إن كانت الميزة موجودة لكن الأمر ما يستجيب: أعد تشغيل السيرفر (Restart) لتُحمّل الملفات في الذاكرة.');
    return api.sendMessage(lines.join('\n'), event.threadID, event.messageID);
  }
};
