import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { apply, inject, name as pluginName } from '../index.js';
import { NOTIFY_TOOL_NAMES } from '../src/dsh-tools.mjs';
import { DshLlmModel } from '../src/model-dsh.mjs';
import { WorkflowError } from '../src/errors.mjs';
import { FIXTURE_FILE, NOTICE_FILE, ROOT, makeTempDir, removeTempDir, readText } from './helpers.mjs';

const fixture = JSON.parse(readFileSync(FIXTURE_FILE, 'utf8'));
const realCase = fixture.cases[0];
const cleanup = [];
test.after(async () => { for (const fn of cleanup.reverse()) await fn(); });

async function* chunks(text, finish = { kind: 'stop' }) {
  yield { type: 'text-delta', index: 0, text };
  yield { type: 'block-end', index: 0, block: { type: 'text', text } };
  yield { type: 'finish', reason: finish, usage: { inputTokens: 1, outputTokens: 1 } };
}

function extractionJson() { return JSON.stringify(realCase.extraction); }
function requestedGroupIds(options) {
  const prompt = options.messages[0].content[0].text;
  return [...new Set([...prompt.matchAll(/"group_id":\s*"(g-[^"]+)"/g)].map((m) => m[1]))];
}
function draftJson(options) {
  const ids = requestedGroupIds(options);
  return JSON.stringify({ copies: ids.map((id) => ({ group_id: id, text: realCase.copies[id], focus: '群特定重点' })) });
}

function fakeLlm(handlers = {}) {
  const calls = [];
  return {
    calls,
    async *stream(options) {
      calls.push(options);
      if (handlers.before) await handlers.before(options, calls.length);
      if (options.system.includes('通知信息抽取组件')) {
        const custom = handlers.extract?.(options, calls.filter((o) => o.system === options.system).length);
        yield* chunks(custom ?? extractionJson());
      } else if (options.system.includes('新媒体文案助手')) {
        const custom = handlers.draft?.(options, calls.filter((o) => o.system === options.system).length);
        yield* chunks(custom ?? draftJson(options));
      } else {
        yield* chunks('{}');
      }
    },
  };
}

test('DSH LLM 适配器按当前 provider/model 调用公开 stream 接口并解析抽取与文案', async () => {
  const llm = fakeLlm();
  const model = new DshLlmModel({ llm, provider: 'deepseek-account', model: 'deepseek-flash', maxAttempts: 2 });
  assert.equal(model.info().kind, 'dsh-llm');
  assert.equal(model.info().provider, 'deepseek-account');
  const raw = readText(NOTICE_FILE);
  const extraction = await model.extract(raw);
  assert.equal(extraction.is_notice, true);
  assert.equal(extraction.title, '关于开展2027年寒假“返家乡”社会实践项目申报的通知');
  assert.equal(llm.calls.length, 1);
  const first = llm.calls[0];
  assert.equal(first.provider, 'deepseek-account');
  assert.equal(first.model, 'deepseek-flash');
  assert.equal(first.messages[0].role, 'user');
  assert.equal(first.messages[0].content[0].type, 'text');
  assert.ok(first.system.includes('只输出一个合法 JSON 对象'));
  assert.ok(first.signal instanceof AbortSignal);
  assert.equal(first.signal.aborted, false);
  const targets = [
    { groupId: 'g-2025-undergrad', name: '本科', maxChars: 700, styleHint: '' },
    { groupId: 'g-2025-grad', name: '研究生', maxChars: 380, styleHint: '' },
  ];
  const copies = await model.draft({ extraction, targets, rawText: raw, footerFor: () => '来源：测试《标题》' });
  assert.ok(copies['g-2025-undergrad'].text.startsWith('各位同学'));
  assert.ok(copies['g-2025-grad'].text.startsWith('各位研究生同学'));
  assert.equal(llm.calls.length, 2);
});

test('DSH LLM 适配器：首次非法 JSON / 超长或重复文案会带校验原因重试，成功则返回', async () => {
  const llm = fakeLlm({
    extract(options, attempt) { return attempt === 1 ? '这不是 JSON' : `\`\`\`json\n${extractionJson()}\n\`\`\``; },
  });
  const model = new DshLlmModel({ llm, provider: 'p', model: 'm', maxAttempts: 2 });
  const raw = readText(NOTICE_FILE);
  const extraction = await model.extract(raw);
  assert.equal(extraction.title, realCase.extraction.title);
  assert.equal(llm.calls.filter((o) => o.system.includes('通知信息抽取组件')).length, 2);
  assert.match(llm.calls[1].messages[0].content[0].text, /上一次输出未通过校验/);

  const draftLlm = fakeLlm({
    draft(options, attempt) {
      const ids = requestedGroupIds(options);
      if (attempt === 1) return JSON.stringify({ copies: ids.map((id) => ({ group_id: id, text: '完全相同', focus: '' })) });
      return JSON.stringify({ copies: ids.map((id) => ({ group_id: id, text: realCase.copies[id], focus: '' })) });
    },
  });
  const draftModel = new DshLlmModel({ llm: draftLlm, provider: 'p', model: 'm', maxAttempts: 2 });
  const targets = [
    { groupId: 'g-2025-grad', name: '研究生', maxChars: 380, styleHint: '' },
    { groupId: 'g-cadres', name: '班长', maxChars: 520, styleHint: '' },
  ];
  const copies = await draftModel.draft({ extraction, targets, rawText: raw, footerFor: () => '来源：测试《标题》' });
  assert.ok(copies['g-2025-grad'].text.startsWith('各位研究生同学'));
  assert.equal(draftLlm.calls.length, 2);
  assert.match(draftLlm.calls[1].messages[0].content[0].text, /相同文案|超过上限/);
});

test('DSH LLM 适配器：模型终止错误转成明确 WorkflowError，不伪装成成功', async () => {
  const llm = {
    async *stream() {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_SIGN_IN_REQUIRED', message: '模拟：账号未登录' } } };
    },
  };
  const model = new DshLlmModel({ llm, provider: 'p', model: 'm', maxAttempts: 1 });
  await assert.rejects(() => model.extract('通知'), (error) => error instanceof WorkflowError && error.code === 'MODEL_CALL_FAILED' && error.message.includes('ACCOUNT_SIGN_IN_REQUIRED'));
});

test('DSH 插件注册九个工具且私聊确认/定向工具拒绝非私聊来源；真实模型适配路径用假 LLM 验证', async () => {
  assert.equal(inject.includes('tools'), true);
  assert.equal(inject.includes('llm'), true);
  assert.equal(pluginName, 'counselor-notification-workflow');
  const dir = makeTempDir('plugin-');
  cleanup.push(async () => removeTempDir(dir));
  const llm = fakeLlm();
  const registered = [];
  const disposers = [];
  const infoLogs = [];
  const preStepHandlers = [];
  const eventHandlers = new Map();
  const ctx = {
    get(key) {
      if (key === 'tools') return { register(def) { registered.push(def); return () => {}; } };
      if (key === 'llm') return llm;
      if (key === 'agentDefaultModel') return { currentSelection: () => ({ provider: 'deepseek-account', model: 'deepseek-flash' }) };
      return undefined;
    },
    on(event, handler, options) {
      const registration = { handler, options, disposed: false };
      if (event === 'agent/pre-step') preStepHandlers.push(registration);
      if (!eventHandlers.has(event)) eventHandlers.set(event, []);
      eventHandlers.get(event).push(registration);
      return () => { registration.disposed = true; };
    },
    effect(fn) { const d = fn(); if (typeof d === 'function') disposers.push(d); },
    logger: { info: (m) => infoLogs.push(m), warn: (m) => infoLogs.push(m) },
  };
  await apply(ctx, { dataDir: dir, routesFile: join(ROOT, 'config', 'routes.mock.json'), startReviewServer: false, operator: '测试导员', adapter: 'mock' });
  try {
    assert.equal(preStepHandlers.length, 1, '必须注册一个全局 agent/pre-step 确定性入口守卫');
    assert.equal(preStepHandlers[0].options?.global, true);
    assert.equal(preStepHandlers[0].options?.prepend, true, '守卫必须 prepend 到最外层，防止其他 pre-step 监听器给空消息追加上下文后仍触发模型');
    assert.equal(typeof preStepHandlers[0].handler, 'function');
    assert.equal(eventHandlers.get('agent/inbox/inserted')?.length, 1);
    assert.equal(eventHandlers.get('agent/status')?.length, 1);
    assert.equal(eventHandlers.get('agent/inbox/inserted')[0].options?.global, true);
    assert.equal(eventHandlers.get('agent/status')[0].options?.global, true);
    // 其他内建插件也用 prepend；重载后仅注册一次仍可能排到我们前面。每次新输入/开始 running 应重新置顶。
    eventHandlers.get('agent/inbox/inserted')[0].handler({ agent: { id: 'fake-agent' }, message: { id: 'fake-message' } });
    assert.equal(preStepHandlers.filter((r) => !r.disposed).length, 1, '重排后只能保留一个有效的 pre-step 守卫');
    assert.equal(preStepHandlers[0].disposed, true);
    const rearmed = preStepHandlers.filter((r) => !r.disposed)[0];
    assert.equal(rearmed.options?.global, true);
    assert.equal(rearmed.options?.prepend, true);
    assert.equal(rearmed.handler, preStepHandlers[0].handler);
    eventHandlers.get('agent/status')[0].handler({ agent: { id: 'fake-agent' }, status: 'idle' });
    assert.equal(preStepHandlers.filter((r) => !r.disposed).length, 1, 'idle 状态无需重排');
    eventHandlers.get('agent/status')[0].handler({ agent: { id: 'fake-agent' }, status: 'running' });
    assert.equal(preStepHandlers.filter((r) => !r.disposed).length, 1);
    assert.equal(rearmed.disposed, true, 'running 前再次置顶，替换旧的有效注册');
    assert.equal(preStepHandlers.filter((r) => !r.disposed)[0].options?.prepend, true);
    assert.deepEqual(registered.map((t) => t.name).sort(), [...NOTIFY_TOOL_NAMES].sort());
    for (const def of registered) {
      assert.ok(NOTIFY_TOOL_NAMES.includes(def.name));
      assert.ok(def.description && def.parameters && def.output?.schema && typeof def.execute === 'function');
    }
    assert.equal(infoLogs.some((m) => m.includes('辅导员通知分发确认台已启动')), false);
    const byName = Object.fromEntries(registered.map((t) => [t.name, t]));
    // 新增的私聊确认工具带严格来源限制：无 QQ 私聊会话身份（桌面/群聊/子代理）一律拒绝。
    await assert.rejects(() => byName.notify_private_confirm.execute({}), /只能在已授权导员的 QQ 私聊会话中执行/);
    await assert.rejects(() => byName.notify_private_cancel.execute({}), /只能在已授权导员的 QQ 私聊会话中执行/);
    await assert.rejects(() => byName.notify_prepare_direct.execute({ message_text: '这条不能从桌面直接建定向任务。', target_groups: ['g-cadres'] }), /只能在已授权导员的 QQ 私聊会话中执行/);
    const prepared = await byName.notify_prepare.execute({
      raw_text: readText(NOTICE_FILE), source_group_id: 'mock:plugin-src', source_msg_id: 'plugin-msg-1', source_group_name: '上级群（模拟）',
    });
    assert.equal(prepared.ignored, false);
    assert.equal(prepared.status, 'pending_confirmation');
    assert.equal(prepared.model.kind, 'dsh-llm');
    assert.equal(prepared.model.provider, 'deepseek-account');
    assert.deepEqual(prepared.deliveries.map((d) => d.groupId), ['g-2025-undergrad', 'g-2025-grad', 'g-cadres']);
    assert.match(prepared.reviewUrl, /^http:\/\/127\.0\.0\.1:43110\/r\//);
    assert.ok(prepared.summary.includes('待确认任务'));
    assert.ok(prepared.summary.includes(prepared.reviewUrl));
    assert.ok(prepared.summary.includes('确认前不会发送'));
    assert.equal(prepared.simulated, true);
    assert.equal(llm.calls.length, 2);
    assert.equal(llm.calls[0].provider, 'deepseek-account');
    assert.equal(llm.calls[0].model, 'deepseek-flash');

    let status = await byName.notify_status.execute({ task_id: prepared.taskId });
    assert.equal(status.task.status, 'pending_confirmation');
    assert.equal(status.task.extraction.deadlineAt, '2026-12-28T17:00:00+08:00');
    assert.ok(status.task.deliveries[0].basis.some((b) => b.ruleId === 'r-2025-undergrad'));
    assert.ok(status.summary.includes('确认前') || status.summary.includes('尚未发送'));
    assert.equal(status.task.deliveries.every((d) => d.latest === null), true);

    status = await byName.notify_status.execute({});
    assert.equal(status.tasks.length, 1);
    assert.equal(status.tasks[0].taskId, prepared.taskId);

    const revised = await byName.notify_revise.execute({ task_id: prepared.taskId, target_group_ids: ['g-2025-grad'] });
    assert.equal(revised.changed, true);
    assert.equal(revised.revision, 2);
    assert.ok(revised.summary.includes(revised.reviewUrl));
    assert.deepEqual(revised.deliveries.map((d) => d.groupId), ['g-2025-grad']);
    status = await byName.notify_status.execute({ task_id: prepared.taskId });
    assert.equal(status.task.status, 'pending_confirmation');
    assert.equal(status.task.revision, 2);
    assert.equal(status.task.approvedAt, null);
    assert.equal(status.task.deliveries.length, 1);
    assert.equal(JSON.stringify(status).includes('msg_id='), false);

    const newLink = await byName.notify_review_link.execute({ task_id: prepared.taskId });
    assert.match(newLink.reviewUrl, /^http:\/\/127\.0\.0\.1:43110\/r\//);
    assert.notEqual(newLink.reviewUrl, revised.reviewUrl);
    const cancelled = await byName.notify_cancel.execute({ task_id: prepared.taskId });
    assert.equal(cancelled.status, 'cancelled');
    status = await byName.notify_status.execute({ task_id: prepared.taskId });
    assert.equal(status.task.status, 'cancelled');
    assert.ok(status.task.deliveries[0].latest === null);
    await assert.rejects(() => byName.notify_revise.execute({ task_id: prepared.taskId, target_group_ids: ['g-2025-grad'] }), /只有待确认任务可以修改/);

    const routes = await byName.notify_routes.execute({});
    assert.equal(routes.editable, true);
    assert.ok(routes.rules.some((r) => r.id === 'r-2025-grad'));
    assert.ok(routes.summary.includes('本地路由配置'));
  } finally {
    for (const dispose of disposers.reverse()) await dispose();
  }
});

test('DSH 插件拒绝不支持的第三方适配器模式，只允许官方 QQ/模拟组合', async () => {
  const ctx = {
    get(key) { return key === 'llm' ? fakeLlm() : key === 'tools' ? { register: () => () => {} } : undefined; },
    effect() {},
  };
  await assert.rejects(() => apply(ctx, { adapter: 'onebot', startReviewServer: false }), /adapter 只能是 auto\/mock\/qq\/both/);
});
