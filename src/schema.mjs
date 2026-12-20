import { WorkflowError } from './errors.mjs';

const ISO_LIKE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

function bad(message) {
  throw new WorkflowError('MODEL_BAD_OUTPUT', `模型输出不符合约定：${message}`);
}

function cleanString(value, field, { max = 500, nullable = false, fallback } = {}) {
  if (value === undefined || value === null || value === '') {
    if (nullable) return null;
    if (fallback !== undefined) return fallback;
    bad(`${field} 缺失`);
  }
  if (typeof value !== 'string') bad(`${field} 必须是字符串`);
  const text = value.trim();
  if (text.length > max) bad(`${field} 过长`);
  if (!text && fallback === undefined && !nullable) bad(`${field} 为空`);
  return text || (nullable ? null : fallback ?? '');
}

function stringList(value, field, { maxItems = 30, maxLength = 500 } = {}) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) bad(`${field} 必须是数组`);
  if (value.length > maxItems) bad(`${field} 超过 ${maxItems} 项`);
  return value.map((item, index) => {
    if (typeof item !== 'string') bad(`${field}[${index}] 必须是字符串`);
    const text = item.trim();
    if (!text || text.length > maxLength) bad(`${field}[${index}] 为空或过长`);
    return text;
  });
}

function isoOrNull(value, field) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') bad(`${field} 必须是 ISO 时间字符串或 null`);
  const text = value.trim();
  if (!ISO_LIKE.test(text) || Number.isNaN(Date.parse(text))) bad(`${field} 不是可解析的 ISO 时间：${text.slice(0, 60)}`);
  return text;
}

export function normalizeExtraction(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('顶层必须是对象');
  if (value.is_notice !== true) {
    if (value.is_notice === false) return { is_notice: false };
    bad('is_notice 必须是布尔值');
  }
  const title = cleanString(value.title, 'title', { max: 200 });
  const issuer = cleanString(value.issuer, 'issuer', { max: 200, fallback: '未注明' });
  const publishedAt = isoOrNull(value.published_at, 'published_at');
  let publishedText = cleanString(value.published_text, 'published_text', { max: 300, nullable: true }) ?? '';
  if (!publishedText) publishedText = publishedAt ?? '';
  const deadlineAt = isoOrNull(value.deadline_at, 'deadline_at');
  let deadlineText = cleanString(value.deadline_text, 'deadline_text', { max: 300, nullable: true }) ?? '';
  if (!deadlineText) deadlineText = deadlineAt ?? '';
  const audiences = stringList(value.audiences, 'audiences', { maxItems: 30, maxLength: 120 });
  if (audiences.length === 0) bad('audiences 至少要有一项');
  const actions = stringList(value.actions, 'actions', { maxItems: 30, maxLength: 400 });
  if (actions.length === 0) bad('actions 至少要有一项');
  if (value.target_group_suggestions !== undefined && !Array.isArray(value.target_group_suggestions)) {
    bad('target_group_suggestions 必须是数组');
  }
  const targetGroupSuggestions = (value.target_group_suggestions ?? []).slice(0, 20).map((item, index) => {
    if (typeof item === 'string') return { group_hint: item.trim(), reason: '' };
    if (!item || typeof item !== 'object') bad(`target_group_suggestions[${index}] 无效`);
    const hint = cleanString(item.group_hint ?? item.groupHint ?? item.group_id, `target_group_suggestions[${index}].group_hint`, { max: 160 });
    const reason = cleanString(item.reason, `target_group_suggestions[${index}].reason`, { max: 300, fallback: '' });
    return { group_hint: hint, reason };
  });
  const uncertainties = stringList(value.uncertainties, 'uncertainties', { maxItems: 30, maxLength: 400 });
  if (!deadlineAt) {
    const note = '未解析出确定的截止时间（ISO），请对照原通知核对。';
    if (!uncertainties.includes(note)) uncertainties.push(note);
  }
  return {
    is_notice: true,
    title,
    issuer,
    published_at: publishedAt,
    published_text: publishedText,
    deadline_at: deadlineAt,
    deadline_text: deadlineText,
    audiences,
    actions,
    target_group_suggestions: targetGroupSuggestions,
    uncertainties,
  };
}

export function normalizeDraft(value, targets) {
  if (!value || typeof value !== 'object') bad('文案顶层必须是对象');
  let items = value.copies;
  if (!Array.isArray(items)) bad('copies 必须是数组');
  const wanted = new Set(targets.map((t) => t.groupId));
  const seen = new Set();
  const result = {};
  for (const [index, item] of items.entries()) {
    if (!item || typeof item !== 'object') bad(`copies[${index}] 无效`);
    const groupId = cleanString(item.group_id ?? item.groupId, `copies[${index}].group_id`, { max: 100 });
    if (!wanted.has(groupId)) bad(`copies 包含未请求的群 ${groupId}`);
    if (seen.has(groupId)) bad(`copies 重复包含 ${groupId}`);
    seen.add(groupId);
    const text = cleanString(item.text, `copies[${index}].text`, { max: 6000 });
    const focus = cleanString(item.focus, `copies[${index}].focus`, { max: 300, nullable: true }) ?? '';
    result[groupId] = { text, focus };
  }
  for (const id of wanted) if (!seen.has(id)) bad(`缺少群 ${id} 的文案`);
  return result;
}

/** 从模型文本里提取 JSON；允许模型误加 Markdown 代码围栏。 */
export function parseJsonResponse(text) {
  let s = String(text ?? '').trim().replace(/^\uFEFF/, '');
  if (s.startsWith('```')) {
    s = s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  }
  const first = s.indexOf('{');
  const last = s.lastIndexOf('}');
  if (first < 0 || last <= first) throw new Error('未找到 JSON 对象');
  return JSON.parse(s.slice(first, last + 1));
}
