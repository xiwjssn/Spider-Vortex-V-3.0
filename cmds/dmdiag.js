'use strict';

/**
 * Deep diagnostic for the encrypted private-chat channel.
 * Answers the questions a remote host hides: which Node/npm the process uses,
 * what the on-disk package.json really contains, whether the module exists in
 * node_modules, and - on request - the exact npm error while installing it.
 */

const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const TARBALL = 'https://github.com/Kunboruto20/messengerlibmob/archive/refs/heads/main.tar.gz';
const VENDORED = path.join(ROOT, 'vendor', 'messengerlibmob');

function sh(command, args, timeout = 240000) {
  return new Promise(resolve => {
    execFile(command, args, { cwd: ROOT, timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: (String(stdout || '') + String(stderr || '')).trim(), error: error ? String(error.message || error) : '' });
    });
  });
}

function findModule(name) {
  const moduleDir = path.join(ROOT, 'node_modules', name);
  let version = '';
  try { version = JSON.parse(fs.readFileSync(path.join(moduleDir, 'package.json'), 'utf8')).version; } catch {}
  let resolved = '';
  try { resolved = require.resolve(name, { paths: [ROOT] }); } catch {}
  return { exists: fs.existsSync(moduleDir), version, resolved };
}

function declared() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    return {
      optional: pkg.optionalDependencies || {},
      dependency: (pkg.dependencies || {}).messengerlibmob || '',
      engines: pkg.engines || {}
    };
  } catch (error) { return { error: String(error.message || error) }; }
}

async function readAppState(event) {
  const fsPromises = require('node:fs/promises');
  const candidates = [
    path.join(event?.config?.dataDir || '', 'appstate.json'),
    path.join(ROOT, 'data', 'appstate.json')
  ];
  for (const file of candidates) {
    try {
      const parsed = JSON.parse(await fsPromises.readFile(file, 'utf8'));
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch { /* try the next location */ }
  }
  return null;
}

module.exports = {
  name: 'فحص_خاص',
  aliases: ['dmdiag', 'e2eediag'],
  description: 'تشخيص عميق لقناة الخاص المشفّرة (نسخ Node، المكتبة، أخطاء npm الحقيقية)',
  adminOnly: true,

  async execute(api, event) {
    const threadID = event.threadID;
    const send = text => api.sendMessage(text, threadID, event.messageID);
    const arg = String(event.args?.[0] || '').toLowerCase();
    const npmVersion = await sh('npm', ['--version'], 20000);
    const mod = findModule('messengerlibmob');
    const pkg = declared();
    const nodeMajor = Number(process.version.replace(/^v/, '').split('.')[0]);

    const lines = [
      '🔬 تشخيص قناة الخاص',
      '• Node: ' + process.version + (nodeMajor >= 20 ? ' ✅' : ' ❌ (تحتاج 20+)'),
      '• npm: ' + (npmVersion.out || 'غير متاح'),
      '• مجلد المشروع: ' + ROOT,
      '• المكتبة في package.json: ' + (pkg.optional?.messengerlibmob || pkg.dependency || 'غير مذكورة ❌'),
      '• node_modules/messengerlibmob: ' + (mod.exists ? 'موجود ✅ v' + (mod.version || '?') : 'غير موجود ❌'),
      '• require.resolve: ' + (mod.resolved || 'فشل ❌'),
      '• النسخة المرفقة vendor/messengerlibmob: ' + (fs.existsSync(VENDORED) ? 'موجودة ✅' : 'غير موجودة ❌'),
      '• whalibmob (محرّك التشفير): ' + (findModule('whalibmob').exists ? 'مثبتة ✅' : 'غير مثبتة ❌'),
      '• E2EE_DM env: ' + (process.env.E2EE_DM || 'غير مضبوط (افتراضي on)')
    ];

    if (['صفحة', 'page', 'hosts'].includes(arg)) {
      const probeLib = require('../utils/e2eeProbe');
      const state = await readAppState(event);
      if (!state) return send('⚠️ ما قدرت أقرأ AppState المحفوظ — الصق جلسة جديدة في الواجهة أولاً.');
      const shape = probeLib.reportNamesOnly(state);
      const probe = await probeLib.probeHosts({ appState: state });
      const rows = (probe.hosts || []).map(host => {
        if (host.error) return '• ' + host.host.replace('https://', '') + ': ❌ ' + host.error;
        const markers = Object.entries(host.markers || {}).filter(pair => pair[1]).map(pair => pair[0]).join(',') || '—';
        return '• ' + host.host.replace('https://', '') + ': HTTP ' + host.status +
          ' · ' + Math.round((host.bytes || 0) / 1024) + 'KB · init: ' + (host.initDataFound ? 'موجود ✅' : 'ناقص ❌') +
          (host.looksLikeLogin ? ' · صفحة دخول ⚠️' : '') + ' · ' + markers;
      });
      return send([
        '🌐 فحص صفحات الدخول (بدون كشف أي كوكي)',
        '• عدد الكوكيز: ' + shape.count + ' — ' + shape.names.join(', '),
        shape.missingCommon.length ? '• كوكيز أساسية ناقصة: ' + shape.missingCommon.join(', ') : '• كل الكوكيز الأساسية موجودة ✅',
        '',
        ...rows
      ].join('\n'));
    }

    if (['تركيب', 'install', 'force'].includes(arg)) {
      await send(lines.join('\n') + '\n\n⏳ جاري محاولة تثبيت قسرية…');
      const forced = await sh('npm', ['install', TARBALL, '--no-save', '--force', '--no-audit', '--no-fund', '--engine-strict=false', '--loglevel=error']);
      const after = findModule('messengerlibmob');
      const out = [
        '📦 نتيجة التثبيت القسري: ' + (after.exists ? 'نجح ✅' : 'فشل ❌'),
        '• exit: ' + (forced.ok ? '0' : 'غير صفري'),
        '• node_modules الآن: ' + (after.exists ? 'v' + (after.version || '?') : 'غير موجود'),
        forced.error ? '• رسالة: ' + forced.error.slice(0, 200) : '',
        '',
        'آخر مخرجات npm:',
        (forced.out || '(لا شيء)').split('\n').slice(-14).join('\n').slice(-1200)
      ].filter(Boolean);
      return send(out.join('\n'));
    }

    lines.push('', '• لتجربة تثبيت قسري: *فحص_خاص تركيب', '• لفحص صفحات الدخول الأربع: *فحص_خاص صفحة');
    return send(lines.join('\n'));
  }
};
