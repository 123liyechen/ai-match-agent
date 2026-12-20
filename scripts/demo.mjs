import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MockAdapter } from '../src/adapter-mock.mjs';
import { countChars, sourceFooter } from '../src/copy.mjs';
import { createLogger } from '../src/logger.mjs';
import { ReplayModel } from '../src/model-replay.mjs';
import { startReviewServer } from '../src/review-server.mjs';
import { loadRoutes } from '../src/routes.mjs';
import { WorkflowService } from '../src/workflow.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const portArg = args.indexOf('--port');
const requestedPort = portArg >= 0 ? Number(args[portArg + 1]) : 0;
if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
  console.error('--port 无效'); process.exit(2);
}
const dataDir = resolve(join(ROOT, 'data', 'demo'));
assert.ok(dataDir.startsWith(resolve(ROOT, 'data')), 'demo 输出目录必须在项目 data 下');
rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
mkdirSync(dataDir, { recursive: true });

const routesFile = join(ROOT, 'config', 'routes.mock.json');
const logger = createLogger(join(dataDir, 'logs', 'workflow.jsonl'), { mirrorConsole: false });
const adapter = new MockAdapter({ outboxFile: join(dataDir, 'mock-outbox.jsonl') });
const model = ReplayModel.fromFile(join(ROOT, 'config', 'demo.fixture.json'));
const workflow = new WorkflowService({
  dbPath: join(dataDir, 'workflow.sqlite'), routesFile, model, adapter,
  operator: '演示导员', logger, reviewBaseUrl: 'http://127.0.0.1:43110',
});
const running = await startReviewServer({ workflow, port: requestedPort, logger, quiet: true });
const base = running.url;
const sample = (name) => readFileSync(join(ROOT, 'samples', name), 'utf8').replace(/\r\n/g, '\n').trim();
const line = (text = '') => console.log(text);
const step = (n, title) => line(`\n[${n}] ${title}`);
const postForm = (path, form) => fetch(`${base}${path}`, {
  method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(),
});
const formFor = (task, action) => {
  const form = new URLSearchParams({ action, revision: String(task.revision) });
  for (const d of task.deliveries) { form.append('target', d.groupId); form.set(`copy_${d.groupId}`, d.text); }
  return form;
};

try {
  line('辅导员工作流 · QQ 通知分发｜模拟端到端演示');
  line(`适配器：${adapter.kind}（不连接真实 QQ）  模型：${model.info().kind}（离线回放，不是实时大模型输出）`);
  line(`本地确认台：${base}`);

  step(1, '接收上级群消息并识别：先喂一条闲聊，应安静忽略');
  const chatter = await workflow.prepare({ rawText: sample('chatter.txt'), sourceGroupId: 'mock:source-upper-office', sourceMsgId: 'demo-chatter-001' });
  assert.equal(chatter.ignored, true);
  line(`   → ${chatter.message}`);
  line(`   → tasks=${workflow.db.prepare('SELECT COUNT(*) n FROM tasks').get().n}，send_log=${workflow.db.prepare('SELECT COUNT(*) n FROM send_log').get().n}`);

  step(2, '接收模拟上级群的非 @ 通知：模型回放抽取 → 本地规则路由 → 分群文案');
  const prepared = await workflow.prepare({
    rawText: sample('notice-refresh.txt'),
    sourceGroupId: 'mock:source-upper-office', sourceGroupName: '上级学工通知群（模拟源群）', sourceMsgId: 'demo-notice-0001',
  });
  assert.equal(prepared.status, 'pending_confirmation');
  assert.equal(adapter.attempts.length, 0);
  let task = workflow.getTask(prepared.taskId);
  line(`   → 任务 ${task.id}，状态 ${task.status}，修订 v${task.revision}`);
  line(`   → 标题：${task.extraction.title}`);
  line(`   → 主要截止：${task.extraction.deadline_text} (${task.extraction.deadline_at})`);
  line(`   → 涉及对象：${task.extraction.audiences.join('、')}`);
  line('   → 不确定信息：');
  for (const u of task.extraction.uncertainties) line(`      · ${u}`);
  line('   → 本地规则候选目标群与依据：');
  for (const c of task.candidates.filter((x) => x.suggested)) {
    line(`      · ${c.name} [${c.reasons.map((r) => r.ruleId + ':' + r.matchedTerms.join('/')).join('；')}]`);
  }
  line(`   → 未选中的干扰群：${task.candidates.filter((x) => !x.suggested).map((x) => x.name).join('、') || '无'}`);
  line('   → 三个分群版本（均为模拟假群、假文案）：');
  for (const d of task.deliveries) line(`      · ${d.name}：${d.chars}/${d.maxChars} 字｜${d.focus}\n        ${d.text.split('\n')[0]}`);
  assert.deepEqual(task.deliveries.map((d) => d.groupId), ['g-2025-undergrad', 'g-2025-grad', 'g-cadres']);
  assert.equal(new Set(task.deliveries.map((d) => d.text)).size, 3);
  line(`   → 已生成导员确认卡片：${prepared.reviewUrl}`);
  line('   → 确认前：发送尝试 0 次，send_log 0 行');

  step(3, '导员打开本地卡片，只修改研究生群文案并保存：版本递增，旧链接失效，仍未发送');
  const firstPage = await fetch(prepared.reviewUrl);
  assert.equal(firstPage.status, 200);
  const card = await firstPage.text();
  for (const expected of ['待导员确认', '模拟发送', '原通知片段', 'r-2025-undergrad', '通知有两个时间节点']) {
    assert.ok(card.includes(expected), `确认卡片缺少：${expected}`);
  }
  line('   → GET 确认卡片 200；页面含原文、抽取结果、路由依据、各群文案和不确定信息。');
  const token1 = prepared.reviewUrl.split('/r/')[1];
  const shorterGraduate = '各位研究生同学：\n\n寒假“返家乡”社会实践开始申报。请于2026年12月28日（星期一）17:00前组队申报，每队不超过6人（含负责人），将《项目申报书》电子版发至本学院团委邮箱，主题为“返家乡+团队名称”。\n\n请抓紧时间，具体邮箱及安排以原通知为准。';
  const save = formFor(task, 'save');
  save.set('copy_g-2025-grad', shorterGraduate);
  let res = await postForm(`/r/${token1}/action`, save);
  assert.equal(res.status, 303);
  const location = res.headers.get('location');
  assert.match(location, /\?notice=saved$/);
  const token2 = location.split('/r/')[1].split('?')[0];
  assert.notEqual(token2, token1);
  assert.equal((await fetch(`${base}/r/${token1}`)).status, 404);
  task = workflow.getTask(prepared.taskId);
  assert.equal(task.revision, 2);
  assert.equal(task.status, 'pending_confirmation');
  assert.equal(adapter.attempts.length, 0);
  const grad = task.deliveries.find((d) => d.groupId === 'g-2025-grad');
  assert.equal(grad.copyOrigin, 'manual');
  assert.ok(grad.text.startsWith(shorterGraduate) && grad.text.endsWith(sourceFooter(task.extraction)));
  line(`   → 保存成功：修订 v1 → v2；研究生群文案 ${grad.chars}/${grad.maxChars} 字，标记为人工改写。`);
  line(`   → 新确认链接：${base}/r/${token2}`);
  line(`   → 旧链接 GET ${404}；确认前发送尝试仍为 ${adapter.attempts.length} 次。`);

  step(4, '导员确认：只有此动作触发模拟发送；逐群持久化结果');
  const confirm = formFor(task, 'confirm');
  res = await postForm(`/r/${token2}/action`, confirm);
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /notice=confirmed/);
  task = workflow.getTask(prepared.taskId);
  assert.equal(task.status, 'sent');
  assert.equal(adapter.sent.length, 3);
  for (const d of task.deliveries) {
    assert.equal(d.latest.status, 'sent');
    line(`   → ${d.name}：${d.latest.status}，msg_id=${d.latest.msgId}，${d.latest.sentAt}，操作人=${d.latest.operator}${task.simulated ? '【模拟】' : ''}`);
  }
  assert.equal(adapter.sent.some((s) => s.groupId === 'g-2024-undergrad'), false);
  line(`   → 干扰群「2024级本科生群」收到 0 条；实际仅模拟发件箱记录 ${adapter.sent.length} 条。`);
  const sentPage = await (await fetch(`${base}/r/${token2}?notice=confirmed`)).text();
  assert.ok(sentPage.includes('全部发送成功') && sentPage.includes(task.deliveries[0].latest.msgId));
  line('   → 结果页显示“全部发送成功”，并列出每个群的模拟 msg_id、时间、操作人和锁定文案。');

  step(5, '幂等与台账：重复确认不再发送；SQLite 可查询审计与后续周报字段');
  const before = adapter.attempts.length;
  res = await postForm(`/r/${token2}/action`, confirm);
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /notice=already/);
  assert.equal(adapter.attempts.length, before);
  line(`   → 再次提交确认：返回“已处理”，适配器尝试次数仍为 ${before}。`);
  const duplicate = await workflow.prepare({
    rawText: sample('notice-refresh.txt'), sourceGroupId: 'mock:source-upper-office', sourceMsgId: 'demo-notice-0001',
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.taskId, prepared.taskId);
  line('   → 相同源群 + 源消息 id 再触发：返回原任务，不重复抽取/创建。');
  const ledger = workflow.listLedger();
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].deadlineAt, '2026-12-28T17:00:00+08:00');
  assert.equal(ledger[0].status, 'sent');
  const counts = {
    tasks: workflow.db.prepare('SELECT COUNT(*) n FROM tasks').get().n,
    revisions: workflow.db.prepare('SELECT COUNT(*) n FROM revisions').get().n,
    approvals: workflow.db.prepare('SELECT COUNT(*) n FROM approvals').get().n,
    sendLog: workflow.db.prepare('SELECT COUNT(*) n FROM send_log').get().n,
    sent: workflow.db.prepare("SELECT COUNT(*) n FROM send_log WHERE status='sent'").get().n,
  };
  assert.deepEqual(counts, { tasks: 1, revisions: 2, approvals: 2, sendLog: 3, sent: 3 });
  line(`   → SQLite 记录：tasks=${counts.tasks}，revisions=${counts.revisions}，approvals=${counts.approvals}，send_log=${counts.sendLog}（sent=${counts.sent}）。`);
  line(`   → 台账（后续周报可读）：标题《${ledger[0].title}》｜截止 ${ledger[0].deadlineAt}｜状态 ${ledger[0].status}｜操作人 ${ledger[0].approvedBy}。`);
  const outboxLines = readFileSync(join(dataDir, 'mock-outbox.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(outboxLines.length, 3);
  assert.ok(outboxLines.every((m) => m.simulated === true && m.msgId.startsWith('mock-msg-')));
  line(`   → 模拟发件箱 ${join(dataDir, 'mock-outbox.jsonl')} 共 ${outboxLines.length} 条，全部标记 simulated=true。`);
  line('\n演示完成：识别 → 抽取 → 路由 → 分群文案 → 导员修订并确认 → 模拟发送 → SQLite 留痕。');
  line('声明：以上模型输出来自离线 fixture 回放，发送来自 mock 适配器；没有真实 QQ 收发、没有真实学生信息。');
  writeFileSync(join(dataDir, 'demo-summary.json'), JSON.stringify({
    simulated: true, model: model.info(), taskId: task.id, token: token2, status: task.status, revision: task.revision,
    reviewPath: `/r/${token2}`, counts, outboxFile: join(dataDir, 'mock-outbox.jsonl'),
  }, null, 2), 'utf8');
} finally {
  await running.close();
  workflow.close();
}
