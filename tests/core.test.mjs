import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { MockAdapter } from '../src/adapter-mock.mjs';
import { ReplayModel } from '../src/model-replay.mjs';
import { countChars, sourceFooter } from '../src/copy.mjs';
import { ROOT as ROOT_FOR_EVAL, readText, makeTempDir, removeTempDir, makeService, FIXTURE_FILE, NOTICE_FILE, AMBIGUOUS_FILE, CHATTER_FILE, prepareDemo, rawRoutes } from './helpers.mjs';
import { loadRoutes } from '../src/routes.mjs';
import { evaluateRouting } from '../src/routing-eval.mjs';

const tempDirs = [];
function fresh(options = {}) {
  const dir = makeTempDir('core-');
  tempDirs.push(dir);
  return makeService({ dir, ...options });
}
test.after(() => { for (const dir of tempDirs) removeTempDir(dir); });

test('模拟通知完整准备：模型回放抽取、规则路由、分群文案，确认前零发送', async () => {
  const { workflow, adapter, model } = fresh();
  try {
    const result = await prepareDemo(workflow);
    assert.equal(result.ignored, false);
    assert.equal(result.duplicate, false);
    assert.equal(result.status, 'pending_confirmation');
    assert.equal(result.revision, 1);
    assert.equal(result.simulated, true);
    assert.equal(result.model.kind, 'replay');
    assert.deepEqual(result.deliveries.map((d) => d.groupId), ['g-2025-undergrad', 'g-2025-grad', 'g-cadres']);
    assert.match(result.reviewUrl, /^http:\/\/127\.0\.0\.1:43110\/r\/[A-Za-z0-9_-]{40,}$/);
    assert.equal(adapter.sent.length, 0);
    assert.equal(adapter.attempts.length, 0);
    const task = workflow.getTask(result.taskId);
    assert.equal(task.status, 'pending_confirmation');
    assert.equal(task.extraction.deadline_at, '2026-12-28T17:00:00+08:00');
    assert.ok(task.extraction.uncertainties.some((u) => u.includes('两个时间节点')));
    assert.equal(task.deliveries.length, 3);
    const texts = task.deliveries.map((d) => d.text);
    assert.equal(new Set(texts).size, 3, '每个群文案必须不同');
    for (const d of task.deliveries) {
      assert.ok(d.text.endsWith(sourceFooter(task.extraction)));
      assert.ok(countChars(d.text) <= d.maxChars);
      assert.ok(d.basis.some((b) => b.type === 'rule'));
      assert.equal(d.copyOrigin, 'model');
    }
    assert.notEqual(texts[0], texts[1]);
    assert.ok(countChars(texts[1]) < countChars(texts[0]));
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1);
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM send_log').get().n, 0);
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM revisions').get().n, 1);
    assert.equal(model.calls.filter((c) => c === 'draft').length, 1);
  } finally { workflow.close(); }
});

test('非通知安静忽略：不落库、不调用文案生成、不创建发送记录', async () => {
  const { workflow, adapter, model } = fresh();
  try {
    const result = await workflow.prepare({ rawText: readText(CHATTER_FILE), sourceGroupId: 'mock:src', sourceMsgId: 'msg-chatter' });
    assert.equal(result.ignored, true);
    assert.equal(result.taskId, null);
    assert.equal(workflow.listTasks().length, 0);
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 0);
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM send_log').get().n, 0);
    assert.equal(model.calls.includes('draft'), false);
    assert.equal(adapter.attempts.length, 0);
    const events = workflow.db.prepare('SELECT event, detail_json FROM events').all();
    assert.equal(events.some((e) => e.event === 'not_notice_ignored'), true);
    assert.equal(JSON.stringify(events).includes('收到，谢谢老师'), false, '非通知正文不应被记入日志表');
  } finally { workflow.close(); }
});

test('相同来源消息幂等：重复触发返回原任务，不重复抽取/创建', async () => {
  const { workflow, model } = fresh();
  try {
    const first = await prepareDemo(workflow);
    const calls = model.calls.length;
    const second = await prepareDemo(workflow);
    assert.equal(second.duplicate, true);
    assert.equal(second.taskId, first.taskId);
    assert.equal(second.reviewUrl, null);
    assert.equal(model.calls.length, calls);
    assert.equal(workflow.listTasks().length, 1);
  } finally { workflow.close(); }
});

test('只有确认后模拟发送：记录 msg_id/时间/操作人/目标群；重复确认不再发送', async () => {
  const { workflow, adapter } = fresh();
  try {
    const prepared = await prepareDemo(workflow);
    const token = prepared.reviewUrl.split('/r/')[1];
    await assert.rejects(() => workflow.confirmFromReview('bad-token-xxxxxxxxxxxxxxxxxxxxxxxxxxxx', 1), /确认链接无效/);
    assert.equal(adapter.sent.length, 0);
    const confirmed = await workflow.confirmFromReview(token, 1);
    assert.equal(confirmed.dispatched, true);
    assert.equal(confirmed.alreadyHandled, false);
    assert.equal(confirmed.task.status, 'sent');
    assert.equal(adapter.sent.length, 3);
    assert.deepEqual(adapter.sent.map((s) => s.groupId), ['g-2025-undergrad', 'g-2025-grad', 'g-cadres']);
    const task = workflow.getTask(prepared.taskId);
    for (const d of task.deliveries) {
      assert.equal(d.latest.status, 'sent');
      assert.match(d.latest.msgId, /^mock-msg-/);
      assert.ok(d.latest.sentAt);
      assert.equal(d.latest.operator, '测试导员');
      assert.equal(d.latest.approvedBy, '测试导员');
      assert.equal(d.latest.groupId, d.groupId);
    }
    assert.equal(task.approvedRevision, 1);
    const again = await workflow.confirmFromReview(token, 1);
    assert.equal(again.dispatched, false);
    assert.equal(again.alreadyHandled, true);
    assert.equal(adapter.sent.length, 3);
    assert.equal(adapter.attempts.length, 3);
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM send_log').get().n, 3);
    const outbox = readFileSync(join(workflow.dbPath, '..', 'mock-outbox.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(outbox.length, 3);
    assert.ok(outbox.every((m) => m.simulated === true));
  } finally { workflow.close(); }
});

test('并发双击确认：只有一个请求取得发送权，每个目标只发一次', async () => {
  const dir = makeTempDir('concurrent-');
  tempDirs.push(dir);
  const adapter = new MockAdapter({ delayMs: 25, outboxFile: join(dir, 'mock-outbox.jsonl') });
  const { workflow } = makeService({ dir, adapter });
  try {
    const prepared = await prepareDemo(workflow);
    const token = prepared.reviewUrl.split('/r/')[1];
    const [a, b] = await Promise.all([workflow.confirmFromReview(token, 1), workflow.confirmFromReview(token, 1)]);
    assert.equal([a.dispatched, b.dispatched].filter(Boolean).length, 1);
    assert.equal([a.alreadyHandled, b.alreadyHandled].filter(Boolean).length, 1);
    assert.equal(adapter.sent.length, 3);
    assert.equal(adapter.attempts.length, 3);
    assert.equal(workflow.getTask(prepared.taskId).status, 'sent');
  } finally { workflow.close(); }
});

test('取消后不发送，且不能修订/确认', async () => {
  const { workflow, adapter } = fresh();
  try {
    const prepared = await prepareDemo(workflow);
    const token = prepared.reviewUrl.split('/r/')[1];
    const cancelled = workflow.cancel(prepared.taskId, { actor: '测试导员', source: 'review-ui' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(workflow.getTask(prepared.taskId).status, 'cancelled');
    await assert.rejects(() => workflow.confirmFromReview(token, 1), /已取消/);
    const cancelAgain = workflow.cancel(prepared.taskId);
    assert.equal(cancelAgain.changed, false);
    assert.equal(cancelAgain.status, 'cancelled');
    await assert.rejects(() => workflow.revise(prepared.taskId, { targetGroupIds: ['g-2025-grad'] }), /只有待确认任务可以修改/);
    assert.equal(adapter.sent.length, 0);
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM send_log').get().n, 0);
  } finally { workflow.close(); }
});

test('多轮修订目标群/文案：旧链接失效、旧版本确认被拒绝、只发送修订后的内容', async () => {
  const { workflow, adapter } = fresh();
  try {
    const prepared = await prepareDemo(workflow);
    const oldToken = prepared.reviewUrl.split('/r/')[1];
    const editedText = '各位研究生同学：\n\n请于12月28日17:00前组队申报寒假“返家乡”社会实践，每队不超过6人，申报书发本学院团委邮箱。\n\n请抓紧时间，以原通知为准。';
    const edited = await workflow.revise(prepared.taskId, {
      targetGroupIds: ['g-2025-grad'],
      copies: { 'g-2025-grad': editedText },
      actor: '测试导员', source: 'agent-tool',
    });
    assert.equal(edited.changed, true);
    assert.equal(edited.revision, 2);
    assert.equal(edited.status, 'pending_confirmation');
    assert.ok(edited.reviewUrl);
    assert.equal(adapter.attempts.length, 0);
    const task = workflow.getTask(prepared.taskId);
    assert.equal(task.deliveries.length, 1);
    assert.equal(task.deliveries[0].groupId, 'g-2025-grad');
    assert.ok(task.deliveries[0].text.startsWith(editedText));
    assert.ok(task.deliveries[0].text.endsWith(sourceFooter(task.extraction)));
    assert.equal(task.deliveries[0].copyOrigin, 'manual');
    const newToken = edited.reviewUrl.split('/r/')[1];
    assert.notEqual(newToken, oldToken);
    await assert.rejects(() => workflow.confirmFromReview(oldToken, 2), /确认链接无效/);
    await assert.rejects(() => workflow.confirmFromReview(newToken, 1), /已过期/);
    assert.equal(adapter.attempts.length, 0, '过期/旧版本确认不能发送');
    const confirmed = await workflow.confirmFromReview(newToken, 2);
    assert.equal(confirmed.task.status, 'sent');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.sent[0].groupId, 'g-2025-grad');
    assert.equal(adapter.sent[0].text, task.deliveries[0].text);
    const approvals = workflow.getTask(prepared.taskId).approvals.map((a) => a.action);
    assert.deepEqual(approvals, ['edited', 'approved']);
  } finally { workflow.close(); }
});

test('通过工具式修订新增目标群时用模型为新增群补文案，原已选文案保留', async () => {
  const { workflow, model, adapter } = fresh();
  try {
    const prepared = await prepareDemo(workflow, { targetGroupIds: ['g-2025-undergrad'] });
    assert.deepEqual(workflow.getTask(prepared.taskId).deliveries.map((d) => d.groupId), ['g-2025-undergrad']);
    const before = workflow.getTask(prepared.taskId).deliveries[0].text;
    const edited = await workflow.revise(prepared.taskId, { targetGroupIds: ['g-2025-undergrad', 'g-2025-grad'] });
    assert.equal(edited.revision, 2);
    assert.equal(model.calls.filter((c) => c === 'draft').length, 2);
    const after = workflow.getTask(prepared.taskId).deliveries;
    assert.deepEqual(after.map((d) => d.groupId), ['g-2025-undergrad', 'g-2025-grad']);
    assert.equal(after[0].text, before);
    assert.equal(after[0].copyOrigin, 'model');
    assert.match(after[1].text, /各位研究生同学/);
    assert.equal(adapter.attempts.length, 0);
    const unchanged = await workflow.revise(prepared.taskId, { targetGroupIds: ['g-2025-undergrad', 'g-2025-grad'] });
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.revision, 2);
  } finally { workflow.close(); }
});

test('文案超长在校验阶段拒绝：保留原修订，不创建发送记录', async () => {
  const { workflow, adapter } = fresh();
  try {
    const prepared = await prepareDemo(workflow);
    const tooLong = '超'.repeat(800);
    await assert.rejects(() => workflow.revise(prepared.taskId, { copies: { 'g-2025-grad': tooLong } }), (e) => e.code === 'COPY_TOO_LONG');
    assert.equal(workflow.getTask(prepared.taskId).revision, 1);
    assert.equal(workflow.getTask(prepared.taskId).status, 'pending_confirmation');
    assert.equal(adapter.attempts.length, 0);
  } finally { workflow.close(); }
});

test('部分失败：成功群不重发、仅重试明确失败项、结果未知群绝不自动重发', async () => {
  const dir = makeTempDir('partial-');
  tempDirs.push(dir);
  const behaviors = { 'g-2025-grad': 'rate_limited', 'g-cadres': 'network_error' };
  const adapter = new MockAdapter({ behaviors, outboxFile: join(dir, 'mock-outbox.jsonl') });
  const { workflow } = makeService({ dir, adapter });
  try {
    let prepared = await prepareDemo(workflow);
    let token = prepared.reviewUrl.split('/r/')[1];
    let result = await workflow.confirmFromReview(token, 1);
    assert.equal(result.task.status, 'partially_sent');
    assert.equal(adapter.sent.length, 1);
    assert.equal(adapter.attempts.length, 3);
    let deliveries = Object.fromEntries(result.task.deliveries.map((d) => [d.groupId, d]));
    assert.equal(deliveries['g-2025-undergrad'].latest.status, 'sent');
    assert.equal(deliveries['g-2025-grad'].latest.status, 'failed');
    assert.equal(deliveries['g-2025-grad'].latest.errorCode, 'RATE_LIMITED');
    assert.equal(deliveries['g-2025-grad'].latest.retryable, true);
    assert.equal(deliveries['g-cadres'].latest.status, 'unknown');
    assert.equal(deliveries['g-cadres'].latest.errorCode, 'NETWORK_UNCERTAIN');
    assert.equal(deliveries['g-cadres'].latest.retryable, false);
    assert.equal(result.task.retryAvailable, true);
    // 再次确认不会重启发送。
    const again = await workflow.confirmFromReview(token, 1);
    assert.equal(again.alreadyHandled, true);
    assert.equal(adapter.attempts.length, 3);
    behaviors['g-2025-grad'] = 'ok';
    const retried = await workflow.retryFromReview(token, '测试导员');
    assert.equal(retried.task.status, 'partially_sent');
    deliveries = Object.fromEntries(retried.task.deliveries.map((d) => [d.groupId, d]));
    assert.equal(deliveries['g-2025-undergrad'].attempts.length, 1);
    assert.equal(deliveries['g-2025-grad'].attempts.length, 2);
    assert.equal(deliveries['g-2025-grad'].latest.status, 'sent');
    assert.equal(deliveries['g-2025-grad'].latest.attempt, 2);
    assert.equal(deliveries['g-cadres'].attempts.length, 1);
    assert.equal(deliveries['g-cadres'].latest.status, 'unknown');
    assert.equal(adapter.sent.length, 2);
    assert.deepEqual(adapter.sent.map((s) => s.groupId).sort(), ['g-2025-grad', 'g-2025-undergrad']);
    assert.equal(workflow.db.prepare('SELECT COUNT(*) AS n FROM send_log').get().n, 4);
    assert.equal(workflow.db.prepare("SELECT COUNT(*) AS n FROM send_log WHERE status='sent'").get().n, 2);
    await assert.rejects(() => workflow.retryFromReview(token, '测试导员'), /没有可安全重试/);
    assert.equal(adapter.sent.length, 2);
    assert.equal(retried.task.retryAvailable, false);
  } finally { workflow.close(); }
});

test('全部结果未知时状态为 delivery_unknown，不提供自动重试', async () => {
  const dir = makeTempDir('unknown-');
  tempDirs.push(dir);
  const adapter = new MockAdapter({ behaviors: { 'g-2025-undergrad': 'timeout', 'g-2025-grad': 'network_error', 'g-cadres': 'timeout' } });
  const { workflow } = makeService({ dir, adapter });
  try {
    const prepared = await prepareDemo(workflow);
    const token = prepared.reviewUrl.split('/r/')[1];
    const result = await workflow.confirmFromReview(token, 1);
    assert.equal(result.task.status, 'delivery_unknown');
    assert.equal(result.task.retryAvailable, false);
    assert.equal(adapter.sent.length, 0);
    assert.equal(adapter.attempts.length, 3);
    assert.ok(result.task.deliveries.every((d) => d.latest.status === 'unknown'));
    await assert.rejects(() => workflow.retryFromReview(token), /没有可安全重试/);
    assert.equal(adapter.attempts.length, 3);
  } finally { workflow.close(); }
});

test('未授权主动发言在调用适配器前被拦截并明确记录', async () => {
  const dir = makeTempDir('permission-');
  tempDirs.push(dir);
  const routes = rawRoutes();
  routes.groups.find((g) => g.id === 'g-2025-undergrad').proactiveAllowed = false;
  const adapter = new MockAdapter();
  const { workflow } = makeService({ dir, routes, adapter });
  try {
    const prepared = await prepareDemo(workflow);
    assert.equal(prepared.ignored, false);
    const token = prepared.reviewUrl.split('/r/')[1];
    const result = await workflow.confirmFromReview(token, 1);
    assert.equal(result.task.status, 'partially_sent');
    const undergrad = result.task.deliveries.find((d) => d.groupId === 'g-2025-undergrad');
    assert.equal(undergrad.latest.status, 'failed');
    assert.equal(undergrad.latest.errorCode, 'PROACTIVE_NOT_ALLOWED');
    assert.match(undergrad.latest.errorHint, /未授权主动发言/);
    assert.equal(adapter.attempts.some((a) => a.groupId === 'g-2025-undergrad'), false);
    assert.equal(adapter.attempts.length, 2);
    assert.equal(adapter.sent.length, 2);
    assert.equal(result.task.retryAvailable, false);
  } finally { workflow.close(); }
});

test('进程中断恢复：发送中记录转为 unknown；未尝试群可显式重试且不会重发 unknown 群', async () => {
  const dir = makeTempDir('recover-');
  tempDirs.push(dir);
  const adapter = new MockAdapter();
  const { workflow } = makeService({ dir, adapter });
  try {
    const prepared = await prepareDemo(workflow);
    const token = prepared.reviewUrl.split('/r/')[1];
    const task = workflow.getTask(prepared.taskId);
    const now = new Date().toISOString();
    // 模拟：已确认并领取了第一个群的发送尝试，进程在适配器返回前退出。
    workflow.db.prepare("UPDATE tasks SET status='sending', approved_revision=1, approved_by='测试导员', approved_at=? WHERE id=?").run(now, prepared.taskId);
    workflow.db.prepare("INSERT INTO approvals (task_id, revision, action, actor, source, created_at, detail_json) VALUES (?,1,'approved','测试导员','review-ui',?,?)").run(prepared.taskId, now, '{}');
    workflow.db.prepare(`INSERT INTO send_log (task_id, revision, target_group_id, target_group_name, channel_id, adapter, attempt, status, body, body_hash, approved_by, operator, idempotency_key, started_at)
      VALUES (?,1,?,?,?,'mock',1,'sending',?,?,'测试导员','测试导员',?,?)`).run(
      prepared.taskId, 'g-2025-undergrad', task.deliveries[0].name, task.deliveries[0].channelId, task.deliveries[0].text, 'hash', `${prepared.taskId}:g-2025-undergrad:1`, now,
    );
    const recovered = workflow.reconcileInterrupted();
    assert.deepEqual(recovered, { affectedTasks: 1, unknownAttempts: 1 });
    let after = workflow.getTask(prepared.taskId);
    assert.equal(after.status, 'delivery_unknown');
    let byId = Object.fromEntries(after.deliveries.map((d) => [d.groupId, d]));
    assert.equal(byId['g-2025-undergrad'].latest.status, 'unknown');
    assert.equal(byId['g-2025-undergrad'].latest.errorCode, 'PROCESS_INTERRUPTED');
    assert.equal(byId['g-2025-grad'].latest, null);
    assert.equal(byId['g-cadres'].latest, null);
    assert.equal(after.retryAvailable, true);
    const retried = await workflow.retryFromReview(token, '测试导员');
    assert.equal(retried.task.status, 'partially_sent');
    assert.equal(adapter.attempts.length, 2);
    assert.deepEqual(adapter.attempts.map((a) => a.groupId).sort(), ['g-2025-grad', 'g-cadres'].sort());
    assert.equal(adapter.sent.some((s) => s.groupId === 'g-2025-undergrad'), false);
    assert.equal(adapter.sent.length, 2);
    after = workflow.getTask(prepared.taskId);
    byId = Object.fromEntries(after.deliveries.map((d) => [d.groupId, d]));
    assert.equal(byId['g-2025-undergrad'].latest.status, 'unknown');
    assert.equal(byId['g-2025-undergrad'].attempts.length, 1);
    assert.equal(byId['g-2025-grad'].latest.status, 'sent');
    assert.equal(byId['g-cadres'].latest.status, 'sent');
    assert.equal(after.retryAvailable, false);
  } finally { workflow.close(); }
});

test('模糊截止时间如实标记不确定，路由只命中班长群', async () => {
  const { workflow } = fresh();
  try {
    const result = await workflow.prepare({
      rawText: readText(AMBIGUOUS_FILE), sourceGroupId: 'mock:source-upper-office', sourceMsgId: 'mock-ambiguous-1',
    });
    assert.equal(result.ignored, false);
    assert.deepEqual(result.deliveries.map((d) => d.groupId), ['g-cadres']);
    const task = workflow.getTask(result.taskId);
    assert.equal(task.extraction.deadline_at, null);
    assert.equal(task.extraction.deadline_text, '本周五前');
    assert.ok(task.extraction.uncertainties.some((u) => u.includes('本周五')));
    assert.ok(task.extraction.uncertainties.some((u) => u.includes('未解析出确定的截止时间')));
  } finally { workflow.close(); }
});

test('台账只读视图：仅包含已确认任务，按截止时间排序并携带后续周报需要的字段', async () => {
  const { workflow } = fresh();
  try {
    const pending = await prepareDemo(workflow, { sourceMsgId: 'ledger-pending' });
    assert.equal(workflow.listLedger().length, 0);
    await workflow.confirmFromReview(pending.reviewUrl.split('/r/')[1], 1);
    const ledger = workflow.listLedger();
    assert.equal(ledger.length, 1);
    assert.equal(ledger[0].taskId, pending.taskId);
    assert.equal(ledger[0].title, '关于开展2027年寒假“返家乡”社会实践项目申报的通知');
    assert.equal(ledger[0].deadlineAt, '2026-12-28T17:00:00+08:00');
    assert.ok(Array.isArray(ledger[0].actions) && ledger[0].actions.length >= 3);
    assert.equal(ledger[0].status, 'sent');
    assert.equal(ledger[0].approvedBy, '测试导员');
  } finally { workflow.close(); }
});

test('路由配置可编辑后立即生效，未知目标群被拒绝', async () => {
  const dir = makeTempDir('editable-');
  tempDirs.push(dir);
  const routes = rawRoutes();
  routes.rules.find((r) => r.id === 'r-class-monitors').enabled = false;
  const { workflow } = makeService({ dir, routes });
  try {
    const r = await prepareDemo(workflow);
    assert.deepEqual(r.suggestedGroupIds, ['g-2025-undergrad', 'g-2025-grad']);
    await assert.rejects(() => prepareDemo(workflow, { sourceMsgId: 'new-id', targetGroupIds: ['not-a-group'] }), /未知目标群/);
    assert.equal(workflow.listTasks().length, 1);
    const info = workflow.routesInfo();
    assert.equal(info.groups.length, 5);
    assert.equal(info.rules.find((x) => x.id === 'r-class-monitors').enabled, false);
  } finally { workflow.close(); }
});

test('20 条模拟路由评测样例：确定性路由精确集合准确率 ≥ 80%（当前为 100%）', () => {
  const data = JSON.parse(readFileSync(join(ROOT_FOR_EVAL, 'config', 'routing-cases.json'), 'utf8'));
  const result = evaluateRouting(data.cases, loadRoutes(join(ROOT_FOR_EVAL, 'config', 'routes.mock.json')));
  assert.equal(result.total, 20);
  assert.ok(result.accuracy >= 0.8, `路由准确率 ${result.accuracy} 低于 80%`);
  assert.equal(result.correct, 20);
  const imperfect = result.rows.filter((r) => !r.exactMatch);
  assert.deepEqual(imperfect, []);
  assert.ok(data.cases.some((c) => c.expected.length === 0), '包含不应自动路由的负例');
});
