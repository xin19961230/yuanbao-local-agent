// 协议常量与控制器默认限制。core 层严禁引用浏览器全局。
export const PROTOCOL_VERSION = 3;

export const CAPTURE_MODES = Object.freeze({
  UNKNOWN: 'unknown',
  FETCH: 'fetch',
  XHR: 'xhr',
  EVENTSOURCE: 'eventSource',
  WEBSOCKET: 'websocket',
  DOM: 'dom-only',
});

export const CONTROLLER_DEFAULTS = Object.freeze({
  maxStepsPerRun: 20,
  stepTimeoutMs: 360000,
  runTimeoutMs: 1200000,
  maxConsecutiveSame: 3,
  maxResultCharsPerMessage: 10000,
  approvalWaitMs: 360000,
  reminderEverySteps: 6,
});
