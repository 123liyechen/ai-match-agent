import { readFileSync } from 'node:fs';
import { WorkflowError } from './errors.mjs';
import { deepClone, normalizeForMatch } from './util.mjs';

/**
 * 读取并校验可编辑的本地群路由配置。每次 prepare/reload 都重新读文件，
 * 因此导员改完配置后不需要重装插件；已生成的卡片保留自己的快照。
 */
export function loadRoutes(file) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    throw new WorkflowError('ROUTES_INVALID', `无法读取路由配置 ${file}：${error.message}`, { cause: error });
  }
  return normalizeRoutes(raw);
}

export function normalizeRoutes(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.groups) || !Array.isArray(raw.rules)) {
    throw new WorkflowError('ROUTES_INVALID', '路由配置必须包含 groups[] 与 rules[]');
  }
  const groups = raw.groups.map((group, index) => {
    if (!group || typeof group !== 'object') throw new WorkflowError('ROUTES_INVALID', `groups[${index}] 无效`);
    const fail = (message) => { throw new WorkflowError('ROUTES_INVALID', `groups[${index}] ${message}`); };
    for (const key of ['id', 'name', 'channelId']) {
      if (typeof group[key] !== 'string' || group[key].trim() === '') fail(`缺少 ${key}`);
    }
    if (!['source', 'target'].includes(group.kind)) fail('kind 必须是 source 或 target');
    if (group.adapter !== undefined && typeof group.adapter !== 'string') fail('adapter 必须是字符串');
    if (group.kind === 'target') {
      if (!Number.isInteger(group.maxChars) || group.maxChars < 1 || group.maxChars > 10000) fail('maxChars 必须是 1–10000 的整数');
    }
    return {
      ...deepClone(group),
      adapter: group.adapter ?? 'mock',
      proactiveAllowed: group.proactiveAllowed === true,
    };
  });
  if (new Set(groups.map((g) => g.id)).size !== groups.length) {
    throw new WorkflowError('ROUTES_INVALID', 'groups 中存在重复的 id');
  }
  if (new Set(groups.map((g) => g.channelId)).size !== groups.length) {
    throw new WorkflowError('ROUTES_INVALID', 'groups 中存在重复的 channelId');
  }
  const byId = new Map(groups.map((g) => [g.id, g]));
  const rules = raw.rules.map((rule, index) => {
    if (!rule || typeof rule !== 'object') throw new WorkflowError('ROUTES_INVALID', `rules[${index}] 无效`);
    const fail = (message) => { throw new WorkflowError('ROUTES_INVALID', `rules[${index}] ${message}`); };
    for (const key of ['id', 'name']) {
      if (typeof rule[key] !== 'string' || rule[key].trim() === '') fail(`缺少 ${key}`);
    }
    if (!Array.isArray(rule.matchAny) || rule.matchAny.length === 0 || rule.matchAny.some((t) => typeof t !== 'string' || !t.trim())) {
      fail('matchAny 必须是非空字符串数组');
    }
    if (!Array.isArray(rule.targets) || rule.targets.length === 0) fail('targets 不能为空');
    for (const targetId of rule.targets) {
      if (byId.get(targetId)?.kind !== 'target') fail(`targets 引用了不存在或非目标群 ${targetId}`);
    }
    return {
      ...deepClone(rule),
      enabled: rule.enabled !== false,
      reason: typeof rule.reason === 'string' && rule.reason.trim() ? rule.reason : rule.name,
    };
  });
  if (new Set(rules.map((r) => r.id)).size !== rules.length) {
    throw new WorkflowError('ROUTES_INVALID', 'rules 中存在重复的 id');
  }
  return { ...deepClone(raw), groups, rules, operatorDefault: raw.operatorDefault || '导员' };
}

export function targetGroups(routes) {
  return routes.groups.filter((g) => g.kind === 'target');
}

export function getGroup(routes, groupId) {
  return routes.groups.find((g) => g.id === groupId);
}

/**
 * 纯确定性路由：模型提供的 target_group_suggestions 仅作对照，
 * 真正候选群只由本地 groups/rules 计算，避免模型凭空指定发送地址。
 */
export function routeNotice(extraction, rawText, routes) {
  const haystack = normalizeForMatch([
    rawText,
    ...(extraction.audiences ?? []),
    ...(extraction.actions ?? []),
  ].join('\n'));
  const candidates = targetGroups(routes).map((group) => ({
    groupId: group.id,
    name: group.name,
    channelId: group.channelId,
    adapter: group.adapter,
    maxChars: group.maxChars,
    styleHint: group.style ?? '',
    proactiveAllowed: group.proactiveAllowed === true,
    suggested: false,
    reasons: [],
  }));
  const byId = new Map(candidates.map((c) => [c.groupId, c]));
  for (const rule of routes.rules) {
    if (!rule.enabled) continue;
    const matchedTerms = rule.matchAny.filter((term) => haystack.includes(normalizeForMatch(term)));
    if (matchedTerms.length === 0) continue;
    for (const targetId of rule.targets) {
      const candidate = byId.get(targetId);
      if (!candidate) continue;
      candidate.suggested = true;
      candidate.reasons.push({
        type: 'rule',
        ruleId: rule.id,
        ruleName: rule.name,
        matchedTerms,
        explanation: rule.reason,
      });
    }
  }
  return candidates;
}

/** 给卡片/工具结果的可核对说明；不把模型建议当作路由依据。 */
export function routingNotes(extraction, candidates, routes, explicitGroupIds) {
  const notes = [];
  const matchedTargets = candidates.filter((c) => c.suggested).map((c) => c.groupId);
  const modelHints = (extraction.target_group_suggestions ?? []).map((item) =>
    typeof item === 'string' ? item : item?.group_hint ?? item?.groupHint ?? JSON.stringify(item));
  if (modelHints.length > 0) {
    const names = targetGroups(routes).map((g) => g.name.replace(/（[^）]*）/g, '')).join('、');
    const unmapped = modelHints.filter((hint) => !names.split('、').some((name) => name && hint.includes(name.slice(0, 6))));
    notes.push({
      type: 'info',
      text: `模型给出的目标群建议仅作参考：${modelHints.join('；')}。实际候选由本地可编辑规则计算。`,
    });
    if (unmapped.length > 0 && matchedTargets.length === 0) {
      notes.push({
        type: 'uncertain',
        text: `模型建议未映射到本地任何群，且没有规则命中：${unmapped.join('；')}。请人工选择目标群。`,
      });
    }
  }
  if (candidates.length === 0) {
    notes.push({ type: 'info', text: '没有已启用的目标群，请先在本地路由配置中添加群。' });
  } else if (matchedTargets.length === 0) {
    notes.push({ type: 'uncertain', text: '本地路由规则没有命中任何目标群，请导员手动选择并确认。' });
  }
  if (explicitGroupIds !== undefined) {
    const suggestedSet = new Set(matchedTargets);
    const explicitSet = new Set(explicitGroupIds);
    const missing = matchedTargets.filter((id) => !explicitSet.has(id));
    const extra = explicitGroupIds.filter((id) => !suggestedSet.has(id));
    if (missing.length > 0) {
      notes.push({ type: 'uncertain', code: 'explicit_override', text: `显式指定的目标群省略了规则建议的群：${missing.join('、')}，请重点核对是否漏发。` });
    }
    if (extra.length > 0) {
      notes.push({ type: 'uncertain', code: 'explicit_override', text: `显式指定包含规则未建议的群：${extra.join('、')}，请重点核对是否误发。` });
    }
  }
  return notes;
}

export function validateTargetIds(groupIds, routes) {
  if (!Array.isArray(groupIds)) throw new WorkflowError('INVALID_TARGETS', 'target_group_ids 必须是数组');
  if (new Set(groupIds).size !== groupIds.length) throw new WorkflowError('INVALID_TARGETS', 'target_group_ids 不能重复');
  return groupIds.map((id) => {
    if (typeof id !== 'string') throw new WorkflowError('INVALID_TARGETS', '目标群 id 必须是字符串');
    const group = getGroup(routes, id);
    if (!group || group.kind !== 'target') throw new WorkflowError('INVALID_TARGETS', `未知目标群：${id}`);
    return group.id;
  });
}

/** 归一化导员在私聊里写的群名/简称：全半角、大小写、空白和常见标点差异不算不同。 */
export function normalizeGroupReference(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\s\u3000]+/gu, '')
    .replace(/[【】\[\]（）()「」『』<>《》·,，。.!！?？、:：;；_\-—/\\|]+/gu, '');
}

function targetAliases(group) {
  const rawName = String(group.name ?? '');
  const aliases = new Set([normalizeGroupReference(group.id), normalizeGroupReference(rawName)]);
  for (const match of rawName.matchAll(/[（(]([^（）()]{2,50})[）)]/gu)) {
    const inner = normalizeGroupReference(match[1]);
    if (inner) aliases.add(inner);
  }
  const withoutParenthetical = normalizeGroupReference(rawName.replace(/[（(][^（）()]*[）)]/gu, ''));
  if (withoutParenthetical) aliases.add(withoutParenthetical);
  aliases.delete('');
  return [...aliases];
}

/**
 * 把导员私聊指定的群名称/简称/id 解析成当前路由中的目标群。
 * 只返回 kind=target 的已配置群；id/全名/括号内别名精确匹配优先，其次唯一子串匹配。
 * 任何未知、歧义、非目标或同一输入匹配多群都拒绝，不靠模型猜 channelId。
 */
export function resolveTargetGroupRefs(refs, routes) {
  if (!Array.isArray(refs) || refs.length === 0) throw new WorkflowError('INVALID_TARGETS', 'target_groups 必须是非空数组，明确写出要发到哪个已配置目标群');
  if (refs.length > 20) throw new WorkflowError('INVALID_TARGETS', 'target_groups 一次最多 20 个目标群');
  const targets = targetGroups(routes);
  const byId = new Map(targets.map((group) => [group.id, group]));
  const chosen = [];
  for (const [index, rawRef] of refs.entries()) {
    if (typeof rawRef !== 'string' || !rawRef.trim()) throw new WorkflowError('INVALID_TARGETS', `target_groups[${index}] 必须是非空群名或 id`);
    if (rawRef.length > 200) throw new WorkflowError('INVALID_TARGETS', `target_groups[${index}] 过长`);
    const q = normalizeGroupReference(rawRef);
    if (!q) throw new WorkflowError('INVALID_TARGETS', `target_groups[${index}] 没有可识别的群名`);
    const exact = targets.filter((group) => targetAliases(group).includes(q));
    let matches = exact;
    const looksLikeSource = routes.groups.some((group) => group.kind === 'source' && targetAliases(group).includes(q));
    const names = targets.map((group) => `${group.name}（${group.id}）`).join('；') || '无';
    if (matches.length === 0 && looksLikeSource) {
      throw new WorkflowError('TARGET_NOT_FOUND', `「${rawRef}」是来源群，只能读取通知，不能作为定向发送目标。可用目标群：${names}`);
    }
    if (matches.length === 0) {
      matches = targets.filter((group) => {
        if (group.adapter === 'mock' && !/^mock:/i.test(String(group.channelId))) return false;
        return targetAliases(group).some((alias) => alias.length >= 3 && q.length >= 3 && (alias.includes(q) || q.includes(alias)));
      });
    }
    if (matches.length === 0) {
      throw new WorkflowError('TARGET_NOT_FOUND', `未找到目标群「${rawRef}」。可用目标群：${names}`);
    }
    if (matches.length > 1) throw new WorkflowError('TARGET_AMBIGUOUS', `目标群「${rawRef}」匹配到多个群（${matches.map((group) => group.name).join('、')}），请使用更完整的名称或 id。`);
    const group = matches[0];
    if (group.adapter !== 'qq' && group.adapter !== 'mock') throw new WorkflowError('TARGET_ADAPTER_UNSUPPORTED', `目标群「${group.name}」的适配器 ${group.adapter} 不受支持。`);
    if (group.proactiveAllowed !== true) throw new WorkflowError('PROACTIVE_NOT_ALLOWED', `目标群「${group.name}」没有在本地路由中开启主动发言授权，不能定向发送。`);
    const deduped = byId.get(group.id);
    if (!chosen.some((item) => item.id === deduped.id)) chosen.push(deduped);
  }
  return chosen;
}
