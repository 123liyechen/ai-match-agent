import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { MockAdapter } from '../src/adapter-mock.mjs';
import { QqBotAdapter } from '../src/adapter-qq.mjs';
import { startReviewServer } from '../src/review-server.mjs';
import { makeTempDir, removeTempDir, makeService, prepareDemo, readText, NOTICE_FILE } from './helpers.mjs';

const cleanup = [];
test.after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

async function boot(options = {}) {
  const dir = makeTempDir('ui-');
  const { workflow, adapter } = makeService({ dir, ...options });
  const running = await startReviewServer({ workflow, port: 0, quiet: true });
  cleanup.push(async () => { await running.close(); workflow.close(); removeTempDir(dir); });
  return { dir, workflow, adapter, running, base: running.url };
}

function taskForm(task, action, { mutate } = {}) {
  const form = new URLSearchParams();
  form.set('action', action);
  form.set('revision', String(task.revision));
  for (const d of task.deliveries) {
    form.append('target', d.groupId);
    form.set(`copy_${d.groupId}`, d.text);
  }
  if (mutate) mutate(form);
  return form.toString();
}

async function post(base, urlPath, body) {
  return fetch(`${base}${urlPath}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
  });
}

test('本地确认台：无脚本卡片展示原文/抽取/路由/文案/不确定项，并带安全响应头', async () => {
  const { base, workflow, adapter } = await boot();
  const health = await fetch(`${base}/health`).then((r) => r.json());
  assert.equal(health.ok, true);
  assert.equal(health.simulated, true);
  const landing = await fetch(`${base}/`);
  assert.equal(landing.status, 200);
  const landingHtml = await landing.text();
  assert.match(landingHtml, /AI Match Agent/);
  assert.match(landingHtml, /辅导员工作流智能体/);
  assert.match(landingHtml, /演示模式/);
  assert.match(landingHtml, /进入 Agent 对话/);
  assert.doesNotMatch(landingHtml, /返家乡/);
  const missing = await fetch(`${base}/r/${'x'.repeat(43)}`);
  assert.equal(missing.status, 404);
  assert.match(await missing.text(), /无法打开这张确认卡片/);

  const prepared = await prepareDemo(workflow);
  const page = await fetch(prepared.reviewUrl);
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.match(page.headers.get('content-security-policy'), /script-src|default-src 'none'/);
  assert.equal((await fetch(`${base}/?token=leak`)).headers.get('referrer-policy'), 'no-referrer');
  const html = await page.text();
  for (const expected of [
    '待导员确认', '模拟发送 · 不连接真实 QQ', '原通知与模型抽取',
    '关于开展2027年寒假“返家乡”社会实践项目申报的通知', '学生工作部（处）、校团委',
    '2026年12月28日（星期一）17:00前', '2026-12-28T17:00:00+08:00', '2025级全日制本科生',
    '离线回放模型（非实时大模型输出）', '通知有两个时间节点', '本学院团委邮箱',
    '2025级本科生群（模拟）', '2025级研究生群（模拟）', '本科生班长群（模拟）', '2024级本科生群（模拟·干扰群）',
    'r-2025-undergrad', 'r-2025-grad', 'r-class-monitors', '命中：2025级全日制本科生',
    '各位同学：', '各位研究生同学：', '各位班长：', '来源：学生工作部（处）、校团委《关于开展2027年寒假“返家乡”社会实践项目申报的通知》',
    '确认无误，发送至所选群', '保存修改并重新确认', '取消分发', '上限 700 字', '上限 380 字',
  ]) {
    assert.ok(html.includes(expected), `卡片应包含：${expected}`);
  }
  assert.equal(html.includes('<script'), false, '确认卡片不包含脚本');
  assert.equal(html.includes('&lt;script'), false);
  assert.equal(html.includes('未选：不会发送'), true);
  assert.equal(adapter.attempts.length, 0);
  // 页面只带链接令牌，日志不记令牌及正文。
  const logText = readFileSync(workflow.logger.file, 'utf8');
  const token = prepared.reviewUrl.split('/r/')[1];
  assert.equal(logText.includes(token), false);
  assert.equal(logText.includes('各位同学：'), false);
  assert.equal((await fetch(`${base}/r/${token}?notice=%3Cscript%3Ealert(1)%3C/script%3E`)).status, 200);
});

test('品牌首页：模式标注真实、待确认/最近任务只读、空状态诚实、不泄露敏感标识', async () => {
  const { base, workflow, adapter } = await boot();
  // 空状态：无任务时不伪造数字，且无脚本。
  let html = await (await fetch(`${base}/`)).text();
  assert.match(html, /AI Match Agent/);
  assert.match(html, /辅导员工作流智能体/);
  assert.match(html, /演示模式/);
  assert.match(html, /进入 Agent 对话/);
  assert.match(html, /还没有任务/);
  assert.match(html, /待确认 <strong>0<\/strong>/);
  assert.equal(html.includes('<script'), false, '首页不含脚本');

  // 准备一个待确认任务后，首页显示待确认数量与脱敏标题，且不暴露群/消息/task 标识。
  const prepared = await prepareDemo(workflow);
  assert.equal(adapter.attempts.length, 0, '首页只读，不触发任何发送');
  html = await (await fetch(`${base}/`)).text();
  assert.match(html, /待确认 <strong>1<\/strong>/);
  assert.match(html, /待导员确认/);
  assert.ok(html.includes('关于开展2027年寒假“返家乡”社会实践项目申报的通知'));
  assert.equal(html.includes('mock:source-upper-office'), false, '首页不暴露源群 id');
  assert.equal(html.includes('mock-source-msg-0001'), false, '首页不暴露源消息 id');
  assert.equal(html.includes(prepared.taskId), false, '首页不暴露内部 task id');
});

test('品牌首页回归：已安装官方 SDK 但尚未绑定凭据时是演示模式；绑定后才可标为混合', async () => {
  const dir = makeTempDir('ui-qq-credential-');
  const { workflow } = makeService({ dir });
  let credentials = null;
  // 与真实插件一致：auto 模式先登记 qq 适配器；凭据稍后才能由扫码写入。
  workflow.adapters.set('qq', new QqBotAdapter({
    sdk: { QQBot: class FakeSdkOnly { constructor() { throw new Error('仅检查可用性时不应实例化 SDK 客户端'); } } },
    credentialProvider: () => credentials,
  }));
  const running = await startReviewServer({ workflow, port: 0, quiet: true, instanceId: 'test-start-instance' });
  cleanup.push(async () => { await running.close(); workflow.close(); removeTempDir(dir); });
  const healthUrl = `${running.url}/health`;
  const homeUrl = `${running.url}/`;

  let health = await fetch(healthUrl).then((r) => r.json());
  assert.deepEqual(health.adapters, ['mock'], '未绑定不应把仅加载了 SDK 的 qq 适配器算作可用');
  assert.equal(health.simulated, true);
  assert.equal(health.mode, 'mock');
  assert.equal(health.instanceId, 'test-start-instance', '启动器按实例标识确认是自己的确认台');
  let html = await fetch(homeUrl).then((r) => r.text());
  assert.match(html, /演示模式 · 本地模拟，不连接真实 QQ/);
  assert.doesNotMatch(html, /混合模式|含真实 QQ 发送|真实 QQ 模式/);

  // 无需重启：绑定写入凭据后，同一适配器对象下一次健康检查/渲染即反映真实可用能力。
  credentials = { appId: '1900000001', appSecret: 'local-test-secret' };
  health = await fetch(healthUrl).then((r) => r.json());
  assert.deepEqual(health.adapters, ['mock', 'qq']);
  assert.equal(health.simulated, false);
  assert.equal(health.mode, 'mock+qq');
  assert.equal(health.instanceId, 'test-start-instance');
  html = await fetch(homeUrl).then((r) => r.text());
  assert.match(html, /混合模式 · 含真实 QQ 发送/);

  // 绑定被撤销或读取凭据异常时，也不能继续宣称真实/混合模式。
  credentials = null;
  health = await fetch(healthUrl).then((r) => r.json());
  assert.deepEqual(health.adapters, ['mock']);
  assert.equal(health.simulated, true);
  html = await fetch(homeUrl).then((r) => r.text());
  assert.match(html, /演示模式 · 本地模拟，不连接真实 QQ/);
});

test('确认页拒绝未保存的修改；保存后版本+1、旧链接失效，重新确认才发送修订版本', async () => {
  const { base, workflow, adapter } = await boot();
  const prepared = await prepareDemo(workflow);
  const token = prepared.reviewUrl.split('/r/')[1];
  let task = workflow.getTask(prepared.taskId);
  let body = taskForm(task, 'confirm', {
    mutate(form) { form.set('copy_g-2025-grad', `${form.get('copy_g-2025-grad')}\n请尽快报名！`); },
  });
  let res = await post(base, `/r/${token}/action`, body);
  assert.equal(res.status, 409);
  let html = await res.text();
  assert.match(html, /尚未保存的修改/);
  assert.ok(html.includes('请尽快报名！'), '校验失败时保留用户正在编辑的文案');
  assert.equal(adapter.attempts.length, 0);
  assert.equal(workflow.getTask(prepared.taskId).revision, 1);
  assert.equal(workflow.getTask(prepared.taskId).status, 'pending_confirmation');

  // 保存：去掉班长群，只修改研究生群文案。
  const editedGraduate = '各位研究生同学：\n\n寒假“返家乡”社会实践开始申报，请于12月28日17:00前组队提交申报书，每队不超过6人。\n\n请抓紧时间，具体以原通知为准。';
  let saveForm = new URLSearchParams();
  saveForm.set('action', 'save');
  saveForm.set('revision', '1');
  for (const id of ['g-2025-undergrad', 'g-2025-grad']) {
    saveForm.append('target', id);
    saveForm.set(`copy_${id}`, task.deliveries.find((d) => d.groupId === id).text);
  }
  saveForm.set('copy_g-2025-grad', editedGraduate);
  res = await post(base, `/r/${token}/action`, saveForm.toString());
  assert.equal(res.status, 303);
  const location = res.headers.get('location');
  assert.match(location, /^\/r\/[A-Za-z0-9_-]+\?notice=saved$/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const newToken = location.split('/r/')[1].split('?')[0];
  assert.notEqual(newToken, token);
  assert.equal(adapter.attempts.length, 0);
  assert.equal((await fetch(`${base}/r/${token}`)).status, 404, '旧链接失效');
  task = workflow.getTask(prepared.taskId);
  assert.equal(task.revision, 2);
  assert.deepEqual(task.deliveries.map((d) => d.groupId), ['g-2025-undergrad', 'g-2025-grad']);
  assert.equal(task.deliveries[1].copyOrigin, 'manual');
  assert.ok(task.deliveries[1].text.startsWith(editedGraduate));
  assert.ok(task.deliveries[1].basis.some((b) => b.ruleId === 'r-2025-grad'));

  html = await (await fetch(`${base}/r/${newToken}?notice=saved`)).text();
  assert.match(html, /已保存为 v2/);
  assert.ok(html.includes('请抓紧时间'));
  assert.equal(html.includes('本科生班长群（模拟）</span>'), true, '未选群仍可手动添加');
  assert.equal(html.includes('未选：不会发送'), true);

  // 旧版本号对新令牌无效，且不发送。
  res = await post(base, `/r/${newToken}/action`, taskForm(task, 'confirm', { mutate(f) { f.set('revision', '1'); } }));
  assert.equal(res.status, 409);
  assert.match(await res.text(), /卡片已经过期/);
  assert.equal(adapter.attempts.length, 0);

  // 用修订后的内容确认。
  res = await post(base, `/r/${newToken}/action`, taskForm(task, 'confirm'));
  assert.equal(res.status, 303);
  assert.equal(res.headers.get('location'), `/r/${newToken}?notice=confirmed`);
  const sent = workflow.getTask(prepared.taskId);
  assert.equal(sent.status, 'sent');
  assert.equal(sent.approvedRevision, 2);
  assert.equal(adapter.sent.length, 2);
  assert.deepEqual(adapter.sent.map((s) => s.groupId), ['g-2025-undergrad', 'g-2025-grad']);
  assert.equal(adapter.sent[1].text, sent.deliveries[1].text);
  const sentIds = sent.deliveries.map((d) => d.latest.msgId);
  html = await (await fetch(`${base}/r/${newToken}?notice=confirmed`)).text();
  assert.match(html, /全部发送成功/);
  assert.match(html, /模拟发送 · 不连接真实 QQ/);
  assert.ok(html.includes('已发送 · 模拟'));
  for (const id of sentIds) assert.ok(html.includes(id));
  assert.equal(html.includes('确认无误，发送至所选群'), false, '完成后只读');
  assert.equal(html.includes('保存修改并重新确认</button>'), false);
  // 重复提交同一确认不会再次发送。
  res = await post(base, `/r/${newToken}/action`, taskForm(task, 'confirm'));
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /notice=already/);
  assert.equal(adapter.sent.length, 2);
  assert.equal(adapter.attempts.length, 2);
});

test('确认页取消：不发送，取消后只读，不能再确认', async () => {
  const { base, workflow, adapter } = await boot();
  const prepared = await prepareDemo(workflow);
  const token = prepared.reviewUrl.split('/r/')[1];
  const task = workflow.getTask(prepared.taskId);
  let res = await post(base, `/r/${token}/action`, taskForm(task, 'cancel'));
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /notice=cancelled/);
  assert.equal(workflow.getTask(prepared.taskId).status, 'cancelled');
  assert.equal(adapter.attempts.length, 0);
  const html = await (await fetch(`${base}/r/${token}?notice=cancelled`)).text();
  assert.match(html, /已取消/);
  assert.ok(html.includes('未发送 · 已取消'));
  assert.equal(html.includes('确认无误，发送至所选群'), false);
  res = await post(base, `/r/${token}/action`, taskForm(task, 'confirm'));
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /notice=cancelled/);
  assert.equal(adapter.attempts.length, 0);
  res = await post(base, `/r/${token}/action`, taskForm(task, 'save'));
  assert.equal(res.status, 409);
  assert.match(await res.text(), /只有待确认任务可以修改/);
});

test('确认页保存校验：不勾选任何群或勾选新群却未写文案均不会改版本/发送', async () => {
  const { base, workflow, adapter } = await boot();
  const prepared = await prepareDemo(workflow);
  const token = prepared.reviewUrl.split('/r/')[1];
  const task = workflow.getTask(prepared.taskId);
  let res = await post(base, `/r/${token}/action`, new URLSearchParams({ action: 'save', revision: '1' }).toString());
  assert.equal(res.status, 422);
  assert.match(await res.text(), /至少勾选一个目标群/);
  const form = new URLSearchParams({ action: 'save', revision: '1' });
  for (const d of task.deliveries) {
    form.append('target', d.groupId);
    form.set(`copy_${d.groupId}`, d.text);
  }
  form.append('target', 'g-2024-undergrad');
  form.set('copy_g-2024-undergrad', '   ');
  res = await post(base, `/r/${token}/action`, form.toString());
  assert.equal(res.status, 422);
  assert.match(await res.text(), /文案为空/);
  assert.equal(workflow.getTask(prepared.taskId).revision, 1);
  assert.equal(adapter.attempts.length, 0);
});

test('确认页手动新增目标群：必须为该群填写独立文案，保存后按新群发送', async () => {
  const { base, workflow, adapter } = await boot();
  const prepared = await prepareDemo(workflow);
  const token = prepared.reviewUrl.split('/r/')[1];
  const task = workflow.getTask(prepared.taskId);
  const form = new URLSearchParams({ action: 'save', revision: '1' });
  for (const d of task.deliveries) {
    form.append('target', d.groupId);
    form.set(`copy_${d.groupId}`, d.text);
  }
  form.append('target', 'g-2024-undergrad');
  const manual = '各位同学：\n\n本次寒假“返家乡”社会实践面向2025级本科生、研究生，请2024级同学留意适用范围。具体以原通知为准。';
  form.set('copy_g-2024-undergrad', manual);
  let res = await post(base, `/r/${token}/action`, form.toString());
  assert.equal(res.status, 303);
  const newToken = res.headers.get('location').split('/r/')[1].split('?')[0];
  let after = workflow.getTask(prepared.taskId);
  assert.equal(after.revision, 2);
  assert.equal(after.deliveries.length, 4);
  const added = after.deliveries.find((d) => d.groupId === 'g-2024-undergrad');
  assert.equal(added.copyOrigin, 'manual');
  assert.equal(added.basis[0].type, 'manual');
  assert.ok(added.text.startsWith(manual));
  res = await post(base, `/r/${newToken}/action`, taskForm(after, 'confirm'));
  assert.equal(res.status, 303);
  after = workflow.getTask(prepared.taskId);
  assert.equal(after.status, 'sent');
  assert.equal(adapter.sent.length, 4);
  assert.equal(adapter.sent.find((s) => s.groupId === 'g-2024-undergrad').text, added.text);
});

test('确认页失败重试：显示频控与结果未知提示，只重试明确失败项', async () => {
  const dir = makeTempDir('ui-fail-');
  const behaviors = { 'g-2025-grad': 'rate_limited', 'g-cadres': 'network_error' };
  const adapter = new MockAdapter({ behaviors, outboxFile: join(dir, 'mock-outbox.jsonl') });
  const { workflow } = makeService({ dir, adapter });
  const running = await startReviewServer({ workflow, port: 0, quiet: true });
  cleanup.push(async () => { await running.close(); workflow.close(); removeTempDir(dir); });
  const base = running.url;
  const prepared = await prepareDemo(workflow);
  const token = prepared.reviewUrl.split('/r/')[1];
  let task = workflow.getTask(prepared.taskId);
  let res = await post(base, `/r/${token}/action`, taskForm(task, 'confirm'));
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /notice=confirmed/);
  task = workflow.getTask(prepared.taskId);
  assert.equal(task.status, 'partially_sent');
  let html = await (await fetch(`${base}/r/${token}?notice=confirmed`)).text();
  for (const expected of ['部分发送', 'RATE_LIMITED', 'NETWORK_UNCERTAIN', '已明确失败，可安全重试', '仅重试失败项', '防重复：系统不会自动或手动重发该群']) {
    assert.ok(html.includes(expected), `失败页应包含 ${expected}`);
  }
  behaviors['g-2025-grad'] = 'ok';
  res = await post(base, `/r/${token}/action`, taskForm(task, 'retry'));
  assert.equal(res.status, 303);
  assert.match(res.headers.get('location'), /notice=retried/);
  task = workflow.getTask(prepared.taskId);
  assert.equal(task.status, 'partially_sent');
  assert.equal(adapter.sent.length, 2);
  assert.equal(adapter.attempts.length, 4);
  const byId = Object.fromEntries(task.deliveries.map((d) => [d.groupId, d]));
  assert.equal(byId['g-2025-undergrad'].attempts.length, 1);
  assert.equal(byId['g-2025-grad'].attempts.length, 2);
  assert.equal(byId['g-cadres'].attempts.length, 1);
  assert.equal(byId['g-cadres'].latest.status, 'unknown');
  html = await (await fetch(`${base}/r/${token}?notice=retried`)).text();
  assert.match(html, /已对明确失败且可重试的群执行重试/);
  assert.equal(html.includes('仅重试失败项 ↻'), false, '只剩结果未知群时不再提供重试按钮');
});

test('确认卡片对所有通知/模型/文案内容做 HTML 转义，防止存储型 XSS', async () => {
  class EvilModel {
    info() { return { kind: 'custom', provider: 'test', model: 'evil-output' }; }
    async extract() {
      return {
        is_notice: true, title: '<img src=x onerror=alert(1)>', issuer: '<b>坏单位</b>',
        published_at: '2026-12-20T00:00:00+08:00', published_text: '<svg onload=alert(2)>',
        deadline_at: null, deadline_text: '<i>待定</i>', audiences: ['2025级研究生'],
        actions: ['<script>alert(3)</script>'],
        target_group_suggestions: [{ group_hint: '<iframe src=//evil>', reason: '<img src=x>' }],
        uncertainties: ['<img src=x onerror=alert(4)>'],
      };
    }
    async draft({ targets }) {
      return Object.fromEntries(targets.map((t) => [t.groupId, { text: '<script>alert("文案")</script>\n' + '<iframe srcdoc="<img src=x onerror=alert(5)>"></iframe> ' + t.groupId, focus: '<img>' }]));
    }
  }
  const { base, workflow, running } = await boot({ model: new EvilModel() });
  const prepared = await workflow.prepare({
    rawText: '<script>alert("原文")</script> 2025级研究生请注意：<img src=x onerror=alert(6)>',
    sourceGroupId: 'mock:evil', sourceMsgId: 'evil-1', targetGroupIds: ['g-2025-grad'],
  });
  const html = await (await fetch(prepared.reviewUrl)).text();
  assert.equal(/<script[\s>]/i.test(html), false);
  assert.equal(/<img[\s>]/i.test(html), false);
  assert.equal(/<iframe[\s>]/i.test(html), false);
  assert.equal(/<svg onload/i.test(html), false);
  assert.equal(/&lt;svg onload/i.test(html), true);
  assert.ok(html.includes('&lt;script&gt;alert(&quot;原文&quot;)&lt;/script&gt;'));
  assert.ok(html.includes('&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;script&gt;alert(&quot;文案&quot;)&lt;/script&gt;'));
  assert.equal(prepared.simulated, true);
  void running;
});
