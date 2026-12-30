'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { atomicWrite } = require('./atomicFile');

test('concurrent writes to the same file all succeed and leave valid content', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-'));
  const file = path.join(dir, 'session.json');
  const writes = Array.from({ length: 40 }, (_, i) => atomicWrite(file, JSON.stringify({ n: i }), 0o600));
  const results = await Promise.allSettled(writes);
  const failures = results.filter(r => r.status === 'rejected');
  assert.deepStrictEqual(failures.map(f => f.reason && f.reason.code), [], 'no EEXIST / ENOENT under concurrency');
  const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.ok(typeof saved.n === 'number');
  const leftovers = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'));
  assert.deepStrictEqual(leftovers, [], 'no temporary files left behind');
});
