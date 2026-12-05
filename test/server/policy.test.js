import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createPolicy, normalizeWinPath, precheckPathInput } from '../../bridge/policy.js';

function tmpRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'yba-pol-'));
}

test('precheckPathInput / normalizeWinPath：拒绝相对路径 / UNC / 设备命名空间 / 盘符相对 / POSIX 根', () => {
  for (const bad of ['\\\\server\\share\\x', '\\\\?\\C:\\a', '\\\\.\\C:\\a', 'C:relative.txt', '/Windows/win.ini', '\\Windows', '']) {
    const r = precheckPathInput(bad);
    assert.equal(r.ok, false, `预检应拒绝：${bad}`);
  }
  assert.equal(normalizeWinPath('a\\b.txt').ok, false);
});

test('normalizeWinPath：拒绝 ADS / 段尾点空格 / 设备名', () => {
  for (const bad of ['C:\\root\\a.txt:hidden', 'C:\\root\\::$DATA', 'C:\\root\\a.txt.', 'C:\\root\\a.txt ', 'C:\\root\\CON', 'C:\\root\\nul.txt', 'C:\\root\\COM1.log']) {
    const r = normalizeWinPath(bad);
    assert.equal(r.ok, false, `应拒绝：${bad}`);
  }
});

test('normalizeWinPath：正常路径通过并折叠分隔符', () => {
  const r = normalizeWinPath('D://a//b/../c.txt');
  assert.equal(r.ok, true);
  assert.equal(r.path, 'D:\\a\\b\\..\\c.txt');
});

test('policy：guarded 模式允许根内可读，根外与 .yba-trash 被拒', () => {
  const root = tmpRoot();
  fs.writeFileSync(path.join(root, 'a.txt'), 'hello');
  const policy = createPolicy({ allowedRoots: [root], mode: 'guarded' });
  assert.equal(policy.resolve(path.join(root, 'a.txt'), { write: false }).ok, true);

  const outside = policy.resolve(path.join(os.tmpdir(), 'nope.txt'), { write: false });
  assert.equal(outside.ok, false);
  assert.equal(outside.code, 'PATH_OUTSIDE_ROOTS');

  const trash = policy.resolve(path.join(root, '.yba-trash', 'x.txt'), { write: false });
  assert.equal(trash.ok, false);
  assert.equal(trash.code, 'PATH_DENIED');
});

test('policy：mkdirs=true 沿祖先 realpath 校验防 symlink 逃逸', () => {
  const root = tmpRoot();
  const outside = tmpRoot();
  const link = path.join(root, 'link');
  try {
    fs.symlinkSync(outside, link, 'junction');
  } catch {
    return;
  }
  const policy = createPolicy({ allowedRoots: [root], mode: 'guarded' });
  const r = policy.resolve(path.join(link, 'deep', 'nested', 'f.txt'), { write: true, mkdirs: true });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'PATH_OUTSIDE_ROOTS');
});

test('policy：.. 逃逸、内建硬拒绝与大小写不敏感', () => {
  const root = tmpRoot();
  const secretDir = path.join(root, 'cfg');
  fs.mkdirSync(secretDir);
  fs.writeFileSync(path.join(secretDir, 'config.json'), '{"token":"x"}');

  const policy = createPolicy({ allowedRoots: [root.toUpperCase()], builtinDeny: [secretDir], mode: 'guarded' });
  assert.equal(policy.resolve(path.join(root, '..', 'evil.txt'), { write: false }).code, 'PATH_OUTSIDE_ROOTS');
  assert.equal(policy.resolve(path.join(secretDir, 'config.json'), { write: false }).code, 'PATH_DENIED');
  assert.equal(policy.resolve(path.join(root, 'x.txt'), { write: false }).ok, true);
});
