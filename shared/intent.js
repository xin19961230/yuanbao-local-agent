// 意图判定：判断一句话是不是"要动本机文件/代码/命令"，用于自动接管发送与催模型动手。
// 纯函数，便于单测；严禁引用浏览器全局。
const STRONG = /[A-Za-z]:[\\/]|\\\\|\.(docx|doc|pdf|txt|xlsx|xls|csv|md|json|chm|ppt|pptx|epub|js|ts|jsx|tsx|py|go|rs|java|ps1|sh|yaml|yml)\b/i;
const ACTION = /读取|读一下|读读|看一下|看看|瞅瞅|瞧瞧|列出|列一下|列个|打开|写入|保存|删除|删掉|移动|改名|重命名|汇总|整理|归纳|分类|提炼|统计|搜索|查找|遍历|扫描|分析|提取|理一理|理一下|拾掇|收拾|归置|盘一下|过一遍|翻一下|扒拉|弄一下|搞一下|修改|编辑|修复|重构|运行|执行|跑一下|排查|调试|测试/;
const NOUN = /文件|目录|文件夹|路径|盘|资料|文档|书|稿|东西|内容|素材|资源|玩意儿|材料|存货|家底|代码|仓库|项目|报错|单测|测试|脚本|终端|命令|工作区/;

export function looksLikeLocalTask(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  if (STRONG.test(t)) return true;
  return ACTION.test(t) && NOUN.test(t);
}

/** 模型回的是不是在反问我（这种情况下不催它动手）。 */
export function looksLikeQuestion(reply) {
  const t = String(reply || '').trim();
  if (!t) return false;
  if (t.length > 160) return false;
  return /[？?]\s*$/.test(t) || /请问|哪个|哪一个|是否|要不要|需要我/.test(t);
}

/** 模型在拿"我访问不到/我在沙盒里"当借口。 */
export function looksLikeRefusal(reply) {
  const t = String(reply || '');
  return /没法|无法|不能|做不到|看不到|访问不到|读不到|没有权限|沙盒|sandbox|另一个环境|不在同一个环境|调不到|接不上|没接上|没回到|没有工具|不在我的工具|通道没|工具里没有/i.test(
    t,
  );
}

/** 更窄的"访问不到本机"判定：用于任务中途纠偏，避免把正常总结（如"测试不能通过"）当成拒绝。 */
export function looksLikeAccessDenial(reply) {
  const t = String(reply || '');
  return /调不到|访问不到|读不到|看不到|没法(读取|访问|执行|运行|操作|连接)|无法(读取|访问|执行|运行|操作|连接)|没有权限|沙盒|sandbox|bridge|通道没|没有工具|不在我的工具|工具里没有|接不上|没接上|不在同一个环境|另一个环境/i.test(
    t,
  );
}

/** 模型明确否认这个协议（"伪标记/不是真实工具/不会被执行"）。再催只会更僵，应停下来提示换模型。 */
export function looksLikeProtocolRejection(reply) {
  const t = String(reply || '');
  return /伪标记|不是我真实的工具|不是我的工具|不会被执行|不会被任何脚本执行|不会照做|不会输出[^。\n]{0,20}yuanbao|yuanbao[^。\n]{0,24}(不是|不存在|不会)/i.test(
    t,
  );
}

/** 从用户话里抠出第一个 Windows 路径。 */
export function extractWindowsPath(text) {
  const m = /([A-Za-z]:[\\/][^\s"'，。；;、）)]*)/.exec(String(text || ''));
  return m ? m[1].replace(/\//g, '\\') : '';
}
