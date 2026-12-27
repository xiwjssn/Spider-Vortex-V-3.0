'use strict';

/**
 * Build identity for the running process.
 *
 * The whole point: the user must be able to answer "has the newest code actually
 * been installed on the server?" from inside Messenger, without a terminal.
 * Two signals are reported:
 *   1. the git commit the process was started from (when .git is present),
 *   2. capability probes - features that only exist in newer code, checked by
 *      reading the modules that are actually loaded on this machine.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const startedAt = Date.now();
let cached = null;

function git(args) {
  try {
    return execFileSync('git', args, {
      cwd: root, timeout: 4000, stdio: ['ignore', 'pipe', 'ignore']
    }).toString().trim();
  } catch {
    return '';
  }
}

function source(relative) {
  try {
    return fs.readFileSync(path.join(root, relative), 'utf8');
  } catch {
    return '';
  }
}

function detectCommit() {
  const fromGit = git(['rev-parse', '--short=7', 'HEAD']);
  if (fromGit) {
    return { commit: fromGit, commitDate: git(['log', '-1', '--format=%cI']) || '', source: 'git' };
  }
  const env = process.env.RAILWAY_GIT_COMMIT_SHA || process.env.GIT_COMMIT || process.env.SOURCE_VERSION || '';
  if (env) return { commit: env.slice(0, 7), commitDate: '', source: 'env' };
  return { commit: 'unknown', commitDate: '', source: 'none' };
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

const FEATURES = [
  {
    key: 'fill-mode',
    label: 'وضع التعبئة (أي خروج = إضافة الرابط)',
    probe: () => {
      const { MemberGuard } = require('./memberGuard');
      return typeof MemberGuard.prototype.setMode === 'function' &&
        typeof MemberGuard.prototype.getMode === 'function';
    }
  },
  {
    key: 'unlock-by-link',
    label: 'حذف التثبيت بالرابط/الاسم',
    probe: () => source('cmds/guard.js').includes("uid = (await resolveUserId(api, rest)).uid")
  },
  {
    key: 'self-warning',
    label: 'تحذير عند تثبيت حساب البوت',
    probe: () => source('cmds/guard.js').includes('حساب البوت نفسه')
  },
  {
    key: 'debug-mode',
    label: 'وضع التشخيص (*قفل تشخيص)',
    probe: () => typeof require('./memberGuard').MemberGuard.prototype.setDebug === 'function'
  },
  {
    key: 'version-report',
    label: 'تقرير النسخة (*نسخة)',
    probe: () => source('cmds/version.js').length > 0
  }
];

function features() {
  return FEATURES.map(feature => ({
    key: feature.key,
    label: feature.label,
    ok: (() => { try { return !!feature.probe(); } catch { return false; } })()
  }));
}

function getBuild() {
  if (cached) return cached;
  const commit = detectCommit();
  cached = {
    commit: commit.commit,
    commitDate: commit.commitDate,
    commitSource: commit.source,
    fingerprint: fingerprint(),
    node: process.version,
    startedAt,
    startedAtIso: new Date(startedAt).toISOString(),
    features: features(),
    missing: features().filter(feature => !feature.ok).map(feature => feature.key)
  };
  cached.readyForFill = !cached.missing.includes('fill-mode');
  return cached;
}

function formatStamp(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  try {
    return new Intl.DateTimeFormat('ar', {
      timeZone: 'Africa/Tripoli', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: true
    }).format(date);
  } catch {
    return date.toISOString();
  }
}

function summary() {
  const build = getBuild();
  return {
    commit: build.commit,
    fingerprint: build.fingerprint,
    commitDate: build.commitDate,
    commitDateLocal: formatStamp(build.commitDate),
    startedAt: build.startedAt,
    startedAtLocal: formatStamp(new Date(build.startedAt).toISOString()),
    node: build.node,
    features: build.features,
    missing: build.missing
  };
}

module.exports = { getBuild, features, summary, formatStamp, fingerprint, FEATURES };
