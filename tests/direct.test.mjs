import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { MockAdapter } from '../src/adapter-mock.mjs';
import { WorkflowError } from '../src/errors.mjs';
import { ReplayModel } from '../src/model-replay.mjs';
import { approvalCodeForTask, formatPrivateApproval } from '../src/qq-approval.mjs';
import { normalizeRoutes, resolveTargetGroupRefs } from '../src/routes.mjs';
import { registerNotifyTools, NOTIFY_TOOL_NAMES } from '../src/dsh-tools.mjs';
import { WorkflowService } from '../src/workflow.mjs';
import { FIXTURE_FILE, ROOT, makeTempDir, makeService, rawRoutes, removeTempDir } from './helpers.mjs';

const FAKE_TARGET = 'FAKEQQTARGETOPENID00000000000001';
const DIRECT_TEXT = '各位班长：\n今晚7:30在辅导员办公室开短会，请准时参加，并带上班级记录本。\n—— 导员';

class FakeQqAdapter {
  kind = 'qq';
  constructor() { this.sent = []; this.attempts = []; }
  async send(payload) {
    this.attempts.push(payload);
    this.sent.push(payload);
    return { ok: true, msgId: `FAKE-QQ-MSG-${this.sent.length}`, providerAt: '2026-12-20T11:30:00.000Z', simulated: false };
  }
}

function directHarness({ rules = false } = {}) {
  const dir = makeTempDir('direct-');
  const raw = rawRoutes();
  const target = raw.groups.find((group) => group.id === 'g-cadres');
  target.adapter = 'qq';
  target.channelId = FAKE_TARGET;
  target.name = '下级群1（各班班长群）';
  if (rules) for (const rule of raw.rules) rule.enabled = rule.id === 'r-class-monitors';
  const routes = normalizeRoutes(raw);
  const model = ReplayModel.fromFile(FIXTURE_FILE);
  const mock = new MockAdapter({ outboxFile: join(dir, 'mock-outbox.jsonl') });
  const qq = new FakeQqAdapter();
  const workflow = new WorkflowService({
    dbPath: join(dir, 'workflow.sqlite'), routes, model, adapter: mock, adapters: { qq }, operator: '测试导员',
    reviewBaseUrl: 'http://127.0.0.1:43110',
  });
  const cleanup = () => { workflow.close(); removeTempDir(dir); };
  return { dir, workflow, model, mock, qq, routes, cleanup };
}

test('导员原文定向发送：明确指定目标群，原文锁定不改写、不追加来源行、不调用任何模型', async () => {
  const h = directHarness();
  try {
    const result = h.workflow.prepareCounselorDirect({
      content: DIRECT_TEXT.replace(/\n/g, '\r\n'), targetGroupRefs: ['各班班长群'], actor: '测试导员',
    });
    assert.equal(result.taskKind, 'counselor-direct');
    assert.equal(result.status, 'pending_confirmation');
    assert.equal(result.revision, 1);
    assert.equal(result.simulated, false);
    assert.equal(result.adapterKind, 'qq');
    assert.equal(result.model.kind, 'counselor-direct');
    assert.deepEqual(result.deliveries.map((d) => d.groupId), ['g-cadres']);
    assert.deepEqual(h.model.calls, []);
    assert.equal(h.qq.attempts.length, 0);
    assert.equal(h.mock.attempts.length, 0);

    const task = h.workflow.getTask(result.taskId);
    assert.equal(task.taskKind, 'counselor-direct');
    assert.equal(task.status, 'pending_confirmation');
    assert.equal(task.approvedBy, null);
    assert.equal(task.source.rawText, DIRECT_TEXT);
    assert.equal(task.model.kind, 'counselor-direct');
    assert.equal(task.extraction.deadline_at, null);
    assert.equal(task.extraction.issuer, '测试导员');
    assert.equal(task.deliveries.length, 1);
    const d = task.deliveries[0];
    assert.equal(d.groupId, 'g-cadres');
    assert.equal(d.name, '下级群1（各班班长群）');
    assert.equal(d.text, DIRECT_TEXT, '导员正文应逐字保留（仅规范换行/去首尾空白），不能被模型润色');
    assert.equal(d.text.includes('来源：'), false, '导员本人原文不能追加来源行');
    assert.equal(d.copyOrigin, 'counselor-original');
    assert.equal(d.latest, null);
    assert.equal(task.approvals.length, 0);
    assert.equal(h.workflow.db.prepare('SELECT COUNT(*) n FROM send_log').get().n, 0);
  } finally { h.cleanup(); }
});

test('目标群解析：支持配置全名、简称、括号别名和 id；未知/歧义/来源群/未授权主动发言都拒绝', () => {
  const h = directHarness();
  try {
    for (const ref of ['各班班长群', '下级群1（各班班长群）', '下级群1', '班长群', 'g-cadres', ' G-CADRES ']) {
      assert.deepEqual(resolveTargetGroupRefs([ref], h.routes).map((g) => g.id), ['g-cadres'], `应解析到班长群：${ref}`);
    }
    assert.throws(() => resolveTargetGroupRefs(['2025级'], h.routes), (e) => e instanceof WorkflowError && e.code === 'TARGET_AMBIGUOUS');
    assert.throws(() => resolveTargetGroupRefs(['上级学工通知群（模拟源群）'], h.routes), (e) => e.code === 'TARGET_NOT_FOUND' && /来源群/.test(e.message));
    assert.throws(() => resolveTargetGroupRefs(['不存在的目标群'], h.routes), (e) => e.code === 'TARGET_NOT_FOUND');
    assert.throws(() => resolveTargetGroupRefs([], h.routes), (e) => e.code === 'INVALID_TARGETS');
    assert.throws(() => resolveTargetGroupRefs([''], h.routes), (e) => e.code === 'INVALID_TARGETS');
    assert.deepEqual(resolveTargetGroupRefs(['各班班长群', 'g-cadres'], h.routes).map((g) => g.id), ['g-cadres'], '同一群重复指定只保留一个目标');

    const raw = rawRoutes();
    raw.groups.find((g) => g.id === 'g-cadres').proactiveAllowed = false;
    assert.throws(() => resolveTargetGroupRefs(['g-cadres'], normalizeRoutes(raw)), (e) => e.code === 'PROACTIVE_NOT_ALLOWED');
  } finally { h.cleanup(); }
});

test('原文定向校验：空正文、未指定目标群、超过该群上限、缺少适配器都拒绝且不落任务/不发送', () => {
  const h = directHarness();
  try {
    const before = h.workflow.listTasks().length;
    assert.throws(() => h.workflow.prepareCounselorDirect({ content: '  \r\n ', targetGroupRefs: ['各班班长群'] }), (e) => e.code === 'INVALID_INPUT');
    assert.throws(() => h.workflow.prepareCounselorDirect({ content: DIRECT_TEXT, targetGroupRefs: [] }), (e) => e.code === 'INVALID_TARGETS');
    assert.throws(() => h.workflow.prepareCounselorDirect({ content: DIRECT_TEXT }), (e) => e.code === 'INVALID_TARGETS');
    assert.throws(() => h.workflow.prepareCounselorDirect({ content: '长'.repeat(521), targetGroupRefs: ['各班班长群'] }), (e) => e.code === 'COPY_TOO_LONG' && /不会让模型自动压缩或改写/.test(e.message));

    const raw = rawRoutes();
    const a = raw.groups.find((g) => g.id === 'g-cadres');
    a.adapter = 'qq'; a.channelId = FAKE_TARGET; a.name = '下级群1（各班班长群）';
    const dir = makeTempDir('direct-noadapter-');
    const onlyMock = new MockAdapter();
    const w = new WorkflowService({
      dbPath: join(dir, 'workflow.sqlite'), routes: normalizeRoutes(raw),
      model: ReplayModel.fromFile(FIXTURE_FILE), adapter: onlyMock, operator: '测试导员',
    });
    try {
      assert.throws(() => w.prepareCounselorDirect({ content: DIRECT_TEXT, targetGroupRefs: ['各班班长群'] }), (e) => e.code === 'ADAPTER_UNAVAILABLE');
      assert.equal(w.listTasks().length, 0);
    } finally { w.close(); removeTempDir(dir); }
    assert.equal(h.workflow.listTasks().length, before);
    assert.equal(h.qq.attempts.length, 0);
    assert.equal(h.mock.attempts.length, 0);
    assert.deepEqual(h.model.calls, []);
  } finally { h.cleanup(); }
});

test('导员定向任务：私聊确认卡展示原文/目标/确认码，确认后才逐字发送，重复确认不重发', async () => {
  const h = directHarness();
  try {
    const prepared = h.workflow.prepareCounselorDirect({ content: DIRECT_TEXT, targetGroupRefs: ['各班班长群'], actor: '测试导员' });
    const code = approvalCodeForTask(prepared.taskId);
    const task = h.workflow.getTask(prepared.taskId);
    const card = formatPrivateApproval(task);
    for (const expected of ['【辅导员工作流 · 导员定向群发待本人确认】', `确认码：${code}`, '下级群1（各班班长群）', '真实 QQ 发送', '【将原样发送的正文】', DIRECT_TEXT, '原文逐字发送', `确认发送 ${code}`, `取消发送 ${code}`, '确认前不会向任何目标群发送']) {
      assert.ok(card.includes(expected), `定向确认卡应包含：${expected}`);
    }
    assert.equal(card.includes('127.0.0.1'), false);
    assert.equal(card.includes('43110'), false);
    assert.equal(card.includes('来源：测试导员《'), false, '确认卡不能带通知来源行');
    assert.equal(h.qq.attempts.length, 0);
    await assert.rejects(() => h.workflow.confirmFromPrivateChat({ code: '999999' }), (e) => e.code === 'APPROVAL_CODE_NOT_FOUND');
    assert.equal(h.qq.attempts.length, 0);

    const confirmed = await h.workflow.confirmFromPrivateChat({ code, actor: '测试导员' });
    assert.equal(confirmed.dispatched, true);
    assert.equal(confirmed.task.status, 'sent');
    assert.equal(h.qq.sent.length, 1);
    assert.equal(h.qq.sent[0].text, DIRECT_TEXT);
    assert.deepEqual(h.qq.sent[0].group, {
      id: 'g-cadres', name: '下级群1（各班班长群）', channelId: FAKE_TARGET, adapter: 'qq', maxChars: 520, proactiveAllowed: true,
    });
    assert.equal(h.mock.attempts.length, 0);
    assert.deepEqual(h.model.calls, [], '定向任务全链路都不调用模型');
    const sent = h.workflow.getTask(prepared.taskId);
    assert.equal(sent.taskKind, 'counselor-direct');
    assert.equal(sent.deliveries[0].latest.status, 'sent');
    assert.equal(sent.deliveries[0].latest.msgId, 'FAKE-QQ-MSG-1');
    assert.equal(sent.approvals.at(-1).source, 'qq-private-chat');
    assert.equal(h.workflow.listLedger().some((row) => row.taskId === prepared.taskId), true);

    await assert.rejects(() => h.workflow.confirmFromPrivateChat({ code }), (e) => e.code === 'APPROVAL_CODE_NOT_FOUND');
    assert.equal(h.qq.sent.length, 1, '重复确认不重发');
  } finally { h.cleanup(); }
});

test('导员定向任务：私聊取消不发送；私聊修订正文仅对新版本生效、原文精确不改写、不调用模型', async () => {
  const h = directHarness();
  try {
    const cancelledTask = h.workflow.prepareCounselorDirect({ content: '这条取消，不应发送。', targetGroupRefs: ['g-cadres'] });
    const cancelCode = approvalCodeForTask(cancelledTask.taskId);
    const cancelled = h.workflow.cancelFromPrivateChat({ code: cancelCode, actor: '测试导员' });
    assert.equal(cancelled.status, 'cancelled');
    await assert.rejects(() => h.workflow.confirmFromPrivateChat({ code: cancelCode }), (e) => e.code === 'APPROVAL_CODE_NOT_FOUND');
    assert.equal(h.qq.attempts.length, 0);

    const prepared = h.workflow.prepareCounselorDirect({ content: DIRECT_TEXT, targetGroupRefs: ['g-cadres'] });
    const revisedText = '各位班长：\n改为明天中午12:10开会，地点不变。\n—— 导员';
    const revised = await h.workflow.revise(prepared.taskId, {
      copies: { 'g-cadres': revisedText }, actor: '测试导员', source: 'qq-private-chat', targetGroupIds: ['g-cadres', 'g-2025-grad'],
    });
    assert.equal(revised.revision, 2);
    assert.equal(revised.changed, true);
    assert.deepEqual(h.model.calls, [], '修订导员定向任务不调用文案模型');
    const task = h.workflow.getTask(prepared.taskId);
    assert.deepEqual(task.deliveries.map((d) => d.groupId).sort(), ['g-2025-grad', 'g-cadres']);
    const edited = task.deliveries.find((d) => d.groupId === 'g-cadres');
    assert.equal(edited.text, revisedText);
    assert.equal(edited.copyOrigin, 'counselor-original');
    assert.equal(edited.text.includes('来源：'), false);
    const addedMock = task.deliveries.find((d) => d.groupId === 'g-2025-grad');
    assert.equal(addedMock.text, DIRECT_TEXT, '仅增加目标群且未提供新正文时沿用导员原文，而不是让模型生成');
    assert.equal(addedMock.adapter, 'mock');
    assert.equal(task.adapterKind, 'mixed');
    assert.equal(h.qq.attempts.length, 0);
    const newCard = formatPrivateApproval(task);
    assert.equal(newCard.includes(revisedText), true);
    assert.equal(newCard.includes(DIRECT_TEXT), true);

    const confirmed = await h.workflow.confirmFromPrivateChat({ code: approvalCodeForTask(prepared.taskId), actor: '测试导员' });
    assert.equal(confirmed.task.status, 'sent');
    assert.equal(h.qq.sent.length, 1);
    assert.equal(h.qq.sent[0].text, revisedText, '发送修订后的锁定版本');
    assert.equal(h.mock.sent.length, 1);
    assert.equal(h.mock.sent[0].text, DIRECT_TEXT);
    assert.deepEqual(h.model.calls, []);
  } finally { h.cleanup(); }
});

function directTools(h, runtimeOverrides = {}) {
  const tools = [];
  const disposers = [];
  const ctx = {
    get(key) { return key === 'tools' ? { register(definition) { tools.push(definition); return () => {}; } } : undefined; },
    effect(fn) { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose); },
  };
  const runtime = {
    getCounselorOpenId: () => 'fake-counselor-openid-0001',
    resolveQqSessionOrigin: ({ agentId }) => {
      if (agentId === 'fake-c2c-counselor') return { scope: 'c2c', channelId: 'fake-counselor-openid-0001' };
      if (agentId === 'fake-c2c-other') return { scope: 'c2c', channelId: 'fake-other-openid-0002' };
      if (agentId === 'fake-group') return { scope: 'group', channelId: FAKE_TARGET };
      if (agentId === 'fake-desktop') return null;
      return null;
    },
    notifyCounselor: async (taskId) => {
      const msgId = `FAKE-PRIVATE-CARD-${taskId.slice(-6)}`;
      h.workflow.recordApprovalPrompt(taskId, { openidHash: 'fake-openid-hash', msgId });
      return { msgId, sent: true };
    },
    ...runtimeOverrides,
  };
  registerNotifyTools(ctx, { service: h.workflow, runtime });
  return { tools: Object.fromEntries(tools.map((t) => [t.name, t])), names: tools.map((t) => t.name), disposers };
}

test('第九个工具 notify_prepare_direct：仅授权导员 c2c 可制作定向任务并发私聊确认卡，不直接发送', async () => {
  const h = directHarness();
  try {
    const api = directTools(h);
    assert.equal(NOTIFY_TOOL_NAMES.length, 9);
    assert.deepEqual(api.names.sort(), [...NOTIFY_TOOL_NAMES].sort());
    const tool = api.tools.notify_prepare_direct;
    assert.equal(typeof tool.execute, 'function');
    assert.deepEqual(tool.parameters.required.sort(), ['message_text', 'target_groups']);
    for (const exec of [undefined, { agent: { id: 'fake-desktop' } }, { agent: { id: 'fake-group' } }, { agent: { id: 'fake-c2c-other' } }]) {
      await assert.rejects(() => tool.execute({ message_text: DIRECT_TEXT, target_groups: ['各班班长群'] }, exec), /只能在已授权导员的 QQ 私聊会话中执行/);
    }
    assert.equal(h.workflow.listTasks().length, 0, '非授权来源不能创建定向任务');
    assert.equal(h.qq.attempts.length, 0);

    const result = await tool.execute({ message_text: DIRECT_TEXT, target_groups: ['各班班长群'] }, { agent: { id: 'fake-c2c-counselor' } });
    assert.equal(result.taskKind, 'counselor-direct');
    assert.equal(result.status, 'pending_confirmation');
    assert.equal(result.simulated, false);
    assert.equal(result.privatePrompt.sent, true);
    assert.equal(result.reviewUrl, undefined, '真实任务不把本机网页链接返回给私聊模型');
    assert.equal(result.summary.includes('工作流未再调用模型抽取/改写'), true);
    assert.equal(result.summary.includes('不会将') || result.summary.includes('请等待导员本人回复确认码'), true);
    assert.equal(h.qq.attempts.length, 0, '工具只准备并发确认卡，不直接发送到群');
    assert.equal(h.mock.attempts.length, 0);
    assert.deepEqual(h.model.calls, []);
    const logged = h.workflow.db.prepare("SELECT detail_json FROM events WHERE event='approval_prompt_sent' AND task_id=?").get(result.taskId);
    assert.equal(JSON.parse(logged.detail_json).msgId, `FAKE-PRIVATE-CARD-${result.taskId.slice(-6)}`);

    const status = await api.tools.notify_status.execute({ task_id: result.taskId });
    assert.equal(status.task.taskKind, 'counselor-direct');
    assert.ok(status.summary.includes('导员本人定向原文发送'));
    assert.equal(status.summary.includes('未解析出确定时间'), false);
    assert.equal(status.task.model.kind, 'counselor-direct');
  } finally { h.cleanup(); }
});

test('notify_prepare_direct 参数校验：不明确/不存在目标群或空正文拒绝，不误调用上级通知工具', async () => {
  const h = directHarness();
  try {
    const api = directTools(h);
    const exec = { agent: { id: 'fake-c2c-counselor' } };
    await assert.rejects(() => api.tools.notify_prepare_direct.execute({ message_text: DIRECT_TEXT }, exec), /target_groups/);
    await assert.rejects(() => api.tools.notify_prepare_direct.execute({ message_text: '   ', target_groups: ['各班班长群'] }, exec), /不能为空/);
    await assert.rejects(() => api.tools.notify_prepare_direct.execute({ message_text: DIRECT_TEXT, target_groups: ['不存在的目标群'] }, exec), /未找到目标群/);
    await assert.rejects(() => api.tools.notify_prepare_direct.execute({ message_text: DIRECT_TEXT, target_groups: ['上级学工通知群（模拟源群）'] }, exec), /来源群/);
    assert.equal(h.workflow.listTasks().length, 0);
    assert.equal(h.qq.attempts.length, 0);
    assert.deepEqual(h.model.calls, []);
  } finally { h.cleanup(); }
});

test('notify_prepare_direct 模拟路由：创建模拟定向任务不含真实私聊；私聊提示失败仍待确认不发送', async () => {
  const dir = makeTempDir('direct-mock-');
  const svc = makeService({ dir });
  try {
    const h = { workflow: svc.workflow };
    const api = directTools(h);
    const exec = { agent: { id: 'fake-c2c-counselor' } };
    const simulated = await api.tools.notify_prepare_direct.execute({ message_text: '模拟定向消息：明天下午开会。', target_groups: ['g-cadres'] }, exec);
    assert.equal(simulated.simulated, true);
    assert.equal(simulated.taskKind, 'counselor-direct');
    assert.ok(simulated.reviewUrl.startsWith('http://127.0.0.1:43110/r/'));
    assert.equal(svc.adapter.attempts.length, 0);
    assert.deepEqual(svc.model.calls, []);
  } finally { svc.workflow.close(); removeTempDir(dir); }

  const real = directHarness();
  try {
    const api = directTools(real, { notifyCounselor: async () => { throw new Error('fake private send down'); } });
    const result = await api.tools.notify_prepare_direct.execute({ message_text: DIRECT_TEXT, target_groups: ['各班班长群'] }, { agent: { id: 'fake-c2c-counselor' } });
    assert.equal(result.privatePrompt.sent, false);
    assert.equal(result.status, 'pending_confirmation');
    assert.equal(result.summary.includes('尚未向任何目标群发送'), true);
    assert.equal(real.qq.attempts.length, 0);
    assert.equal(real.workflow.getTask(result.taskId).status, 'pending_confirmation');
  } finally { real.cleanup(); }
});
