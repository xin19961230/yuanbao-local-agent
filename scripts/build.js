// 构建：esbuild 打包成单文件 userscript，并做 5 项产物断言。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const OUT = path.join(ROOT, 'userscript', 'dist', 'yuanbao-local-agent.user.js');

const GRANTS = ['GM_xmlhttpRequest', 'GM_getValue', 'GM_setValue', 'GM_registerMenuCommand', 'GM_addStyle', 'unsafeWindow'];

const banner = `// ==UserScript==
// @name         元宝本地 Agent
// @namespace    https://local.yba/agent
// @version      ${pkg.version}
// @description  让元宝网页版读写本机文件（本地服务 + 文本工具协议）
// @author       yba
// @match        https://yuanbao.tencent.com/*
// @run-at       document-start
// @sandbox      raw
// @noframes
// @connect      127.0.0.1
// @connect      localhost
${GRANTS.map((g) => `// @grant        ${g}`).join('\n')}
// ==/UserScript==
`;

async function main() {
  let esbuild;
  try {
    esbuild = await import('esbuild');
  } catch {
    console.error('缺少 esbuild：请先运行 npm install');
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  await esbuild.build({
    entryPoints: [path.join(ROOT, 'userscript', 'entry.js')],
    bundle: true,
    format: 'iife',
    target: ['chrome100', 'firefox109'],
    outfile: OUT,
    banner: { js: banner },
    legalComments: 'none',
    logLevel: 'warning',
  });

  const code = fs.readFileSync(OUT, 'utf8');
  const problems = [];
  if (!code.startsWith('// ==UserScript==')) problems.push('产物首行不是 UserScript 元数据');
  if (!code.includes(`// @version      ${pkg.version}`)) problems.push('@version 与 package.json 不一致');
  if (!/^\/\/ @sandbox\s+raw/m.test(code)) problems.push('缺少 @sandbox raw');
  if (/^\s*(import|export)\s/m.test(code)) problems.push('产物含裸 ESM 语句');
  if (/\brequire\s*\(/.test(code)) problems.push('产物含 require(');

  const used = new Set([...code.matchAll(/\b(GM_[A-Za-z]+)\b/g)].map((m) => m[1]));
  for (const name of used) {
    if (!GRANTS.includes(name) && name !== 'GM_info') problems.push(`使用了未声明的权限：${name}`);
  }

  if (problems.length) {
    console.error('构建校验失败：');
    for (const p of problems) console.error(` - ${p}`);
    process.exit(1);
  }

  const size = Buffer.byteLength(code);
  const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 12);
  console.log(`构建完成：${path.relative(ROOT, OUT)}  ${size} bytes  sha256:${hash}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
