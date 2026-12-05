import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const DIST = path.join(ROOT, 'userscript', 'dist', 'yuanbao-local-agent.user.js');

test('build：产物存在且通过 5 项断言', () => {
  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'build.js')], { cwd: ROOT, stdio: 'pipe' });
  const code = fs.readFileSync(DIST, 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

  assert.ok(code.startsWith('// ==UserScript=='), '首行必须是元数据');
  assert.ok(code.includes(`// @version      ${pkg.version}`), '@version 必须与 package.json 一致');
  assert.match(code, /^\/\/ @sandbox\s+raw/m, '必须显式 @sandbox raw');
  assert.ok(!/^\s*(import|export)\s/m.test(code), '不得含裸 ESM 语句');
  assert.ok(!/\brequire\s*\(/.test(code), '不得含 require(');

  const grants = new Set([...code.matchAll(/^\/\/ @grant\s+(\S+)/gm)].map((m) => m[1]));
  const used = new Set([...code.matchAll(/\b(GM_[A-Za-z]+)\b/g)].map((m) => m[1]));
  for (const name of used) assert.ok(grants.has(name) || name === 'GM_info', `未声明权限：${name}`);

  assert.ok(code.includes('@connect      127.0.0.1'));
  assert.ok(code.length > 10000, '产物不应为空壳');
});

test('build：core 层不含浏览器全局（双轨制守门）', () => {
  const dir = path.join(ROOT, 'userscript', 'core');
  const forbidden = /\b(unsafeWindow|GM_[A-Za-z]+|document|window|navigator|localStorage|location)\b/;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    let src = fs.readFileSync(path.join(dir, f), 'utf8');
    src = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const m = forbidden.exec(src);
    assert.equal(m, null, `${f} 引用了浏览器全局：${m && m[1]}`);
  }
});
