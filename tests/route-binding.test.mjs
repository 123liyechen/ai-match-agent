import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { createQqGroupIngressGuard } from '../src/notice-gate.mjs';
import { startReviewServer } from '../src/review-server.mjs';
import {
  RouteBindingManager, describeRouteBindingReason, parseRouteBindingCommand,
} from '../src/route-binding.mjs';
import { loadRoutes } from '../src/routes.mjs';
import { makeService, makeTempDir, readText, removeTempDir, NOTICE_FILE } from './helpers.mjs';

const CODE = 'TESTCODE';
const COUNSELOR = 'FAKE-COUNSELOR-OPENID-0001';
const G_SOURCE_1 = 'FAKE-GROUP-SOURCE-0000000000000001';
const G_SOURCE_2 = 'FAKE-GROUP-SOURCE-0000000000000002';
const G_UNDER = 'FAKE-GROUP-UNDERGRAD-000000000001';
const G_UNDER_2 = 'FAKE-GROUP-UNDERGRAD-000000000002';
const G_GRAD = 'FAKE-GROUP-GRAD-00000000000000001';
const G_CADRES = 'FAKE-GROUP-CADRES-000000000000001';
const G_UNKNOWN = 'FAKE-GROUP-UNKNOWN-000000000001';

function official(id, rawText, senderId = COUNSELOR) {
  return { id, role: 'user', content: [{ type: 'text', text: `[导员 (${senderId})] ${rawText}` }] };
}

function setup(t, options = {}) {
  const dir = makeTempDir('bind-');
  t.after(() => removeTempDir(dir));
  const routesFile = join(dir, 'config', 'routes.local.json');
  let now = Date.parse('2026-12-30T12:00:00.000Z');
  let committed = 0;
  const logger = options.logger ?? { info() {}, warn() {}, error() {} };
  const manager = new RouteBindingManager({
    routesFile, logger, now: () => now, ttlMs: 10 * 60 * 1000,
    authorizedSenderIds: () => [COUNSELOR],
    onRoutesCommitted: () => { committed += 1; },
    ...options,
  });
  manager._clockForTest = () => now;
  return { dir, routesFile, manager, advance: (ms) => { now += ms; }, committed: () => committed, logger };
}

test('绑定指令解析：剥离 mention，来源/目标/全角输入与非法输入均为确定性', () => {
  assert.deepEqual(parseRouteBindingCommand(`<@BOTID> 绑定路由 ${CODE} 来源 上级群1`), { looksLikeBinding: true, valid: true, code: CODE, kind: 'source', name: '上级群1' });
  assert.deepEqual(parseRouteBindingCommand(`@测试机器人 绑定群聊 ${CODE.toLowerCase()} 目标 本科生 2025级本科生群`), { looksLikeBinding: true, valid: true, code: CODE, kind: 'target', audience: 'undergrad', name: '2025级本科生群' });
  assert.equal(parseRouteBindingCommand(`绑定路由 ${CODE} 目标 研究生 2025级研究生群`).audience, 'grad');
  assert.equal(parseRouteBindingCommand(`绑定路由 ${CODE} 目标 班长 本科生班长群`).audience, 'cadres');
  assert.equal(parseRouteBindingCommand('收到，谢谢老师！'), null);
  assert.equal(parseRouteBindingCommand(`请帮忙 绑定路由 ${CODE} 来源 上级群1`), null, '绑定口令必须位于 mention 后的开头');
  assert.equal(parseRouteBindingCommand(`绑定路由 ${CODE} 目标 家长群 测试群`).reason, 'invalid_audience');
  assert.equal(parseRouteBindingCommand(`绑定路由 ${CODE} 目标 本科生 <script>`).reason, 'invalid_name');
  assert.equal(parseRouteBindingCommand(`绑定路由 ${CODE} 来源 ${'群'.repeat(41)}`).reason, 'invalid_name');
  assert.equal(parseRouteBindingCommand(`绑定路由 ${CODE} 来源`).reason, 'invalid_command');
});

test('绑定主流程：自动生成真实路由、热切换文件、多来源与同受众多目标', async (t) => {
  const h = setup(t, { codeGenerator: () => CODE });
  const status0 = h.manager.getStatus();
  assert.equal(status0.active, false);
  assert.equal(status0.routesReady, false);
  let committedFile = null;
  h.manager.onRoutesCommitted = (file) => { committedFile = file; };
  const started = h.manager.begin();
  assert.equal(started.active, true);
  assert.equal(started.code, CODE);
  assert.equal(started.remainingSeconds, 600);

  const bound = async (id, text, group, senderId) => h.manager.processInbound({ rawText: text, senderId: senderId ?? COUNSELOR, groupOpenid: group });
  assert.equal(await bound('n1', '收到，谢谢老师！', G_SOURCE_1), null);
  let r = await bound('b1', `<@BOT> 绑定路由 ${CODE} 来源 上级群1`, G_SOURCE_1);
  assert.equal(r.outcome, 'bound'); assert.equal(r.role, 'source'); assert.equal(r.name, '上级群1'); assert.equal(existsSync(h.routesFile), true);
  assert.equal(committedFile, h.routesFile);
  let doc = loadRoutes(h.routesFile);
  assert.equal(doc.groups.length, 1);
  const src1 = doc.groups[0];
  assert.deepEqual([src1.kind, src1.name, src1.channelId, src1.adapter, src1.proactiveAllowed], ['source', '上级群1', G_SOURCE_1, 'qq', false]);
  assert.match(src1.id, /^qq-src-[0-9a-f]{10}$/);

  r = await bound('b2', `@测试机器人 绑定路由 ${CODE} 目标 本科生 2025级本科生群`, G_UNDER);
  assert.equal(r.outcome, 'bound'); assert.equal(r.audience, 'undergrad');
  r = await bound('b3', `绑定路由 ${CODE} 目标 研究生 2025级研究生群`, G_GRAD);
  assert.equal(r.outcome, 'bound'); assert.equal(r.audience, 'grad');
  r = await bound('b4', `绑定路由 ${CODE} 目标 班长 本科生班长群`, G_CADRES);
  assert.equal(r.audience, 'cadres');

  r = await bound('b5', `绑定路由 ${CODE} 来源 上级群2`, G_SOURCE_2);
  assert.equal(r.outcome, 'bound');
  r = await bound('b6', `绑定路由 ${CODE} 目标 本科生 本科生第二群`, G_UNDER_2);
  assert.equal(r.outcome, 'bound');
  doc = loadRoutes(h.routesFile);
  assert.equal(doc.groups.filter((g) => g.kind === 'source').length, 2, '允许绑定多个上级来源群');
  const underTargets = doc.groups.filter((g) => g.kind === 'target' && g.audience === 'undergrad');
  assert.equal(underTargets.length, 2, '同一种受众允许绑定多个目标群');
  const underRule = doc.rules.find((rule) => rule.id === 'r-2025-undergrad');
  assert.deepEqual(new Set(underRule.targets), new Set(underTargets.map((g) => g.id)));
  for (const g of underTargets) assert.deepEqual([g.adapter, g.proactiveAllowed, g.maxChars], ['qq', true, 700]);
  assert.equal(doc.groups.find((g) => g.channelId === G_GRAD).maxChars, 380);
  assert.equal(doc.groups.find((g) => g.channelId === G_CADRES).maxChars, 520);
  assert.equal(doc.rules.find((rule) => rule.id === 'r-2025-grad').targets.length, 1);
  assert.equal(doc.rules.find((rule) => rule.id === 'r-class-monitors').targets.length, 1);
  assert.equal(doc.groups.some((g) => g.kind === 'target' && g.channelId === G_SOURCE_1), false);
  assert.equal(await bound('b7', `绑定路由 ${CODE} 来源 上级群1`, G_SOURCE_1).then((x) => x.outcome), 'already_bound');
  assert.equal(loadRoutes(h.routesFile).groups.length, doc.groups.length, '重复绑定不重复写入');
  assert.equal(await bound('b8', `绑定路由 ${CODE} 来源 另一个名字`, G_SOURCE_1).then((x) => x.name), '上级群1');

  const status = h.manager.getStatus();
  assert.equal(status.routesReady, true);
  assert.equal(status.groups.length, 6);
  assert.equal(status.groups.some((g) => Object.hasOwn(g, 'channelId') || String(g.id).includes('FAKE-GROUP')), false, '状态接口不回传真实 group_openid');
  assert.equal(h.manager._active.code, CODE, '一个配置码可连续绑定多个群');
  assert.equal(status.lastResult.outcome, 'already_bound');
});

test('绑定安全：错误码、冒名发送者、过期、轮换、错角色、重名与损坏文件均不改路由', async (t) => {
  let code = 'AAAA2222';
  const h = setup(t, { codeGenerator: () => code });
  const send = (text, group = G_SOURCE_1, senderId = COUNSELOR) => h.manager.processInbound({ rawText: text, senderId, groupOpenid: group });
  assert.equal((await send(`绑定路由 AAAA2222 来源 上级群1`)).reason, 'no_active_binding');
  h.manager.begin();
  assert.equal((await send(`绑定路由 WRONG999 来源 上级群1`)).reason, 'invalid_code');
  assert.equal((await send(`绑定路由 AAAA2222 来源 上级群1`, G_SOURCE_1, 'FAKE-OTHER-MEMBER-0002')).reason, 'unauthorized_sender');
  assert.equal((await send(`绑定路由 AAAA2222 目标 家长 家长群`)).reason, 'invalid_audience');
  assert.equal((await send(`绑定路由 AAAA2222 目标 本科生 <img>`)).reason, 'invalid_name');
  assert.equal(existsSync(h.routesFile), false);

  assert.equal((await send(`绑定路由 AAAA2222 来源 上级群1`)).outcome, 'bound');
  const before = readFileSync(h.routesFile, 'utf8');
  assert.equal((await send(`绑定路由 AAAA2222 目标 本科生 改角色群`, G_SOURCE_1)).reason, 'group_already_bound');
  assert.equal((await send(`绑定路由 AAAA2222 来源 上级群1`, G_SOURCE_2)).reason, 'name_conflict');
  assert.equal(readFileSync(h.routesFile, 'utf8'), before);

  code = 'BBBB3333'; h.manager.begin();
  assert.equal((await send(`绑定路由 AAAA2222 来源 上级群2`, G_SOURCE_2)).reason, 'invalid_code', '重新生成后旧码失效');
  h.advance(10 * 60 * 1000);
  const expiredStatus = h.manager.getStatus();
  assert.equal(expiredStatus.active, false); assert.equal(expiredStatus.expired, true); assert.equal(expiredStatus.code, null);
  assert.equal((await send(`绑定路由 BBBB3333 来源 上级群2`, G_SOURCE_2)).reason, 'expired');
  assert.equal(readFileSync(h.routesFile, 'utf8'), before);

  h.manager.begin();
  for (let i = 0; i < 20; i += 1) assert.equal((await send(`绑定路由 BADCODE${i} 来源 上级群2`, G_UNKNOWN)).reason, 'invalid_code');
  assert.equal((await send(`绑定路由 BBBB3333 来源 上级群2`, G_UNKNOWN)).reason, 'rate_limited');
  assert.ok(describeRouteBindingReason('unauthorized_sender').includes('授权导员'));
});

test('绑定不覆盖既有配置：损坏的本地路由文件原样保留并报告错误', async (t) => {
  const h = setup(t, { codeGenerator: () => CODE });
  const bad = '{ this is not json';
  mkdirSync(dirname(h.routesFile), { recursive: true });
  writeFileSync(h.routesFile, bad, 'utf8');
  h.manager.begin();
  const result = await h.manager.processInbound({ rawText: `绑定路由 ${CODE} 来源 上级群1`, senderId: COUNSELOR, groupOpenid: G_SOURCE_1 });
  assert.equal(result.outcome, 'rejected'); assert.equal(result.reason, 'routes_unreadable');
  assert.equal(readFileSync(h.routesFile, 'utf8'), bad);
  assert.equal(Boolean(h.manager.getStatus().routesError), true);
});

test('入口守卫集成：未知群可凭码绑定且不进模型；绑定后同一群通知才进工作流，错码继续静默', async (t) => {
  const h = setup(t, { codeGenerator: () => CODE });
  h.manager.begin();
  const logs = [];
  const logger = { info: (event, fields) => logs.push({ event, fields }), warn: (event, fields) => logs.push({ event, fields }), error: (event, fields) => logs.push({ event, fields }) };
  h.manager.logger = logger;
  const prepared = []; const notified = [];
  let routes = [];
  const service = { currentRoutes: () => routes, prepare: async (input) => {
    prepared.push(input);
    return { ignored: false, duplicate: false, taskId: 'task-bind-test', revision: 1, simulated: false, adapterKind: 'qq' };
  } };
  let nextCalls = 0;
  const guard = createQqGroupIngressGuard({
    service, bindingManager: h.manager, logger,
    runtime: { notifyCounselor: async (id) => { notified.push(id); return { ok: true }; } },
    resolveOrigin: ({ agentId }) => agentId.startsWith('qq:') ? { scope: 'group', channelId: agentId.slice(3) } : null,
  });
  const next = async () => { nextCalls += 1; return { kind: 'enter', messages: ['model-called'] }; };
  let result = await guard.handle({ agent: { id: `qq:${G_UNKNOWN}` }, messages: [official('m1', `<@BOT> 绑定路由 ${CODE} 来源 上级群1`)] }, next);
  assert.deepEqual(result, { kind: 'enter', messages: [] });
  assert.equal(nextCalls, 0); assert.equal(prepared.length, 0); assert.equal(notified.length, 0);
  assert.equal(existsSync(h.routesFile), true);
  assert.equal(JSON.stringify(logs).includes(CODE), false, '日志不记录绑定码');
  assert.equal(JSON.stringify(logs).includes(G_UNKNOWN), false, '日志不记录原始 group_openid');

  routes = loadRoutes(h.routesFile);
  result = await guard.handle({ agent: { id: `qq:${G_UNKNOWN}` }, messages: [official('m-before-target', readText(NOTICE_FILE))] }, next);
  assert.deepEqual(result, { kind: 'enter', messages: [] });
  assert.equal(prepared.length, 0, '只有来源群、尚无目标群的半配置状态不能处理普通通知');
  assert.equal(logs.some((entry) => entry.event === 'qq_group_ignored' && entry.fields.reason === 'binding_incomplete'), true);
  assert.equal((await h.manager.processInbound({ rawText: `绑定路由 ${CODE} 目标 本科生 2025级本科生群`, senderId: COUNSELOR, groupOpenid: G_UNDER })).outcome, 'bound');
  routes = loadRoutes(h.routesFile);
  result = await guard.handle({ agent: { id: `qq:${G_UNKNOWN}` }, messages: [official('m2', readText(NOTICE_FILE))] }, next);
  assert.deepEqual(result, { kind: 'enter', messages: [] });
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0].sourceGroupId, G_UNKNOWN);
  assert.equal(prepared[0].sourceGroupName, '上级群1');
  assert.deepEqual(notified, ['task-bind-test']);

  const wrong = await guard.handle({ agent: { id: 'qq:FAKE-OTHER-GROUP-000000000009' }, messages: [official('m3', '绑定路由 WRONG999 来源 其他上级群')] }, next);
  assert.deepEqual(wrong, { kind: 'enter', messages: [] });
  assert.equal(prepared.length, 1, '错码/无码口令绝不能进入模型或工作流');
  assert.equal(logs.some((entry) => entry.event === 'qq_route_bind_result' && entry.fields.reason === 'invalid_code'), true);
  assert.equal(logs.some((entry) => entry.event === 'qq_group_ignored' && entry.fields.reason === 'not_allowed_source'), false, '绑定口令不再当作普通通知检查来源');
});

test('绑定网页：本机会话 + CSRF、无脚本主页入口、状态轮询和取消', async (t) => {
  const h = setup(t, { codeGenerator: () => CODE });
  const { dir, workflow } = makeService({ dir: h.dir });
  const running = await startReviewServer({ workflow, port: 0, quiet: true, bindingManager: h.manager });
  try {
  const base = running.url;

  const pageResponse = await fetch(`${base}/bind`);
  assert.equal(pageResponse.status, 200);
  const html = await pageResponse.text();
  const csp = pageResponse.headers.get('content-security-policy');
  const nonce = /script-src 'nonce-([0-9a-f]{32})'/.exec(csp)?.[1];
  assert.ok(nonce, '绑定页 CSP 仅允许随机 nonce 的自家脚本');
  assert.match(html, new RegExp(`<script nonce="${nonce}">`));
  const inlineScript = new RegExp(`<script nonce="${nonce}">([\\s\\S]*?)</script>`).exec(html)[1];
  assert.doesNotThrow(() => new Function(inlineScript), '绑定向导内联脚本须通过 JS 语法解析');
  assert.match(csp, /connect-src 'self'/);
  assert.equal((csp.match(/unsafe-inline/g) ?? []).length, 1, '样式可 inline，脚本不可 unsafe-inline');
  assert.match(html, /绑定群聊/); assert.match(html, /生成绑定码/); assert.match(html, /bind\/status/);
  const setCookie = pageResponse.headers.get('set-cookie');
  assert.match(setCookie, /^counselor-bind-session=[A-Za-z0-9_-]+; Path=\/bind; HttpOnly; SameSite=Strict/);
  const cookie = setCookie.split(';')[0];
  const csrf = /data-csrf="([^"]+)"/.exec(html)[1];
  const home = await fetch(`${base}/`);
  assert.match(await home.text(), /href="\/bind">绑定群聊<\/a>/);

  assert.equal((await fetch(`${base}/bind/status`)).status, 401);
  let response = await fetch(`${base}/bind/status`, { headers: { cookie } });
  let state = await response.json();
  assert.equal(response.status, 200); assert.equal(state.ok, true); assert.equal(state.active, false);
  const post = (path, body, headers = {}) => fetch(`${base}${path}`, { method: 'POST', headers: { cookie, 'content-type': 'application/x-www-form-urlencoded', ...headers }, body });
  assert.equal((await post('/bind/start', new URLSearchParams({ csrf: 'wrong' }))).status, 403);
  assert.equal((await post('/bind/start', new URLSearchParams({ csrf }), { origin: 'https://evil.example' })).status, 403);
  response = await post('/bind/start', new URLSearchParams({ csrf }));
  state = await response.json();
  assert.equal(response.status, 200); assert.equal(state.active, true); assert.equal(state.code, CODE); assert.equal(state.expiresAt, '2026-12-30T12:10:00.000Z');

  await h.manager.processInbound({ rawText: `绑定路由 ${CODE} 来源 上级群1`, senderId: COUNSELOR, groupOpenid: G_SOURCE_1 });
  state = await (await fetch(`${base}/bind/status`, { headers: { cookie } })).json();
  assert.equal(state.groups.length, 1); assert.equal(state.groups[0].roleLabel, '上级来源群'); assert.equal(state.groups[0].name, '上级群1');
  assert.equal(JSON.stringify(state).includes(G_SOURCE_1), false);
  assert.equal(state.lastResult.outcome, 'bound');
  response = await post('/bind/cancel', new URLSearchParams({ csrf }));
  state = await response.json();
  assert.equal(state.active, false); assert.equal(state.code, null); assert.equal(state.groups.length, 1, '结束本次绑定不删除已保存路由');
  } finally {
    await running.close();
    workflow.close();
  }
});
