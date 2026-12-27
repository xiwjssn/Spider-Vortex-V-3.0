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
    commitDate: build.commitDate,
    commitDateLocal: formatStamp(build.commitDate),
    startedAt: build.startedAt,
    startedAtLocal: formatStamp(new Date(build.startedAt).toISOString()),
    node: build.node,
    features: build.features,
    missing: build.missing
  };
}

module.exports = { getBuild, features, summary, formatStamp, FEATURES };
