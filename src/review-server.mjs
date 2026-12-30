import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { WorkflowError } from './errors.mjs';
import { renderBindPage, renderErrorPage, renderHome, renderTaskPage } from './review-ui.mjs';

const MAX_BODY = 512 * 1024;

function securityHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    ...extra,
  };
}

function htmlHeaders(nonce = null) {
  let csp = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'";
  if (nonce) csp += `; script-src 'nonce-${nonce}'; connect-src 'self'`;
  return securityHeaders({
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': csp,
  });
}

function sendHtml(res, status, html, { nonce = null, headers = {} } = {}) {
  if (res.writableEnded) return;
  res.writeHead(status, { ...htmlHeaders(nonce), ...headers });
  res.end(html);
}

function sendJson(res, status, value, headers = {}) {
  res.writeHead(status, securityHeaders({ 'Content-Type': 'application/json; charset=utf-8', ...headers }));
  res.end(JSON.stringify(value));
}

function redirect(res, location) {
  res.writeHead(303, securityHeaders({ Location: location }));
  res.end();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let bytes = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (tooLarge) return;
      bytes += chunk.length;
      if (bytes > MAX_BODY) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(new WorkflowError('BODY_TOO_LARGE', '提交内容过大（上限 512 KB）'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

function normalizeSubmittedText(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function submittedValues(task, form) {
  const allowed = new Set(task.candidates.map((c) => c.groupId));
  const selected = new Set(form.getAll('target').filter((id) => allowed.has(id)));
  const copies = {};
  for (const c of task.candidates) copies[c.groupId] = form.get(`copy_${c.groupId}`) ?? '';
  return { selected, copies };
}

function orderedSelected(task, selected) {
  return task.candidates.map((c) => c.groupId).filter((id) => selected.has(id));
}

function sameAsStored(task, values) {
  const stored = task.deliveries;
  if (values.selected.size !== stored.length) return false;
  for (const d of stored) {
    if (!values.selected.has(d.groupId)) return false;
    if (normalizeSubmittedText(values.copies[d.groupId]) !== normalizeSubmittedText(d.text)) return false;
  }
  return true;
}

function statusForError(error) {
  if (error?.code === 'REVIEW_LINK_INVALID') return 404;
  if (['REVISION_CONFLICT', 'NOT_PENDING', 'TASK_CANCELLED', 'NO_RETRY', 'SEND_IN_PROGRESS', 'CONFIRM_NEEDS_SAVE'].includes(error?.code)) return 409;
  if (['INVALID_INPUT', 'INVALID_TARGETS', 'INVALID_COPIES', 'COPY_TOO_LONG', 'BODY_TOO_LARGE', 'INVALID_MODEL_TARGET'].includes(error?.code)) return 422;
  return 500;
}

/**
 * 本地导员确认台。只监听回环地址；路由令牌是高熵随机值，HTML 不包含任何脚本。
 * 此模块是唯一能触发确认/重试的代码路径；DSH 工具不暴露确认或发送能力。
 */
export async function startReviewServer({ workflow, host = '127.0.0.1', port = 43110, logger = workflow.logger, quiet = false, dshUrl = 'http://127.0.0.1:3080', instanceId = null, bindingManager = null } = {}) {
  if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('确认台只允许监听本机回环地址');
  if (!workflow || typeof workflow.confirmFromReview !== 'function') throw new Error('startReviewServer 需要 WorkflowService');
  const bindSessionCookie = 'counselor-bind-session';
  const bindSessions = new Map();

  function timingTextEqual(left, right) {
    const a = createHash('sha256').update(String(left ?? '')).digest();
    const b = createHash('sha256').update(String(right ?? '')).digest();
    return timingSafeEqual(a, b);
  }
  function readCookie(req, name) {
    for (const part of String(req.headers.cookie || '').split(';')) {
      const at = part.indexOf('=');
      if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
    }
    return null;
  }
  function loopbackHostAllowed(value) {
    return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/i.test(String(value || ''));
  }
  function currentBindSession(req) {
    const sid = readCookie(req, bindSessionCookie);
    if (!sid) return null;
    const session = bindSessions.get(sid);
    if (!session) return null;
    if (Date.now() >= session.expiresAt) { bindSessions.delete(sid); return null; }
    return { sid, ...session };
  }

  async function handleBindingRoutes(req, res, url, requestOrigin) {
    if (!loopbackHostAllowed(req.headers.host)) return sendJson(res, 403, { ok: false, error: '仅允许通过本机回环地址访问绑定页面。' });
    const originHeader = req.headers.origin;
    if (originHeader && !timingTextEqual(originHeader, requestOrigin)) return sendJson(res, 403, { ok: false, error: '跨源请求被拒绝。' });
    if (url.pathname === '/bind' && req.method === 'GET') {
      const now = Date.now();
      for (const [key, value] of bindSessions) if (now >= value.expiresAt) bindSessions.delete(key);
      const sid = randomBytes(32).toString('base64url');
      const csrfToken = randomBytes(24).toString('base64url');
      const scriptNonce = randomBytes(16).toString('hex');
      bindSessions.set(sid, { csrfToken, expiresAt: now + 30 * 60 * 1000 });
      const html = renderBindPage({ csrfToken, scriptNonce });
      return sendHtml(res, 200, html, {
        nonce: scriptNonce,
        headers: { 'Set-Cookie': `${bindSessionCookie}=${sid}; Path=/bind; HttpOnly; SameSite=Strict; Max-Age=1800` },
      });
    }
    if (!['/bind/status', '/bind/start', '/bind/cancel'].includes(url.pathname)) return sendJson(res, 404, { ok: false, error: '绑定接口不存在。' });
    const session = currentBindSession(req);
    if (!session) return sendJson(res, 401, { ok: false, error: '绑定页面会话已失效，请刷新绑定页面。' });
    if (url.pathname === '/bind/status') {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: '请求方式不支持。' });
      return sendJson(res, 200, { ok: true, ...bindingManager.getStatus() });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: '请求方式不支持。' });
    if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/x-www-form-urlencoded')) return sendJson(res, 415, { ok: false, error: '绑定请求格式不受支持。' });
    let body;
    try { body = await readBody(req); } catch (error) {
      return sendJson(res, error?.code === 'BODY_TOO_LARGE' ? 413 : 400, { ok: false, error: '请求内容无效。' });
    }
    const csrf = new URLSearchParams(body).get('csrf');
    if (!csrf || !timingTextEqual(csrf, session.csrfToken)) return sendJson(res, 403, { ok: false, error: '页面校验令牌无效，请刷新绑定页面重试。' });
    try {
      if (url.pathname === '/bind/start') return sendJson(res, 200, { ok: true, ...bindingManager.begin() });
      const status = bindingManager.cancel();
      return sendJson(res, 200, { ok: true, ...status });
    } catch (error) {
      logger?.warn?.('binding_ui_action_failed', { code: error?.code ?? 'ERROR', message: String(error?.message ?? error).slice(0, 160) });
      return sendJson(res, 500, { ok: false, error: '绑定页面操作失败，请稍后重试。' });
    }
  }

  const handler = async (req, res) => {
    try {
      const origin = `http://${req.headers.host || `${host}:${port}`}`;
      const url = new URL(req.url, origin);
      if (url.pathname === '/bind' || url.pathname.startsWith('/bind/')) {
        if (!bindingManager) return sendJson(res, 404, { ok: false, error: '当前实例未启用群聊绑定。' });
        return await handleBindingRoutes(req, res, url, origin);
      }
      if (url.pathname === '/health' && req.method === 'GET') {
        const adapters = [...(workflow.availableAdapterKinds?.() ?? workflow.adapters?.keys?.() ?? [workflow.adapter?.kind].filter(Boolean))];
        const health = { ok: true, service: 'counselor-notification-review', simulated: adapters.length === 1 && adapters[0] === 'mock', mode: adapters.join('+') || null, adapters };
        if (instanceId) health.instanceId = instanceId;
        return sendJson(res, 200, health);
      }
      if (url.pathname === '/' && req.method === 'GET') {
        const adapters = [...(workflow.availableAdapterKinds?.() ?? workflow.adapters?.keys?.() ?? [workflow.adapter?.kind].filter(Boolean))];
        const mode = adapters.includes('qq') ? (adapters.includes('mock') ? 'mixed' : 'real') : 'demo';
        const stats = typeof workflow.homeStats === 'function' ? workflow.homeStats({ recentLimit: 6 }) : { pendingCount: 0, recent: [] };
        return sendHtml(res, 200, renderHome({ mode, pendingCount: stats.pendingCount, recent: stats.recent, dshUrl, bindingUrl: bindingManager ? '/bind' : null }));
      }
      if (!url.pathname.startsWith('/r/')) return sendHtml(res, 404, renderErrorPage('页面不存在。', 404));

      const rest = url.pathname.slice(3);
      const actionMatch = /^([A-Za-z0-9_-]+)\/action$/.exec(rest);
      const token = actionMatch ? actionMatch[1] : (/^([A-Za-z0-9_-]+)$/.exec(rest)?.[1] ?? null);
      if (!token) return sendHtml(res, 404, renderErrorPage('页面不存在。', 404));

      if (url.pathname === `/r/${token}` && req.method === 'GET') {
        let task;
        try { task = workflow.getTaskByToken(token); } catch (error) {
          if (error instanceof WorkflowError && error.code === 'REVIEW_LINK_INVALID') return sendHtml(res, 404, renderErrorPage(error.message, 404));
          throw error;
        }
        const allowedNotices = new Set(['saved', 'unchanged', 'cancelled', 'confirmed', 'retried', 'already']);
        const rawNotice = url.searchParams.get('notice');
        return sendHtml(res, 200, renderTaskPage(task, token, { notice: allowedNotices.has(rawNotice) ? rawNotice : null }));
      }

      if (req.method !== 'POST' || !actionMatch) return sendHtml(res, 404, renderErrorPage('页面不存在或请求方式不支持。', 404));
      if (!String(req.headers['content-type'] || '').toLowerCase().startsWith('application/x-www-form-urlencoded')) {
        return sendHtml(res, 415, renderErrorPage('请求格式不受支持。', 415));
      }
      const body = await readBody(req);
      const form = new URLSearchParams(body);
      const action = form.get('action');
      let task;
      try { task = workflow.getTaskByToken(token); } catch (error) {
        if (error instanceof WorkflowError && error.code === 'REVIEW_LINK_INVALID') return sendHtml(res, 404, renderErrorPage(error.message, 404));
        throw error;
      }
      const submittedRevision = Number(form.get('revision'));
      if (!Number.isInteger(submittedRevision) || submittedRevision !== task.revision) {
        const message = '这张卡片已经过期：任务有了新的修订或状态变化。本次提交被拒绝，没有发送任何消息；请向智能体索取最新链接或刷新最新卡片后核对。';
        return sendHtml(res, 409, renderTaskPage(task, token, { error: message }));
      }
      if (!submittedRevision) return sendHtml(res, 422, renderTaskPage(task, token, { error: '缺少有效的版本号。' }));

      if (action === 'cancel') {
        if (task.status !== 'pending_confirmation') {
          return sendHtml(res, 409, renderTaskPage(task, token, { error: '只有待确认任务可以取消；已确认或已取消的任务状态不会因此改变。' }));
        }
        workflow.cancel(task.id, { actor: workflow.operator, source: 'review-ui' });
        return redirect(res, `/r/${token}?notice=cancelled`);
      }

      if (action === 'retry') {
        if (task.status === 'pending_confirmation' || task.status === 'cancelled') {
          return sendHtml(res, 409, renderTaskPage(task, token, { error: '当前状态没有可重试的发送失败项。' }));
        }
        try {
          await workflow.retryFromReview(token, workflow.operator);
        } catch (error) {
          if (error instanceof WorkflowError) {
            const fresh = workflow.getTask(task.id);
            return sendHtml(res, statusForError(error), renderTaskPage(fresh, token, { error: error.message }));
          }
          throw error;
        }
        return redirect(res, `/r/${token}?notice=retried`);
      }

      if (action === 'save') {
        if (task.status !== 'pending_confirmation') {
          return sendHtml(res, 409, renderTaskPage(task, token, { error: '只有待确认任务可以修改；当前任务已锁定为只读。' }));
        }
        const values = submittedValues(task, form);
        if (values.selected.size === 0) {
          return sendHtml(res, 422, renderTaskPage(task, token, { error: '至少勾选一个目标群；如果不想发送，请点击“取消分发”。', values }));
        }
        const selectedOrdered = orderedSelected(task, values.selected);
        for (const id of selectedOrdered) {
          const c = task.candidates.find((x) => x.groupId === id);
          const text = values.copies[id];
          if (!normalizeSubmittedText(text).trim()) {
            return sendHtml(res, 422, renderTaskPage(task, token, { error: `「${c.name}」已勾选但文案为空；请填写该群版本文案，或取消勾选该群。`, values }));
          }
        }
        const copies = {};
        for (const id of selectedOrdered) copies[id] = values.copies[id];
        try {
          const result = await workflow.revise(task.id, {
            targetGroupIds: selectedOrdered, copies, actor: workflow.operator, source: 'review-ui',
          });
          const newToken = result.reviewUrl ? result.reviewUrl.split('/r/')[1] : token;
          return redirect(res, `/r/${newToken}?notice=${result.changed ? 'saved' : 'unchanged'}`);
        } catch (error) {
          if (error instanceof WorkflowError && statusForError(error) === 422) {
            let fresh = task;
            try { fresh = workflow.getTaskByToken(token); } catch { /* 令牌已变则走通用错误页 */ }
            if (fresh.revision === task.revision) {
              return sendHtml(res, 422, renderTaskPage(fresh, token, { error: error.message, values }));
            }
          }
          throw error;
        }
      }

      if (action === 'confirm') {
        if (task.status !== 'pending_confirmation') {
          return redirect(res, `/r/${token}?notice=${task.status === 'cancelled' ? 'cancelled' : 'already'}`);
        }
        const values = submittedValues(task, form);
        if (!sameAsStored(task, values)) {
          const message = '检测到目标群或文案有尚未保存的修改，本次没有发送。请先点击“保存修改并重新确认”，核对新版本后再确认；如果只想确认原版本，请撤销未保存的修改后重新打开卡片。';
          return sendHtml(res, 409, renderTaskPage(task, token, { error: message, values }));
        }
        if (task.deliveries.length === 0) {
          return sendHtml(res, 422, renderTaskPage(task, token, { error: '当前没有已保存的目标群，不能发送。请先勾选目标群、填写文案并保存，或取消任务。', values }));
        }
        let result;
        try {
          result = await workflow.confirmFromReview(token, submittedRevision, workflow.operator);
        } catch (error) {
          if (error instanceof WorkflowError) {
            let fresh = task;
            try { fresh = workflow.getTaskByToken(token); } catch { /* 通用错误页 */ }
            if (fresh.revision === task.revision && fresh.status === 'pending_confirmation') {
              return sendHtml(res, statusForError(error), renderTaskPage(fresh, token, { error: error.message, values }));
            }
            return sendHtml(res, statusForError(error), renderErrorPage(error.message, statusForError(error)));
          }
          throw error;
        }
        return redirect(res, `/r/${token}?notice=${result.alreadyHandled ? 'already' : 'confirmed'}`);
      }

      return sendHtml(res, 400, renderErrorPage('未知操作。', 400));
    } catch (error) {
      const message = error?.message && !(error instanceof TypeError) ? error.message : '服务器内部错误';
      const status = statusForError(error);
      logger?.error?.('review_request_failed', { code: error?.code ?? error?.name ?? 'ERROR', status });
      if (!quiet) console.error('[counselor-workflow] request failed:', error?.stack ?? error);
      if (!res.headersSent) sendHtml(res, status, renderErrorPage(status >= 500 ? '服务器处理失败，操作结果未确认。请刷新卡片或向智能体查询任务状态，不要重复提交。' : message, status));
      else if (!res.writableEnded) res.end();
    }
  };

  const server = createServer((req, res) => { void handler(req, res); });
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  const address = server.address();
  const actualPort = typeof address === 'object' && address ? address.port : port;
  const url = `http://${host.includes(':') ? `[${host}]` : host}:${actualPort}`;
  workflow.reviewBaseUrl = url;
  // 只有真正取得端口所有权后才恢复中断任务；端口冲突的启动失败不触碰数据库。
  const startupRecovery = workflow.reconcileInterrupted();
  let closed = false;
  return {
    server, host, port: actualPort, url, startupRecovery,
    async close() {
      if (closed) return;
      closed = true;
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
