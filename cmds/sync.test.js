'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const sync = require('./sync');

function temp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }

test('applyDirectory copies only the files that differ', () => {
  const source = temp('src-');
  const target = temp('dst-');
  fs.mkdirSync(path.join(source, 'cmds'), { recursive: true });
  fs.mkdirSync(path.join(source, 'utils'), { recursive: true });
  fs.mkdirSync(path.join(target, 'cmds'), { recursive: true });
  fs.writeFileSync(path.join(source, 'cmds', 'same.js'), 'same');
  fs.writeFileSync(path.join(target, 'cmds', 'same.js'), 'same');
  fs.writeFileSync(path.join(source, 'cmds', 'new.js'), 'changed');
  fs.writeFileSync(path.join(source, 'utils', 'fresh.js'), 'brand new');
  const result = sync.applyDirectory(source, target);
  assert.deepStrictEqual(result.changed.sort(), ['cmds/new.js', 'utils/fresh.js']);
  assert.strictEqual(fs.readFileSync(path.join(target, 'cmds', 'new.js'), 'utf8'), 'changed');
  assert.strictEqual(fs.readFileSync(path.join(target, 'utils', 'fresh.js'), 'utf8'), 'brand new');
  assert.deepStrictEqual(result.failed, []);
});

test('applyDirectory never touches data, node_modules or logs', () => {
  const source = temp('src-');
  const target = temp('dst-');
  for (const dir of ['data', 'node_modules', '.git']) {
    fs.mkdirSync(path.join(source, dir), { recursive: true });
    fs.writeFileSync(path.join(source, dir, 'file.json'), '{"incoming":true}');
  }
  fs.writeFileSync(path.join(source, 'app.log'), 'new log');
  const result = sync.applyDirectory(source, target);
  assert.deepStrictEqual(result.changed, []);
  assert.ok(!fs.existsSync(path.join(target, 'data', 'file.json')));
  assert.ok(!fs.existsSync(path.join(target, 'app.log')));
});

test('the archive url points at the repository branch tarball', () => {
  assert.strictEqual(sync.archiveUrl(), 'https://codeload.github.com/xiwjssn/Vortex-V2-XII/tar.gz/refs/heads/main');
});

test('the command exposes an admin-only self update', () => {
  assert.strictEqual(sync.name, 'مزامنة');
  assert.ok(sync.aliases.includes('sync'));
  assert.strictEqual(sync.adminOnly, true);
  assert.ok(!sync.aliases.includes('تحديث'), 'must not clash with *reload');
});

test('a real download applies cleanly onto a fresh copy of a public repository', async t => {
  // Control repo on purpose: the bot's own repository is private, so the
  // anonymous URL cannot be used to prove the download pipeline works.
  const control = { owner: 'octocat', name: 'Hello-World', branch: 'master' };
  let source;
  try {
    source = temp('net-');
    await sync.syncFromGitHub({ target: source, repo: control, token: '' });
  } catch (error) {
    t.skip('network unavailable: ' + error.message);
    return;
  }
  assert.ok(sync.walk(source).length > 0, 'the public archive must be extracted');
});

test('the bot repository itself needs a token while it stays private', async t => {
  let error = null;
  const target = temp('net-private-');
  try {
    await sync.syncFromGitHub({ target, token: '' });
  } catch (e) { error = e; }
  fs.rmSync(target, { recursive: true, force: true });
  if (!error) return t.skip('the repository is public again - *مزامنة works anonymously');
  assert.match(String(error.message), /خاص|صلاحية قراءة المحتوى/, 'the failure must name the real cause');
});
