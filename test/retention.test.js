'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ClaudeProvider } = require('../src/providers/claude');
const { encode } = require('../src/providers/claude/paths');
const { readRetention, writeRetention } = require('../src/providers/claude/retention');
const { daysLeft, expiresSoon } = require('../src/model');
const { setLanguage } = require('../src/i18n');

setLanguage('zh-TW');

function lab(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-keep-')));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cfg = path.join(base, 'cfg');
  const managed = path.join(base, 'managed');
  fs.mkdirSync(cfg);
  const settings = path.join(cfg, 'settings.json');
  const read = async () => { const { days, source } = await readRetention(cfg, managed); return [days, source]; };
  return { base, cfg, managed, settings, read };
}

test('保留期限：預設、使用者設定與錯誤的設定', async (t) => {
  const { settings, read } = lab(t);
  assert.deepEqual(await read(), [30, 'default']);
  const cases = [['{}', 30, 'default'], ['{"cleanupPeriodDays":90}', 90, 'user'], ['{"cleanupPeriodDays":0}', 30, 'invalid'],
    ['{"cleanupPeriodDays":"60"}', 30, 'invalid'], ['{"cleanupPeriodDays":60,', 30, 'invalid']];
  for (const [text, days, source] of cases) {
    fs.writeFileSync(settings, text);
    assert.deepEqual(await read(), [days, source], text);
  }
});

test('保留期限：系統管理者的設定優先，managed-settings.d 依序覆蓋', async (t) => {
  const { settings, managed, read } = lab(t);
  fs.writeFileSync(settings, '{"cleanupPeriodDays":90}');
  fs.mkdirSync(path.join(managed, 'managed-settings.d'), { recursive: true });
  fs.writeFileSync(path.join(managed, 'managed-settings.json'), '{"cleanupPeriodDays":14}');
  assert.deepEqual(await read(), [14, 'managed']);
  fs.writeFileSync(path.join(managed, 'managed-settings.d', '10-a.json'), '{"cleanupPeriodDays":20}');
  fs.writeFileSync(path.join(managed, 'managed-settings.d', '20-b.json'), '{"other":1}');
  assert.deepEqual(await read(), [20, 'managed']);
});

test('寫入保留期限：保留其他設定、縮排與符號連結，拒絕錯誤的檔案', async (t) => {
  const { base, cfg, settings, read } = lab(t);
  await writeRetention(cfg, 365);
  assert.equal(fs.readFileSync(settings, 'utf8'), '{\n  "cleanupPeriodDays": 365\n}\n');
  const real = path.join(base, 'dotfiles.json');
  fs.writeFileSync(real, '{\n\t"model": "opus",\n\t"cleanupPeriodDays": 5,\n\t"hooks": {}\n}\n');
  fs.rmSync(settings);
  let linked = true;
  try { fs.symlinkSync(real, settings); } catch { linked = false; } // Windows 沒有權限時略過
  if (linked) {
    await writeRetention(cfg, 90);
    assert.ok(fs.lstatSync(settings).isSymbolicLink());
    assert.equal(fs.readFileSync(real, 'utf8'), '{\n\t"model": "opus",\n\t"cleanupPeriodDays": 90,\n\t"hooks": {}\n}\n');
    assert.deepEqual(await read(), [90, 'user']);
    fs.rmSync(settings);
  }
  fs.writeFileSync(settings, '{"a":1,');
  await assert.rejects(writeRetention(cfg, 90), /格式有誤/);
  assert.equal(fs.readFileSync(settings, 'utf8'), '{"a":1,');
  await assert.rejects(writeRetention(cfg, 0), /1 以上/);
  assert.deepEqual(fs.readdirSync(cfg), ['settings.json']);
});

test('每個對話的到期時間以檔案修改時間計算', async (t) => {
  const { base, cfg, managed, settings } = lab(t);
  const file = path.join(cfg, 'projects', encode(base), '11111111-1111-4111-8111-111111111111.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ type: 'user', cwd: base, message: { role: 'user', content: 'q' } })}\n`);
  const age = (days) => { const d = new Date(Date.now() - days * 864e5); fs.utimesSync(file, d, d); };
  const p = new ClaudeProvider({ configDir: cfg, managedDir: managed });
  const one = async () => (await p.scan([base]))[0];
  age(26.5);
  assert.equal(daysLeft(await one()), 4);
  assert.ok(expiresSoon(await one()));
  age(40);
  assert.equal(daysLeft(await one()), 0);
  age(10);
  assert.ok(!expiresSoon(await one()));
  age(40);
  await p.setRetention(365);
  assert.equal(daysLeft(await one()), 325);
  fs.writeFileSync(settings, '{');
  assert.equal(daysLeft(await one()), null, '設定有誤時 Claude Code 會暫停清除');
});
