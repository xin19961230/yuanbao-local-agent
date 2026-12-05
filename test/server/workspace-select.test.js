import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { saveConfig } from '../../bridge/config.js';
import { buildBrowseScript, decodePowerShellPath } from '../../bridge/workspace.js';
import { startTestServer } from '../helpers/server.js';

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-ws-home-'));
process.env.YBA_HOME = HOME;

function readDiskConfig() {
  return JSON.parse(fs.readFileSync(path.join(HOME, 'config.json'), 'utf8'));
}

function samePath(a, b) {
  const real = (p) => {
    try {
      return fs.realpathSync.native(p).toLowerCase();
    } catch {
      return path.resolve(p).toLowerCase();
    }
  };
  return real(a) === real(b);
}

test('workspace：persist=true 写回 defaultWorkspace 并去重收藏', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    saveConfig(s.cfg);
    const sub = path.join(s.root, 'proj');
    fs.mkdirSync(sub);

    const r1 = await s.request('POST', '/workspaces/select', {
      body: { path: sub, persist: true, add_favorite: true },
    });
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.equal(r1.body.persisted, true);
    assert.equal(r1.body.favoriteAdded, true);
    assert.equal(r1.body.outsideAllowedRoots, false);
    let disk = readDiskConfig();
    assert.equal(samePath(disk.defaultWorkspace, sub), true);
    assert.equal(disk.workspaces.some((w) => samePath(w.path, sub)), true);

    const r2 = await s.request('POST', '/workspaces/select', {
      body: { path: s.root, persist: true, add_favorite: true },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.favoriteAdded, false, '已有收藏不应重复加入');
    disk = readDiskConfig();
    assert.equal(samePath(disk.defaultWorkspace, s.root), true);
    assert.equal(disk.workspaces.length, 2);

    const r3 = await s.request('POST', '/workspaces/select', {
      body: { path: sub, persist: true, add_favorite: true },
    });
    assert.equal(r3.status, 200);
    assert.equal(r3.body.favoriteAdded, false, '重复收藏应去重');
    disk = readDiskConfig();
    assert.equal(disk.workspaces.length, 2);
    assert.equal(samePath(disk.defaultWorkspace, sub), true);
  } finally {
    await s.close();
  }
});

test('workspace：persist=false 不写配置文件', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    saveConfig(s.cfg);
    const before = readDiskConfig().defaultWorkspace;
    const r = await s.request('POST', '/workspaces/select', {
      body: { path: s.root, persist: false },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.persisted, false);
    assert.equal(readDiskConfig().defaultWorkspace, before);
  } finally {
    await s.close();
  }
});

test('workspace：guarded 下 allowedRoots 外目录被拒绝', async () => {
  const s = await startTestServer();
  try {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-ws-outside-'));
    const r = await s.request('POST', '/workspaces/select', {
      body: { path: outside, persist: true },
    });
    assert.equal(r.status, 400, JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'PATH_OUTSIDE_ROOTS');
  } finally {
    await s.close();
  }
});

test('workspace：有运行中的脚本时返回 WORKSPACE_BUSY', async () => {
  const s = await startTestServer({ overrides: { risk: { mode: 'full' } } });
  try {
    const started = await s.request('POST', '/exec', {
      body: {
        id: 'ws-busy',
        name: 'run_script',
        args: { script: 'await new Promise((r) => setTimeout(r, 3000));' },
      },
    });
    assert.equal(started.body.status, 'running', JSON.stringify(started.body));
    const r = await s.request('POST', '/workspaces/select', {
      body: { path: s.root },
    });
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.equal(r.body.error.code, 'WORKSPACE_BUSY');
    await s.request('POST', '/cancel', { body: {} });
  } finally {
    await s.close();
  }
});

test('workspace：无 GUI 时 browse 返回 BROWSE_UNAVAILABLE', async () => {
  process.env.YBA_DISABLE_GUI = '1';
  const s = await startTestServer();
  try {
    const r = await s.request('POST', '/workspaces/browse', { body: {} });
    assert.equal(r.status, 501);
    assert.equal(r.body.error.code, 'BROWSE_UNAVAILABLE');
  } finally {
    delete process.env.YBA_DISABLE_GUI;
    await s.close();
  }
});

test('workspace：选择器路径用 base64(UTF-16LE) 回传，中文目录不解码成乱码', () => {
  const script = buildBrowseScript();
  assert.match(script, /ToBase64String/);
  assert.match(script, /Encoding\]::Unicode/);
  const winPath = 'E:\\资料\\项目 2026';
  assert.equal(decodePowerShellPath(Buffer.from(winPath, 'utf16le').toString('base64')), winPath);
  // 旧版脚本直接输出裸路径时仍兼容
  assert.equal(decodePowerShellPath('E:\\资料\\项目'), 'E:\\资料\\项目');
  assert.equal(decodePowerShellPath('  '), '');
});
