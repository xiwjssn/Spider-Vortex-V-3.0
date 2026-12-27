'use strict';

/**
 * Self-update from GitHub, for hosts whose panel refuses to pull.
 *
 * Downloads the repository tarball, compares every source file with the copy on
 * disk, and overwrites only what actually changed. `data/`, `node_modules/`,
 * `.git` and logs are never touched, so the session, locks and settings survive.
 *
 * Command files are reloaded immediately; changes inside `utils/` need a process
 * restart, which the reply says explicitly.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const https = require('node:https');
const { execFileSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const REPO = { owner: 'xiwjssn', name: 'Vortex-V2-XII', branch: 'main' };

const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'coverage', '.cache']);
const SKIP_FILES = [/\.log$/i, /\.appstate$/i, /^appstate.*\.json$/i, /^cookies.*\.json$/i, /^session.*\.json$/i, /\.tmp$/i, /\.bak$/i];

function archiveUrl(repo = REPO) {
  return `https://codeload.github.com/${repo.owner}/${repo.name}/tar.gz/refs/heads/${repo.branch}`;
}

function download(url, destination, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('redirect limit'));
    const request = https.get(url, { headers: { 'user-agent': 'vortex-selfupdate' }, timeout: 30000 }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        return download(response.headers.location, destination, redirects + 1).then(resolve, reject);
      }
      if (response.statusCode !== 200) {
        response.resume();
        return reject(new Error('HTTP ' + response.statusCode));
      }
      const out = fs.createWriteStream(destination);
      response.pipe(out);
      out.on('finish', () => out.close(() => resolve(destination)));
      out.on('error', reject);
    });
    request.on('timeout', () => request.destroy(new Error('timeout')));
    request.on('error', reject);
  });
}

function extract(tgz, into) {
  fs.mkdirSync(into, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', into, '--strip-components=1'], { timeout: 90000 });
}

function walk(directory, base = directory, files = []) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) { walk(full, base, files); continue; }
    if (!entry.isFile()) continue;
    if (SKIP_FILES.some(pattern => pattern.test(entry.name))) continue;
    files.push(path.relative(base, full));
  }
  return files;
}

function applyDirectory(sourceRoot, targetRoot) {
  const changed = [];
  const failed = [];
  for (const relative of walk(sourceRoot)) {
    const from = path.join(sourceRoot, relative);
    const to = path.join(targetRoot, relative);
    try {
      const incoming = fs.readFileSync(from);
      const current = fs.existsSync(to) ? fs.readFileSync(to) : null;
      if (current && current.equals(incoming)) continue;
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, incoming);
      changed.push(relative);
    } catch (error) {
      failed.push(relative + ': ' + String(error.message || error).slice(0, 60));
    }
  }
  return { changed, failed };
}

async function syncFromGitHub(options = {}) {
  const repo = options.repo || REPO;
  const target = options.target || ROOT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-sync-'));
  const tgz = path.join(work, 'main.tgz');
  try {
    await download(archiveUrl(repo), tgz);
    const grown = fs.statSync(tgz).size;
    if (grown < 5000) throw new Error('archive too small (' + grown + ' bytes)');
    const staging = path.join(work, 'src');
    extract(tgz, staging);
    const result = applyDirectory(staging, target);
    return { ...result, bytes: grown, repo };
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}

module.exports = {
  archiveUrl,
  applyDirectory,
  syncFromGitHub,
  walk,
  REPO,
  name: 'مزامنة',
  aliases: ['sync', 'selfupdate', 'تحديث_ذاتي', 'جلب'],
  description: 'ينزّل آخر نسخة من GitHub ويرفع الملفات المتغيرة مباشرة على السيرفر',
  adminOnly: true,

  async execute(api, event) {
    const threadID = event.threadID;
    const send = text => api.sendMessage(text, threadID, event.messageID);
    await send('⏳ جاري تنزيل آخر نسخة من GitHub ومقارنة الملفات…');
    try {
      const result = await syncFromGitHub();
      let reload = null;
      try { reload = event.runtime?.refreshCommands?.(); } catch { reload = null; }
      const lines = ['🔄 نتائج المزامنة'];
      lines.push('• حجم الأرشيف: ' + Math.round(result.bytes / 1024) + ' KB');
      lines.push('• الملفات المتغيّرة: ' + result.changed.length);
      if (result.changed.length) {
        for (const file of result.changed.slice(0, 15)) lines.push('  - ' + file);
        if (result.changed.length > 15) lines.push('  … و' + (result.changed.length - 15) + ' ملفاً آخر');
      }
      if (result.failed.length) {
        lines.push('• فشل: ' + result.failed.length);
        for (const item of result.failed.slice(0, 5)) lines.push('  ❌ ' + item);
      }
      if (reload) lines.push('• الأوامر المحمّلة الآن: ' + reload.count + ' (أخطاء: ' + reload.errors.length + ')');
      const touchedRuntime = result.changed.some(file => file.startsWith('utils/') || file === 'index.js');
      lines.push('');
      lines.push(touchedRuntime
        ? '⚠️ تغيّرت ملفات داخل utils/ — أعد تشغيل السيرفر (Restart) لتُحمّل، لأنها تُقرأ مرة واحدة عند الإقلاع.'
        : '✅ لا حاجة لإعادة تشغيل — التغييرات كلها في الأوامر وتم تحميلها.');
      if (!result.changed.length) lines.push('👍 السيرفر أصلاً على آخر نسخة — لا يوجد أي ملف مختلف.');
      await send(lines.join('\n'));
    } catch (error) {
      await send('❌ فشلت المزامنة: ' + String(error?.message || error).slice(0, 200) +
        '\nتحقق أن السيرفر عنده اتصال إنترنت، ثم أعد المحاولة.');
    }
  }
};
