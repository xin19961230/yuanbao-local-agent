// 通道选择：记录"抓流是否曾经成功"，避免每轮都空等注定失败的通道。
export function captureWaitMs(proven) {
  if (proven === true) return 3000; // 曾经成功：仍给 3s 机会
  if (proven === false) return 0; // 已知失败：完全不等
  return 8000; // 未知：首轮给足时间探测
}

/** 根据本轮结果更新"通道是否可用"。 */
export function nextCaptureProven(prev, outcome) {
  if (outcome === 'capture') return true;
  if (outcome === 'dom' || outcome === 'none') return prev === true ? true : false;
  return prev;
}
