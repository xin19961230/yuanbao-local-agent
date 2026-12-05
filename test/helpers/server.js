import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { mergeConfig, defaults } from '../../bridge/config.js';
import { createRuntime } from '../../bridge/runtime.js';

export const TEST_TOKEN = 'test-token-0123456789abcdef';

export function makeCfg(overrides = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yba-srv-'));
  const cfg = mergeConfig(defaults(), {
    port: 0,
    token: TEST_TOKEN,
    allowedRoots: [root],
    defaultWorkspace: root,
    workspaces: [{ name: 'test', path: root }],
    risk: { mode: 'guarded', ...(overrides.risk || {}) },
    ...overrides,
  });
  if (!overrides.risk) cfg.risk.mode = 'guarded';
  return { root, cfg };
}

export async function startTestServer({ overrides = {}, approver = null, root, cfg } = {}) {
  const made = cfg ? { root, cfg } : makeCfg(overrides);
  const runtime = createRuntime({ cfg: made.cfg, approver });
  await new Promise((resolve) => runtime.server.listen(0, '127.0.0.1', resolve));
  const port = runtime.server.address().port;
  const base = `http://127.0.0.1:${port}`;

  async function request(method, p, { body, token = made.cfg.token, headers = {}, host } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === undefined ? null : JSON.stringify(body);
      const req = http.request(
        `${base}${p}`,
        {
          method,
          headers: {
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
            'X-YBA': '1',
            ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
            ...(host ? { Host: host } : {}),
            ...headers,
          },
        },
        (res) => {
          let s = '';
          res.on('data', (c) => (s += c));
          res.on('end', () => {
            let parsed = null;
            try {
              parsed = s ? JSON.parse(s) : null;
            } catch {
              parsed = s;
            }
            resolve({ status: res.statusCode, body: parsed });
          });
        },
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  return {
    root: made.root,
    cfg: made.cfg,
    runtime,
    port,
    base,
    request,
    close: () =>
      new Promise((resolve) => {
        if (typeof runtime.server.closeAllConnections === 'function') runtime.server.closeAllConnections();
        runtime.server.close(resolve);
      }),
  };
}

/** 可手动放行的确认器：用于测试"批准发生在 N 秒后"。 */
export function deferredApprover() {
  const state = { pending: null, calls: [] };
  return {
    isTTYBacked: false,
    calls: state.calls,
    decide(req) {
      state.calls.push(req);
      return new Promise((resolve) => {
        state.pending = resolve;
      });
    },
    resolve(decision) {
      const fn = state.pending;
      state.pending = null;
      if (fn) fn(decision);
    },
    get waiting() {
      return state.pending !== null;
    },
  };
}
