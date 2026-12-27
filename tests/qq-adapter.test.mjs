import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { QqBotAdapter } from '../src/adapter-qq.mjs';
import { MockAdapter } from '../src/adapter-mock.mjs';
import { SendError } from '../src/errors.mjs';
import { renderTaskPage } from '../src/review-ui.mjs';
import { ReplayModel } from '../src/model-replay.mjs';
import { routeNotice, normalizeRoutes } from '../src/routes.mjs';
import { WorkflowService } from '../src/workflow.mjs';
import { readQqCredentials } from '../src/qq-credentials.mjs';
import { resolveQqGroupOrigin, resolveQqSessionOrigin } from '../src/qq-origin.mjs';
import { approvalCodeForTask, formatPrivateApproval } from '../src/qq-approval.mjs';
import { FIXTURE_FILE, ROOT, makeTempDir, removeTempDir, prepareDemo, rawRoutes, readText, NOTICE_FILE } from './helpers.mjs';

class FakeApiError extends Error {
  constructor(message, httpStatus, bizCode, bizMessage) {
    super(message);
    this.name = 'ApiError';
    this.httpStatus = httpStatus;
    this.path = '/v2/groups/test/messages';
    this.bizCode = bizCode;
    this.bizMessage = bizMessage;
  }
}

function sdkHarness(options = {}) {
  const instances = [];
  class FakeQQBot {
    constructor(opts) {
      this.opts = opts;
      this.sent = [];
      this.stopped = false;
      this.started = false;
      this.tokenCalls = 0;
      this.api = { getToken: async () => { this.tokenCalls += 1; if (options.tokenError) throw options.tokenError; return 'fake-token'; } };
      instances.push(this);
    }
    async start() { this.started = true; }
    stop() { this.stopped = true; }
    async send(message) {
      this.sent.push(message);
      if (options.sendError) throw options.sendError;
      return options.response ?? { id: 'QQ-REAL-MSG-001', timestamp: 1797750000 };
    }
  }
  return { sdk: { QQBot: FakeQQBot }, instances };
}

// 测试专用假 openid（与任何真实群/用户无关）。
const TARGET = '1234567890ABCDEF1234567890ABCDEF';
const SOURCE = 'ABCDEF0123456789ABCDEF0123456789';

test('QQ 官方 SDK 适配器：仅发主动群文本，不启动第二个 WebSocket，返回真实 msg_id', async () => {
  const h = sdkHarness();
  const adapter = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => ({ appId: '1900000001', appSecret: 'local-test-secret' }), now: () => new Date('2026-12-20T08:10:00Z') });
  try {
    const result = await adapter.send({ group: { channelId: TARGET, name: '下级群1（模拟名）' }, text: '各位班长：\n模拟测试通知' });
    assert.equal(result.ok, true);
    assert.equal(result.msgId, 'QQ-REAL-MSG-001');
    assert.equal(result.simulated, false);
    assert.equal(result.providerAt, new Date(1797750000 * 1000).toISOString());
    assert.equal(h.instances.length, 1);
    const bot = h.instances[0];
    assert.equal(bot.started, false, '不启动第二个网关连接');
    assert.equal(bot.tokenCalls, 1);
    assert.equal(bot.sent.length, 1);
    assert.deepEqual(bot.sent[0], { target: { scope: 'group', targetId: TARGET }, msgType: 0, content: '各位班长：\n模拟测试通知' });
    assert.equal(bot.opts.appId, '1900000001');
    assert.equal(bot.opts.appSecret, 'local-test-secret');
    assert.equal(bot.opts.transport, 'websocket');
  } finally { adapter.close(); }
  assert.equal(h.instances[0].stopped, true);
});

test('QQ 适配器：缺少凭据或目标是 mock 占位符时不实例化/不调用网络', async () => {
  const h = sdkHarness();
  let called = 0;
  const missing = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => { called += 1; return null; } });
  await assert.rejects(() => missing.send({ group: { channelId: TARGET }, text: 'x' }), (e) => e instanceof SendError && e.code === 'QQ_NOT_CONFIGURED' && e.retryable === false);
  assert.equal(called, 1);
  assert.equal(h.instances.length, 0);
  const adapter = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => { throw new Error('should not read'); } });
  for (const channelId of ['mock:group:2025-grad', '123456789', '', '上级群1']) {
    await assert.rejects(() => adapter.send({ group: { channelId }, text: 'x' }), (e) => e instanceof SendError && e.code === 'INVALID_QQ_TARGET');
  }
  assert.equal(h.instances.length, 0);
});

test('QQ 适配器：可用性按实时绑定凭据判断，不把仅安装 SDK 当成已绑定，也不创建网络客户端', () => {
  const h = sdkHarness();
  let credentials = null;
  const adapter = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => credentials });
  assert.equal(adapter.isAvailable(), false);
  assert.equal(h.instances.length, 0);
  credentials = { appId: '1900000001', appSecret: 'local-test-secret' };
  assert.equal(adapter.isAvailable(), true);
  assert.equal(h.instances.length, 0, '检查模式不能建立机器人/发起网络请求');
  credentials = { appId: '1900000001', appSecret: '' };
  assert.equal(adapter.isAvailable(), false);
  credentials = Promise.resolve({ appId: '1900000001', appSecret: 'local-test-secret' });
  assert.equal(adapter.isAvailable(), false, '无法同步确认的异步凭据不能标为可用');
  const throwing = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => { throw new Error('unreadable'); } });
  assert.equal(throwing.isAvailable(), false);
  assert.equal(h.instances.length, 0);
});

test('QQ 适配器：token 预取失败是“未发送的明确失败”，与发送后网络未知区分', async () => {
  const h1 = sdkHarness({ tokenError: new FakeApiError('bad token', 401) });
  const a1 = new QqBotAdapter({ sdk: h1.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  await assert.rejects(() => a1.send({ group: { channelId: TARGET }, text: 'x' }), (e) => e instanceof SendError && e.code === 'QQ_AUTH_FAILED' && e.retryable === false && e.details.stage === 'token');
  assert.equal(h1.instances[0].sent.length, 0);

  const h2 = sdkHarness({ sendError: new FakeApiError('timeout', 0) });
  const a2 = new QqBotAdapter({ sdk: h2.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  await assert.rejects(() => a2.send({ group: { channelId: TARGET }, text: 'x' }), (e) => e instanceof SendError && e.code === 'NETWORK_UNCERTAIN' && e.ambiguous === true && e.retryable === false && e.details.ambiguous === true);
  assert.equal(h2.instances[0].sent.length, 1);
});

test('QQ 适配器错误分类：429 可重试；401/403/400过长不可重试；5xx 明确错误', async () => {
  for (const scenario of [
    { error: new FakeApiError('rate limit', 429, 22005), code: 'RATE_LIMITED', retryable: true },
    { error: new FakeApiError('forbidden', 403, 11253), code: 'PERMISSION_DENIED', retryable: false },
    { error: new FakeApiError('unauthorized', 401), code: 'QQ_AUTH_FAILED', retryable: false },
    { error: new FakeApiError('content too long', 400, 40034, 'content length exceeds limit'), code: 'MESSAGE_TOO_LONG', retryable: false },
    { error: new FakeApiError('bad request', 400, 40000), code: 'QQ_API_ERROR', retryable: false },
    { error: new FakeApiError('internal error', 500), code: 'QQ_API_ERROR', retryable: true },
  ]) {
    const h = sdkHarness({ sendError: scenario.error });
    const adapter = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
    await assert.rejects(() => adapter.send({ group: { channelId: TARGET }, text: 'x' }), (e) => e instanceof SendError && e.code === scenario.code && e.retryable === scenario.retryable && e.ambiguous === false);
  }
});

test('QQ 适配器：缺 msg_id 或非结构化发送异常都保守标记为 unknown，绝不声称成功', async () => {
  const noId = sdkHarness({ response: { id: '', timestamp: 1 } });
  const a1 = new QqBotAdapter({ sdk: noId.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  await assert.rejects(() => a1.send({ group: { channelId: TARGET }, text: 'x' }), (e) => e instanceof SendError && e.code === 'INVALID_QQ_RESPONSE' && e.ambiguous === true);
  const generic = sdkHarness({ sendError: new TypeError('response parse boom') });
  const a2 = new QqBotAdapter({ sdk: generic.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  await assert.rejects(() => a2.send({ group: { channelId: TARGET }, text: 'x' }), (e) => e instanceof SendError && e.code === 'QQ_SDK_UNCERTAIN' && e.ambiguous === true && e.retryable === false);
});

test('QQ 适配器：重新绑定更换凭据时关闭旧 REST 客户端并重建', async () => {
  const h = sdkHarness();
  let creds = { appId: '1', appSecret: 'old' };
  const adapter = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => creds });
  await adapter.send({ group: { channelId: TARGET }, text: 'one' });
  creds = { appId: '2', appSecret: 'new' };
  await adapter.send({ group: { channelId: TARGET }, text: 'two' });
  assert.equal(h.instances.length, 2);
  assert.equal(h.instances[0].stopped, true);
  assert.equal(h.instances[1].opts.appId, '2');
  adapter.close();
  assert.equal(h.instances[1].stopped, true);
});

test('混合路由：mock 目标走模拟，真实目标走 QQ；不把含真实发送的任务标成模拟', async () => {
  const dir = makeTempDir('mixed-');
  const routesRaw = rawRoutes();
  const grad = routesRaw.groups.find((g) => g.id === 'g-2025-grad');
  grad.adapter = 'qq';
  grad.channelId = TARGET;
  grad.proactiveAllowed = true;
  const routes = normalizeRoutes(routesRaw);
  const h = sdkHarness({ response: { id: 'QQ-GROUP-MSG-REAL-1', timestamp: '2026-12-20T08:20:00.000Z' } });
  const mock = new MockAdapter();
  const qq = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  const workflow = new WorkflowService({ dbPath: join(dir, 'workflow.sqlite'), routes, model: ReplayModel.fromFile(FIXTURE_FILE), adapter: mock, adapters: { qq }, operator: '测试导员' });
  try {
    const prepared = await prepareDemo(workflow);
    assert.equal(prepared.simulated, false);
    assert.equal(prepared.adapterKind, 'mixed');
    let task = workflow.getTask(prepared.taskId);
    assert.equal(task.simulated, false);
    assert.equal(task.adapterKind, 'mixed');
    assert.deepEqual(task.deliveries.map((d) => d.adapter), ['mock', 'qq', 'mock']);
    assert.equal(mock.attempts.length, 0);
    assert.equal(h.instances.length, 0, '确认前不初始化 SDK 客户端、不取 token');
    const html = renderTaskPage(task, prepared.reviewUrl.split('/r/')[1]);
    assert.ok(html.includes('混合渠道 · 含真实 QQ 发送'));
    assert.ok(html.includes('真实发送：'));
    assert.equal(html.includes('此任务只使用 mock 适配器'), false);
    const token = prepared.reviewUrl.split('/r/')[1];
    const confirmed = await workflow.confirmFromReview(token, 1);
    assert.equal(confirmed.task.status, 'sent');
    assert.equal(mock.sent.length, 2);
    assert.deepEqual(mock.sent.map((s) => s.groupId), ['g-2025-undergrad', 'g-cadres']);
    assert.equal(h.instances.length, 1);
    assert.equal(h.instances[0].sent.length, 1);
    const qqDelivery = task.deliveries.find((d) => d.groupId === 'g-2025-grad');
    assert.equal(h.instances[0].sent[0].content, qqDelivery.text);
    assert.deepEqual(h.instances[0].sent[0].target, { scope: 'group', targetId: TARGET });
    task = workflow.getTask(prepared.taskId);
    const latest = task.deliveries.find((d) => d.groupId === 'g-2025-grad').latest;
    assert.equal(latest.msgId, 'QQ-GROUP-MSG-REAL-1');
    assert.equal(latest.status, 'sent');
    assert.equal(latest.adapter, 'qq');
    assert.equal(latest.operator, '测试导员');
    assert.equal(task.simulated, false);
  } finally { workflow.close(); qq.close(); removeTempDir(dir); }
});

test('本机真实测试路由（routes.local.json 已忽略）映射到一个或多个真实目标群；公开仓库只提交模拟模板', { skip: !existsSync(join(ROOT, 'config', 'routes.local.json')) }, () => {
  const routes = normalizeRoutes(JSON.parse(readFileSync(join(ROOT, 'config', 'routes.local.json'), 'utf8')));
  const sample = ReplayModel.fromFile(FIXTURE_FILE).cases[0].extraction;
  const candidates = routeNotice(sample, readText(NOTICE_FILE), routes).filter((c) => c.suggested);
  // 本机测试路由可随用户新增临时目标群扩展（例如多目标验收），这里只验证所有命中的真实目标均安全配置。
  assert.ok(candidates.length >= 1, '本机真实路由应至少命中一个真实目标群');
  for (const candidate of candidates) {
    const target = routes.groups.find((g) => g.id === candidate.groupId);
    assert.equal(target.adapter, 'qq');
    assert.equal(target.kind, 'target');
    assert.equal(target.proactiveAllowed, true);
    assert.equal(routes.groups.some((g) => g.kind === 'source' && g.channelId !== target.channelId), true);
  }
  assert.equal(new Set(candidates.map((c) => c.groupId)).size, candidates.length);
  const publicRoutes = normalizeRoutes(JSON.parse(readFileSync(join(ROOT, 'config', 'routes.json'), 'utf8')));
  assert.equal(publicRoutes.groups.every((g) => g.adapter === 'mock' && g.channelId.startsWith('mock:')), true);
});

test('凭据只读解析：优先环境变量、可解析官方 im-qqbot 配置块（测试用假凭据）', () => {
  const dir = makeTempDir('creds-');
  try {
    const fakePatch = join(dir, 'cordis.patch.yml');
    const fakeSecret = 'FAKE_ONLY_secret_value_123';
    writeFileSync(fakePatch, [
      '- id: other', '  config:', '    appId: not-this', '    appSecret: also-not-this',
      '- id: im-qqbot', '  config:', "      appId: '1234567890'", `    appSecret: "${fakeSecret}"`, '    requireMention: false',
      '- id: later', '  config:', '    appSecret: later-value',
    ].join('\n'));
    const fromProfile = readQqCredentials({ env: {}, patchFile: fakePatch });
    assert.deepEqual(fromProfile, { appId: '1234567890', appSecret: fakeSecret, source: 'official-dsh-qqbot-profile' });
    const fromEnv = readQqCredentials({ env: { QQBOT_APPID: 'env-id', QQBOT_SECRET: 'env-secret' }, patchFile: join(dir, 'missing.yml') });
    assert.deepEqual(fromEnv, { appId: 'env-id', appSecret: 'env-secret', source: 'env' });
    assert.equal(readQqCredentials({ env: {}, patchFile: join(dir, 'missing.yml') }), null);
  } finally { removeTempDir(dir); }
});

test('QQ 来源反查：只按官方 session 映射取得群 openid；未知会话回退手动入口', async () => {
  const dir = makeTempDir('origin-');
  try {
    const file = join(dir, 'model-prefs.json');
    writeFileSync(file, JSON.stringify({ sessionIds: { [`qqbot:1900000001:group:${SOURCE}`]: 'session-qq-upper', 'qqbot:1900000001:c2c:ABC': 'session-private' } }));
    assert.deepEqual(resolveQqGroupOrigin({ agentId: 'session-qq-upper', prefsFile: file }), { scope: 'group', channelId: SOURCE, sessionId: 'session-qq-upper', prefsSource: 'official-dsh-qqbot-model-prefs' });
    assert.deepEqual(resolveQqSessionOrigin({ agentId: 'session-private', prefsFile: file }), { scope: 'c2c', channelId: 'ABC', sessionId: 'session-private', prefsSource: 'official-dsh-qqbot-model-prefs' });
    assert.equal(resolveQqGroupOrigin({ agentId: 'session-private', prefsFile: file }), null);
    assert.equal(resolveQqGroupOrigin({ agentId: 'session-unknown', prefsFile: file }), null);
    assert.equal(resolveQqGroupOrigin({ agentId: 'x', prefsFile: join(dir, 'missing.json') }), null);
  } finally { removeTempDir(dir); }
});

test('QQ 私聊确认：文案含完整预览、确认码和回复口令，不含仅电脑可用的回环链接', async () => {
  const dir = makeTempDir('private-ui-');
  const routesRaw = rawRoutes();
  for (const rule of routesRaw.rules) rule.enabled = rule.id === 'r-class-monitors';
  const target = routesRaw.groups.find((g) => g.id === 'g-cadres');
  target.adapter = 'qq';
  target.channelId = TARGET;
  target.name = '下级群1（各班班长群）';
  const h = sdkHarness({ response: { id: 'QQ-PRIVATE-CONFIRM-MSG-1', timestamp: '2026-12-20T08:30:00Z' } });
  const mock = new MockAdapter();
  const qq = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  const workflow = new WorkflowService({ dbPath: join(dir, 'workflow.sqlite'), routes: normalizeRoutes(routesRaw), model: ReplayModel.fromFile(FIXTURE_FILE), adapter: mock, adapters: { qq }, operator: '导员' });
  try {
    const prepared = await prepareDemo(workflow);
    let task = workflow.getTask(prepared.taskId);
    assert.equal(task.simulated, false);
    assert.equal(task.adapterKind, 'qq');
    const code = approvalCodeForTask(task.id);
    assert.equal(task.approvalCode, code);
    assert.match(code, /^[1-9]\d{5}$/, '确认码应是首位非零的 6 位纯数字');
    assert.equal(approvalCodeForTask(task.id), code, '同一任务 id 的确认码稳定');
    assert.notEqual(approvalCodeForTask('task_0123456789abcdef'), approvalCodeForTask('task_fedcba9876543210'));
    const prompt = formatPrivateApproval(task);
    for (const expected of ['【辅导员工作流 · 待导员确认】', `确认码：${code}`, '下级群1（各班班长群）', '真实 QQ 发送', '【拟发送文案】', task.deliveries[0].text, `确认发送 ${code}`, `取消发送 ${code}`, '确认前不会向目标群发送']) {
      assert.ok(prompt.includes(expected), `私聊确认卡应包含 ${expected}`);
    }
    assert.equal(prompt.includes('127.0.0.1'), false);
    assert.equal(prompt.includes('43110'), false);
    // 尚未经私聊确认：不能发送。
    assert.equal(h.instances.length, 0);
    // 错误的确认码不改变任务。
    await assert.rejects(() => workflow.confirmFromPrivateChat({ code: 'WRONG999' }), (e) => e.code === 'APPROVAL_CODE_NOT_FOUND');
    assert.equal(workflow.getTask(prepared.taskId).status, 'pending_confirmation');
    assert.equal(h.instances.length, 0);
    // 纯数字确认码也可带 task_ 前缀；私聊确认后真实 adapter 实际收到锁定文案。
    const confirmed = await workflow.confirmFromPrivateChat({ code: code.toLowerCase(), actor: '导员' });
    assert.equal(confirmed.dispatched, true);
    assert.equal(confirmed.task.status, 'sent');
    assert.equal(h.instances[0].sent.length, 1);
    assert.equal(h.instances[0].sent[0].content, task.deliveries[0].text);
    assert.deepEqual(h.instances[0].sent[0].target, { scope: 'group', targetId: TARGET });
    task = workflow.getTask(prepared.taskId);
    assert.equal(task.deliveries[0].latest.msgId, 'QQ-PRIVATE-CONFIRM-MSG-1');
    assert.equal(task.deliveries[0].latest.operator, '导员');
    assert.equal(task.approvals.at(-1).source, 'qq-private-chat');
    assert.equal(task.approvals.at(-1).action, 'approved');
    assert.equal(task.approvals.at(-1).detail.approvalCode, code);
    // 重复回复确认不会再次发送。
    await assert.rejects(() => workflow.confirmFromPrivateChat({ code }), (e) => e.code === 'APPROVAL_CODE_NOT_FOUND');
    assert.equal(h.instances[0].sent.length, 1);
  } finally { workflow.close(); qq.close(); removeTempDir(dir); }
});

test('QQ 私聊取消：授权私聊按确认码可取消；取消后不发送', async () => {
  const dir = makeTempDir('private-cancel-');
  const routesRaw = rawRoutes();
  for (const rule of routesRaw.rules) rule.enabled = rule.id === 'r-class-monitors';
  const target = routesRaw.groups.find((g) => g.id === 'g-cadres');
  target.adapter = 'qq'; target.channelId = TARGET;
  const h = sdkHarness();
  const qq = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  const workflow = new WorkflowService({ dbPath: join(dir, 'workflow.sqlite'), routes: normalizeRoutes(routesRaw), model: ReplayModel.fromFile(FIXTURE_FILE), adapter: new MockAdapter(), adapters: { qq }, operator: '导员' });
  try {
    const prepared = await prepareDemo(workflow);
    const result = workflow.cancelFromPrivateChat({ code: approvalCodeForTask(prepared.taskId), actor: '导员' });
    assert.equal(result.status, 'cancelled');
    assert.equal(workflow.getTask(prepared.taskId).status, 'cancelled');
    assert.equal(h.instances.length, 0);
    await assert.rejects(() => workflow.confirmFromPrivateChat({ code: approvalCodeForTask(prepared.taskId) }), (e) => e.code === 'APPROVAL_CODE_NOT_FOUND');
    assert.equal(h.instances.length, 0);
  } finally { workflow.close(); qq.close(); removeTempDir(dir); }
});

test('QQ 私聊自然语言确认：只有一条待确认真实任务可省略确认码；多条时必须带码', async () => {
  const dir = makeTempDir('private-multi-');
  const routesRaw = rawRoutes();
  for (const rule of routesRaw.rules) rule.enabled = rule.id === 'r-class-monitors';
  const target = routesRaw.groups.find((g) => g.id === 'g-cadres');
  target.adapter = 'qq'; target.channelId = TARGET;
  const h = sdkHarness({ response: { id: 'QQ-MSG-ONE', timestamp: 1797750000 } });
  const qq = new QqBotAdapter({ sdk: h.sdk, credentialProvider: () => ({ appId: '1', appSecret: 's' }) });
  const workflow = new WorkflowService({ dbPath: join(dir, 'workflow.sqlite'), routes: normalizeRoutes(routesRaw), model: ReplayModel.fromFile(FIXTURE_FILE), adapter: new MockAdapter(), adapters: { qq }, operator: '导员' });
  try {
    const a = await prepareDemo(workflow, { sourceMsgId: 'private-multi-a' });
    const first = await workflow.confirmFromPrivateChat({}); // 只有一条，可以不写码
    assert.equal(first.task.status, 'sent');
    assert.equal(first.task.id, a.taskId);
    const b = await prepareDemo(workflow, { sourceMsgId: 'private-multi-b' });
    const c = await prepareDemo(workflow, { sourceMsgId: 'private-multi-c' });
    await assert.rejects(() => workflow.confirmFromPrivateChat({}), (e) => e.code === 'APPROVAL_CODE_REQUIRED');
    assert.equal(workflow.getTask(b.taskId).status, 'pending_confirmation');
    assert.equal(workflow.getTask(c.taskId).status, 'pending_confirmation');
    const second = await workflow.confirmFromPrivateChat({ code: approvalCodeForTask(c.taskId) });
    assert.equal(second.task.id, c.taskId);
    assert.equal(second.task.status, 'sent');
    assert.equal(h.instances[0].sent.length, 2);
  } finally { workflow.close(); qq.close(); removeTempDir(dir); }
});
