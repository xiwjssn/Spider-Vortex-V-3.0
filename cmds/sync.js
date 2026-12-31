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
const SETTINGS_FILE = path.join(ROOT, 'data', 'sync.json');

const SKIP_DIRS = new Set(['.git', 'node_modules', 'data', 'coverage', '.cache']);
const SKIP_FILES = [/\.log$/i, /\.appstate$/i, /^appstate.*\.json$/i, /^cookies.*\.json$/i, /^session.*\.json$/i, /\.tmp$/i, /\.bak$/i];

function archiveUrl(repo = REPO) {
  return `https://codeload.github.com/${repo.owner}/${repo.name}/tar.gz/refs/heads/${repo.branch}`;
}

// The token route: works for a private repository, which the plain codeload URL
// answers with HTTP 404 (GitHub hides private repos from anonymous callers).
function apiTarballUrl(repo = REPO) {
  return `https://api.github.com/repos/${repo.owner}/${repo.name}/tarball/${repo.branch}`;
}

function readSyncSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    return {
      token: typeof raw?.token === 'string' ? raw.token.trim() : '',
      updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : null
    };
  } catch { return { token: '', updatedAt: null }; }
}

function writeSyncSettings(patch = {}) {
  const current = readSyncSettings();
  const next = {
    token: Object.prototype.hasOwnProperty.call(patch, 'token') ? String(patch.token || '').trim() : current.token,
    updatedAt: new Date().toISOString()
  };
  fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(next, null, 2), { mode: 0o600 });
  return { token: next.token, updatedAt: next.updatedAt };
}

function maskToken(token) {
  const value = String(token || '');
  if (value.length < 8) return value ? '••••' : '';
  return '••••' + value.slice(-4);
}

function download(url, destination, redirects = 0, token = '') {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('redirect limit'));
    const headers = { 'user-agent': 'vortex-selfupdate' };
    // GitHub only accepts the header on its own hosts; never leak a token to
    // codeload's redirect target.
    if (token && /^https:\/\/(api\.)?github\.com\//.test(url)) {
      headers.authorization = 'Bearer ' + token;
      headers.accept = 'application/vnd.github+json';
    }
    const request = https.get(url, { headers, timeout: 45000 }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        return download(response.headers.location, destination, redirects + 1, token).then(resolve, reject);
      }
      if (response.statusCode !== 200) {
        response.resume();
        const error = new Error('HTTP ' + response.statusCode);
        error.statusCode = response.statusCode;
        return reject(error);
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

/**
 * Turn a failed download into an Arabic sentence the owner can act on instead of
 * a bare "HTTP 404 ... check your internet".
 */
function explainDownloadError(error, { repo = REPO, usedToken = false } = {}) {
  const code = error && error.statusCode;
  if (code === 404) {
    return usedToken
      ? 'المستودع أو الفرع غير موجود (404). تحقق من اسم المستودع والفرع، أو أن المفتاح يملك صلاحية قراءة المحتوى.'
      : 'GitHub لا يسمح بتنزيل هذا المستودع مجاناً (404) — المستودع خاص. اجعله عاماً من إعدادات GitHub، أو أرسل مفتاح وصول بالأمر *مفتاح ثم أعد المحاولة.';
  }
  if (code === 401 || code === 403) return 'مفتاح GitHub مرفوض (' + code + '). أنشئ مفتاحاً جديداً بصلاحية قراءة المحتوى ثم أرسله بالأمر *مفتاح.';
  if (code === 429) return 'تجاوزت حد طلبات GitHub (429). انتظر دقائق ثم أعد المحاولة.';
  const text = String(error?.message || error || '');
  if (/ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ETIMEDOUT|timeout/i.test(text)) return 'تعذّر الوصول إلى GitHub من السيرفر. تحقق من الشبكة ثم أعد المحاولة.';
  if (/archive too small/i.test(text)) return 'الملف الذي نزل غير مكتمل. أعد المحاولة.';
  return text.slice(0, 200) || 'خطأ غير معروف أثناء التنزيل.';
}

async function syncFromGitHub(options = {}) {
  const settings = options.token !== undefined ? { token: String(options.token || '') } : readSyncSettings();
  const repo = options.repo || REPO;
  const target = options.target || ROOT;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'vortex-sync-'));
  const tgz = path.join(work, 'main.tgz');
  try {
    // A saved token wins (private repo); otherwise try the anonymous tarball.
    const attempts = [];
    if (settings.token) attempts.push({ url: apiTarballUrl(repo), token: settings.token });
    attempts.push({ url: archiveUrl(repo), token: '' });
    let lastError = null;
    let downloaded = false;
    for (const attempt of attempts) {
      try {
        await download(attempt.url, tgz, 0, attempt.token);
        downloaded = true;
        break;
      } catch (error) {
        lastError = error;
        // Only a 404 from the anonymous URL is worth retrying with a token, and
        // only a 404 from the token URL is worth falling back from.
        if (error?.statusCode !== 404) break;
      }
    }
    if (!downloaded) {
      throw new Error(explainDownloadError(lastError, { repo, usedToken: attempts.length > 1 && attempts[0].token }));
    }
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
  apiTarballUrl,
  readSyncSettings,
  writeSyncSettings,
  maskToken,
  explainDownloadError,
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
      await send('❌ فشلت المزامنة: ' + String(error?.message || error).slice(0, 240));
    }
  }
};
