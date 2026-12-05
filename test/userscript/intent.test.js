import assert from 'node:assert/strict';
import test from 'node:test';
import { looksLikeLocalTask, looksLikeQuestion } from '../../userscript/core/intent.js';

test('intent：带盘符/文件扩展名的一律算本机任务', () => {
  for (const t of [
    '帮我看看 D:\\data 下有哪些文件',
    '把 C:/tmp/a.pdf 读一下',
    '汇总 E:\\书\\目录',
    '打开 report.docx',
    '看看 a.txt 写了什么',
  ]) {
    assert.equal(looksLikeLocalTask(t), true, t);
  }
});

test('intent：口语化说法也能识别', () => {
  for (const t of ['把缠论那堆玩意儿归置归置', '那些资料你拾掇拾掇', '帮我瞅瞅这些文档', '把存货过一遍']) {
    assert.equal(looksLikeLocalTask(t), true, t);
  }
});

test('intent：动作词 + 名词才算，纯闲聊不算', () => {
  for (const t of ['把资料整理一下', '帮我统计这些文档', '搜索这些文档', '看看这些书']) {
    assert.equal(looksLikeLocalTask(t), true, t);
  }
  for (const t of ['你好', '今天天气怎么样', '讲个笑话', '解释一下什么是背驰', '搜索一下缠论']) {
    assert.equal(looksLikeLocalTask(t), false, t);
  }
});

test('intent：反问句识别', () => {
  assert.equal(looksLikeQuestion('请问是哪个目录？'), true);
  assert.equal(looksLikeQuestion('你要我处理哪一本书？'), true);
  assert.equal(looksLikeQuestion('我已经读完了，共 3 个文件。'), false);
  assert.equal(looksLikeQuestion('好的，我先列目录。'), false);
});

test('intent：拒绝措辞识别（调不到 / 通道没回到工具里）', async () => {
  const { looksLikeRefusal, looksLikeAccessDenial } = await import('../../userscript/core/intent.js');
  assert.equal(looksLikeRefusal('这轮我仍然调不到本机的 run_shell / git（bridge 通道没回到我的工具里）。'), true);
  assert.equal(looksLikeRefusal('我连接不上你的电脑'), true);
  assert.equal(looksLikeRefusal('任务已完成，改了 3 个文件。'), false);
  // 任务中途纠偏只看"访问不到本机"，正常总结里的"不能/无法"不触发
  assert.equal(looksLikeAccessDenial('这轮我仍然调不到本机的 run_shell / git。'), true);
  assert.equal(looksLikeAccessDenial('有 2 个测试无法通过，我已经调整了断言。'), false);
});
