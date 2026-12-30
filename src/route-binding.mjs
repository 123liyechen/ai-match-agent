import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadRoutes, normalizeRoutes } from './routes.mjs';
import { sha256 } from './util.mjs';

/**
 * 本地导员在首次配置时生成的群绑定码。码只在内存中、短时有效；
 * 绑定结果落到被 .gitignore 排除的 config/routes.local.json，再让
 * WorkflowService 的 routesFile 指向该文件即可热生效（currentRoutes 每次重读）。
 *
 * 群角色永远取自绑定指令实际所在的 QQ 群（官方信封反查的 group_openid），
 * 不解析聊天文字里的群号；模型不参与解析、授权或写配置。
 */
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export const ROUTE_BINDING_AUDIENCES = Object.freeze({
  undergrad: {
    key: 'undergrad', label: '本科生', ruleId: 'r-2025-undergrad', ruleName: '本科生受众',
    maxChars: 700,
    style: '面向本科生。称呼用“各位同学”，语气亲切、信息完整；先讲清活动和申报对象，再分条说明要做什么、交什么、什么时候截止；突出团队人数和提交邮箱。',
    matchAny: ['2025级本科生', '本科生', '本科学生'],
    reason: '通知的涉及对象或正文面向本科生，应发给本科生目标群。',
  },
  grad: {
    key: 'grad', label: '研究生', ruleId: 'r-2025-grad', ruleName: '研究生受众',
    maxChars: 380,
    style: '面向研究生。称呼用“各位研究生同学”，表达简洁、条目化；只保留最关键的时间、提交方式和团队要求，不写寒暄和重复内容。',
    matchAny: ['2025级研究生', '研究生', '硕士', '博士'],
    reason: '通知的涉及对象或正文面向研究生，应发给研究生目标群。',
  },
  cadres: {
    key: 'cadres', label: '班长', ruleId: 'r-class-monitors', ruleName: '班长汇总与转发任务',
    maxChars: 520,
    style: '面向本科生各班班长。称呼用“各位班长”，用任务布置口吻；重点写清班长需要完成的转发、报名意向汇总和向辅导员报送的截止时间，不要把面向学生的申报细节写太长。',
    matchAny: ['各班班长', '班长负责', '班长群', '学生干部'],
    reason: '通知明确要求班长转发或汇总，应发给班长目标群。',
  },
});

const AUDIENCE_ALIASES = new Map([
  ['本科生', 'undergrad'],
  ['本科', 'undergrad'],
  ['研究生', 'grad'],
  ['硕士', 'grad'],
  ['博士', 'grad'],
  ['班长', 'cadres'],
  ['各班班长', 'cadres'],
]);

export class RouteBindingError extends Error {
  constructor(code, message) {
    super(message ?? code);
    this.name = 'RouteBindingError';
    this.code = code;
  }
}

function nowMs(now) {
  const value = typeof now === 'function' ? now() : now;
  const ms = value instanceof Date ? value.getTime() : new Date(value).getTime();
  if (!Number.isFinite(ms)) throw new Error('route binding clock invalid');
  return ms;
}

function iso(ms) { return new Date(ms).toISOString(); }

function safeEqualText(a, b) {
  const left = createHash('sha256').update(String(a ?? '')).digest();
  const right = createHash('sha256').update(String(b ?? '')).digest();
  return timingSafeEqual(left, right);
}

function normalizeDisplayName(value) {
  if (typeof value !== 'string') throw new RouteBindingError('invalid_name', '群名称格式无效');
  const name = value.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!name || name.length > 40) throw new RouteBindingError('invalid_name', '群名称须为 1–40 个字符');
  if (/[\u0000-\u001f\u007f<>]/u.test(name) || name.startsWith('@')) throw new RouteBindingError('invalid_name', '群名称含不支持的字符');
  return name;
}

function nameKey(value) { return normalizeDisplayName(value).toLowerCase(); }

/**
 * 解析形如（前置真实 @ 由官方信封表示的 mention 会被剥掉）：
 *   绑定路由 CODE 来源 上级群1
 *   绑定路由 CODE 目标 本科生 2025级本科生群
 * 返回 null 表示完全不是绑定语法的普通群消息；返回 handled=false 表示看起来是绑定指令但语法无效。
 */
export function parseRouteBindingCommand(rawText) {
  let text = String(rawText ?? '').normalize('NFKC').replace(/\r\n?/g, '\n').trim();
  for (let i = 0; i < 5; i += 1) {
    const match = /^<@[^<>\r\n]{1,240}>\s*/u.exec(text) ?? /^@[^\s<>@]{1,80}\s+/u.exec(text);
    if (!match) break;
    text = text.slice(match[0].length).trimStart();
  }
  if (!/^绑定(?:路由|群聊)/u.test(text)) return null;
  const head = /^绑定(?:路由|群聊)\s+([A-Za-z0-9]{4,16})\s+(来源|目标)\s+(.+)$/u.exec(text);
  if (!head) return { looksLikeBinding: true, valid: false, reason: 'invalid_command' };
  const code = head[1].toUpperCase();
  if (head[2] === '来源') {
    try {
      const name = normalizeDisplayName(head[3]);
      return { looksLikeBinding: true, valid: true, code, kind: 'source', name };
    } catch {
      return { looksLikeBinding: true, valid: false, reason: 'invalid_name' };
    }
  }
  const target = /^(\S+)\s+(.+)$/u.exec(head[3]);
  if (!target) return { looksLikeBinding: true, valid: false, reason: 'invalid_command' };
  const audience = AUDIENCE_ALIASES.get(target[1]);
  if (!audience) return { looksLikeBinding: true, valid: false, reason: 'invalid_audience' };
  try {
    const name = normalizeDisplayName(target[2]);
    return { looksLikeBinding: true, valid: true, code, kind: 'target', audience, name };
  } catch {
    return { looksLikeBinding: true, valid: false, reason: 'invalid_name' };
  }
}

function makeCode(length = 8) {
  let out = '';
  for (let i = 0; i < length; i += 1) out += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  return out;
}

function emptyRoutesDocument() {
  return { version: 1, operatorDefault: '导员', groups: [], rules: [] };
}

function readRoutesDocument(file) {
  if (!existsSync(file)) return emptyRoutesDocument();
  let raw;
  try { raw = JSON.parse(readFileSync(file, 'utf8')); } catch (error) {
    throw new RouteBindingError('routes_unreadable', `现有路由配置无法读取，不会覆盖：${error.message}`);
  }
  try { return normalizeRoutes(raw); } catch (error) {
    throw new RouteBindingError('routes_invalid', `现有路由配置校验失败，不会覆盖：${error.message}`);
  }
}

function targetAudience(group, rules) {
  if (typeof group.audience === 'string' && ROUTE_BINDING_AUDIENCES[group.audience]) return group.audience;
  const rule = rules.find((candidate) => candidate.targets.includes(group.id));
  if (!rule) return null;
  return Object.values(ROUTE_BINDING_AUDIENCES).find((item) => item.ruleId === rule.id)?.key ?? null;
}

function shortGroupHash(groupOpenid) { return sha256(String(groupOpenid)).slice(0, 16); }

export class RouteBindingManager {
  constructor({ routesFile, logger = null, now = () => new Date(), ttlMs = 10 * 60 * 1000, authorizedSenderIds = () => [], onRoutesCommitted = null, codeGenerator = null } = {}) {
    if (typeof routesFile !== 'string' || !routesFile.trim()) throw new Error('RouteBindingManager 需要 routesFile');
    if (!Number.isInteger(ttlMs) || ttlMs < 1000) throw new Error('RouteBindingManager ttlMs 无效');
    this.routesFile = routesFile;
    this.logger = logger;
    this.now = now;
    this.ttlMs = ttlMs;
    this.authorizedSenderIds = authorizedSenderIds;
    this.onRoutesCommitted = onRoutesCommitted;
    this.codeGenerator = codeGenerator ?? (() => makeCode(8));
    this._active = null;
    this._expired = false;
    this._lastResult = null;
    this._attempts = new Map();
    this._maxFailuresPerMinute = 20;
  }

  _clock() { return nowMs(this.now); }

  _prune() {
    if (this._active && this._clock() >= this._active.expiresAtMs) { this._active = null; this._expired = true; }
    const cutoff = this._clock() - 60_000;
    for (const [key, attempt] of this._attempts) if (attempt.windowStart < cutoff) this._attempts.delete(key);
  }

  _record(result) {
    this._lastResult = { ...result, at: iso(this._clock()) };
    return this._lastResult;
  }

  begin() {
    this._prune();
    const code = String(this.codeGenerator()).toUpperCase();
    if (!/^[A-Z0-9]{4,16}$/.test(code)) throw new Error('route binding code generator returned invalid code');
    const now = this._clock();
    this._active = { code, startedAtMs: now, expiresAtMs: now + this.ttlMs };
    this._expired = false;
    this._lastResult = null;
    this._attempts.clear();
    return this.getStatus();
  }

  cancel() {
    this._active = null;
    this._expired = false;
    this._lastResult = null;
    this._attempts.clear();
    return this.getStatus();
  }

  /** 只有至少一个真实 QQ 来源群和一个允许主动发言的真实 QQ 目标群都绑定好，普通通知才放行。 */
  isRoutingReady(routes) {
    if (!routes || !Array.isArray(routes.groups)) return false;
    const sources = routes.groups.filter((group) => group.kind === 'source' && group.adapter === 'qq');
    const targets = routes.groups.filter((group) => group.kind === 'target' && group.adapter === 'qq' && group.proactiveAllowed === true);
    return sources.length > 0 && targets.length > 0;
  }

  getStatus() {
    this._prune();
    const now = this._clock();
    let groups = [];
    let routesReady = false;
    let routesError = null;
    try {
      if (existsSync(this.routesFile)) {
        const routes = loadRoutes(this.routesFile);
        routesReady = this.isRoutingReady(routes);
        groups = routes.groups.map((group) => {
          const audience = group.kind === 'target' ? targetAudience(group, routes.rules) : null;
          return {
            id: group.id, name: group.name, kind: group.kind,
            roleLabel: group.kind === 'source' ? '上级来源群' : '下级目标群',
            audience, audienceLabel: audience ? ROUTE_BINDING_AUDIENCES[audience].label : null,
            adapter: group.adapter,
          };
        });
      }
    } catch (error) { routesError = error?.code ?? 'routes_invalid'; }
    const active = this._active;
    return {
      active: Boolean(active),
      expired: !active && this._expired,
      code: active ? active.code : null,
      expiresAt: active ? iso(active.expiresAtMs) : null,
      remainingSeconds: active ? Math.max(0, Math.ceil((active.expiresAtMs - now) / 1000)) : 0,
      ttlSeconds: Math.round(this.ttlMs / 1000),
      groups,
      routesReady,
      routesError,
      lastResult: this._lastResult,
      audiences: Object.values(ROUTE_BINDING_AUDIENCES).map(({ key, label }) => ({ key, label })),
    };
  }

  async _senderAllowed(senderId) {
    if (typeof senderId !== 'string' || !senderId) return false;
    let allowed = [];
    try { allowed = await this.authorizedSenderIds(); } catch { return false; }
    return Array.isArray(allowed) && allowed.some((candidate) => typeof candidate === 'string' && candidate.length > 0 && safeEqualText(candidate, senderId));
  }

  _reject(reason, detail = {}) {
    return { handled: true, outcome: 'rejected', reason, ...detail };
  }

  _commit(doc) {
    const normalized = normalizeRoutes(doc);
    const data = `${JSON.stringify(normalized, null, 2)}\n`;
    mkdirSync(dirname(this.routesFile), { recursive: true });
    const tmp = `${this.routesFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    let fd;
    try {
      fd = openSync(tmp, 'wx');
      writeFileSync(fd, data, 'utf8');
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
      renameSync(tmp, this.routesFile);
    } catch (error) {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
      try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw new RouteBindingError('routes_write_failed', `写入路由配置失败：${error.message}`);
    }
    const confirmed = loadRoutes(this.routesFile);
    if (typeof this.onRoutesCommitted === 'function') this.onRoutesCommitted(this.routesFile, confirmed);
    return confirmed;
  }

  _apply(command, groupOpenid) {
    const doc = readRoutesDocument(this.routesFile);
    const groups = doc.groups.slice();
    const rules = doc.rules.slice();
    const existing = groups.find((group) => group.channelId === groupOpenid);
    if (existing) {
      const sameSource = command.kind === 'source' && existing.kind === 'source';
      const sameTarget = command.kind === 'target' && existing.kind === 'target' && targetAudience(existing, rules) === command.audience;
      if (sameSource || sameTarget) {
        if (typeof this.onRoutesCommitted === 'function') this.onRoutesCommitted(this.routesFile, doc);
        return { outcome: 'already_bound', role: command.kind, audience: command.audience ?? null, name: existing.name, id: existing.id };
      }
      throw new RouteBindingError('group_already_bound', '这个群已经绑定为其他角色，不能重复或改作他用');
    }
    if (groups.some((group) => nameKey(group.name) === nameKey(command.name))) {
      throw new RouteBindingError('name_conflict', '该群名称已被另一个群使用，请换一个容易区分的名称');
    }
    const digest = sha256(groupOpenid);
    if (command.kind === 'source') {
      const id = `qq-src-${digest.slice(0, 10)}`;
      if (groups.some((group) => group.id === id)) throw new RouteBindingError('id_conflict', '群标识冲突，请重试');
      groups.push({
        id, name: command.name, kind: 'source', channelId: groupOpenid, adapter: 'qq', proactiveAllowed: false,
      });
    } else {
      const definition = ROUTE_BINDING_AUDIENCES[command.audience];
      const id = `qq-tgt-${command.audience}-${digest.slice(0, 10)}`;
      if (groups.some((group) => group.id === id)) throw new RouteBindingError('id_conflict', '群标识冲突，请重试');
      groups.push({
        id, name: command.name, kind: 'target', channelId: groupOpenid, adapter: 'qq', proactiveAllowed: true,
        maxChars: definition.maxChars, style: definition.style, audience: definition.key,
      });
      const rule = rules.find((candidate) => candidate.id === definition.ruleId);
      if (rule) {
        if (!rule.targets.includes(id)) rule.targets.push(id);
      } else {
        rules.push({
          id: definition.ruleId, name: definition.ruleName, enabled: true,
          matchAny: definition.matchAny.slice(), targets: [id], reason: definition.reason,
        });
      }
    }
    this._commit({ ...doc, groups, rules });
    return {
      outcome: 'bound', role: command.kind, audience: command.audience ?? null,
      name: command.name, id: groups[groups.length - 1].id,
    };
  }

  /** 返回 null 表示普通消息（继续走原守卫）；否则 {handled:true, outcome, reason?} 且绝不进入模型。 */
  async processInbound({ rawText, senderId, groupOpenid } = {}) {
    const command = parseRouteBindingCommand(rawText);
    if (!command) return null;
    let result;
    try {
      this._prune();
      const now = this._clock();
      if (!this._active) {
        result = this._reject(this._expired ? 'expired' : 'no_active_binding');
      } else if (!command.valid) {
        result = this._reject(command.reason ?? 'invalid_command');
      } else if (typeof groupOpenid !== 'string' || !/^[A-Za-z0-9_-]{8,128}$/.test(groupOpenid)) {
        result = this._reject('invalid_group_identity');
      } else if (!(await this._senderAllowed(senderId))) {
        result = this._reject('unauthorized_sender');
      } else {
        const attemptKey = sha256(`${senderId}\n${groupOpenid}`).slice(0, 32);
        let attempt = this._attempts.get(attemptKey);
        if (!attempt || now - attempt.windowStart >= 60_000) { attempt = { windowStart: now, failures: 0 }; this._attempts.set(attemptKey, attempt); }
        if (attempt.failures >= this._maxFailuresPerMinute) {
          result = this._reject('rate_limited');
        } else if (!safeEqualText(command.code, this._active.code)) {
          attempt.failures += 1;
          result = this._reject('invalid_code');
        } else {
          result = this._apply(command, groupOpenid);
          if (result.outcome === 'bound') attempt.failures = 0;
        }
      }
    } catch (error) {
      const code = error instanceof RouteBindingError ? error.code : 'internal_error';
      result = this._reject(code);
      try { this.logger?.error?.('qq_route_bind_error', { code, groupHash: shortGroupHash(groupOpenid) }); } catch { /* ignore */ }
    }
    if (result.reason === 'expired') this._active = null;
    const record = this._record(result);
    this.logger?.info?.('qq_route_bind_result', {
      outcome: record.outcome, reason: record.reason ?? null, role: record.role ?? null,
      audience: record.audience ?? null, groupHash: shortGroupHash(groupOpenid),
    });
    return { handled: true, ...record };
  }
}

export function describeRouteBindingReason(reason) {
  return ({
    invalid_command: '指令格式不正确',
    invalid_audience: '受众只能是 本科生、研究生、班长',
    invalid_name: '群名称须为 1–40 个字符且不能含特殊控制字符',
    no_active_binding: '当前没有有效的绑定码，请先在电脑页面点击生成',
    expired: '绑定码已过期，请在电脑页面重新生成',
    invalid_code: '绑定码不正确',
    unauthorized_sender: '只有扫描绑定的授权导员本人可以执行绑定',
    invalid_group_identity: '无法确认当前群身份',
    rate_limited: '错误尝试次数过多，请稍后再试',
    group_already_bound: '这个群已经绑定为其他角色，不能重复或改作他用',
    name_conflict: '该群名称已被另一个群使用，请换一个容易区分的名称',
    routes_unreadable: '现有路由配置无法读取，未修改',
    routes_invalid: '现有路由配置校验失败，未修改',
    routes_write_failed: '写入路由配置失败，原配置未改',
    id_conflict: '群标识冲突，请重试',
    internal_error: '绑定失败，原配置未改',
  }[reason] ?? '绑定未完成');
}
