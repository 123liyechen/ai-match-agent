import { countChars } from './copy.mjs';

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const STATUS = {
  pending_confirmation: { label: '待导员确认', cls: 'pending', desc: '尚未发送。请核对原文、抽取结果、目标群与每个群的文案；只有导员本人点击确认后才会进入发送。' },
  cancelled: { label: '已取消', cls: 'neutral', desc: '任务已取消，没有发送任何消息。' },
  sending: { label: '发送处理中', cls: 'info', desc: '确认已记录，正在逐个目标群发送。请刷新查看结果，不要重复提交确认。' },
  sent: { label: '全部发送成功', cls: 'success', desc: '导员已确认，所有目标群均返回成功。' },
  partially_sent: { label: '部分发送', cls: 'warning', desc: '部分目标群成功，其他失败或结果未知。成功的群不会重发；请查看每个群的明细后只重试明确失败的项。' },
  send_failed: { label: '发送失败', cls: 'danger', desc: '本轮没有消息发送成功。请查看每个群的错误提示；明确失败且可重试的项可以单独重试。' },
  delivery_unknown: { label: '送达结果未知', cls: 'unknown', desc: '无法确认 QQ 是否已经接收消息。为避免重复，系统不会自动重发；请先到目标群人工核实。' },
};

const ATTEMPT = {
  sent: { label: '已发送', cls: 'success' },
  failed: { label: '发送失败', cls: 'danger' },
  unknown: { label: '结果未知', cls: 'unknown' },
  sending: { label: '发送中', cls: 'info' },
};

const APPROVAL_LABEL = {
  approved: '导员确认发送',
  cancelled: '取消分发',
  edited: '保存修改并重新确认',
  retry_requested: '请求仅重试失败项',
};

function fmtTime(iso) {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return escapeHtml(iso);
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).format(date).replaceAll('/', '-');
  } catch { return escapeHtml(iso); }
}

function statusOf(status) {
  return STATUS[status] ?? { label: status, cls: 'neutral', desc: '' };
}

function modeBadge(task) {
  if (task.simulated) return '<span class="mode-badge mock"><span class="dot"></span>模拟发送 · 不连接真实 QQ</span>';
  if (task.adapterKind === 'qq') return '<span class="mode-badge real"><span class="dot"></span>真实 QQ 群发送 · 官方机器人</span>';
  if (task.adapterKind === 'mixed') return '<span class="mode-badge mixed"><span class="dot"></span>混合渠道 · 含真实 QQ 发送</span>';
  return '<span class="mode-badge real"><span class="dot"></span>发送适配器：' + escapeHtml(task.adapterKind) + '</span>';
}

function modelLabel(model) {
  if (!model) return '未知模型';
  if (model.kind === 'replay') return '离线回放模型（非实时大模型输出）';
  if (model.kind === 'dsh-llm') return `DSH 实时模型 · ${model.provider}/${model.model}`;
  if (model.kind === 'counselor-direct') return '导员本人原文（工作流不改写、不追加来源行）';
  return `${model.kind ?? '自定义'} · ${model.provider ?? ''}/${model.model ?? ''}`;
}

function noticeBanner(task, notice) {
  const messages = {
    saved: ['success', `已保存为 v${task.revision}。请重新核对并被导员再次确认；当前仍未发送。旧链接已失效。`],
    unchanged: ['info', '没有检测到目标群或文案变化，版本未改变。'],
    cancelled: ['neutral', '已取消，不会发送任何消息。'],
    confirmed: ['info', '已收到导员确认并执行发送，结果如下。'],
    retried: ['info', '已对明确失败且可重试的群执行重试；成功群和结果未知群均未重发。'],
    already: ['info', '该任务此前已处理过；本次请求没有重复发送。'],
    invalid: ['danger', '操作未完成，请查看下方提示。'],
  };
  const item = messages[notice];
  if (!item) return '';
  return `<div class="banner ${item[0]}" role="status">${escapeHtml(item[1])}</div>`;
}

function renderList(items, cls = '') {
  if (!items || items.length === 0) return '';
  return `<ul class="${cls}">${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`;
}

function renderSources(task) {
  const { source, extraction: ex, model } = task;
  const modelSuggestions = ex.target_group_suggestions ?? [];
  return `
  <section class="panel source-panel" aria-labelledby="source-title">
    <div class="section-head"><span class="step">1</span><div><h2 id="source-title">原通知与模型抽取</h2><p class="section-sub">抽取结果用于组织文案；是否发送始终由导员核对确认。</p></div></div>
    <div class="source-grid">
      <article class="source-quote">
        <div class="quote-label"><span class="quote-mark">“</span> 原通知片段 <span class="source-kind">模拟数据</span></div>
        <div class="meta-line">
          <span>来源群：${escapeHtml(source.groupName || source.groupId)}</span>
          <span>消息 ID：<code>${escapeHtml(source.msgId)}</code></span>
          ${source.sentAt ? `<span>源消息时间：${fmtTime(source.sentAt)}</span>` : ''}
        </div>
        <pre class="raw-notice">${escapeHtml(source.rawText)}</pre>
        <div class="hash-line">原文指纹 SHA-256 <code>${escapeHtml(source.sha256.slice(0, 16))}…</code></div>
      </article>
      <article class="extraction">
        <div class="extract-row title-row"><span class="label">通知标题</span><div class="value strong">${escapeHtml(ex.title)}</div></div>
        <div class="extract-pair">
          <div class="extract-row"><span class="label">发文单位</span><div class="value">${escapeHtml(ex.issuer)}</div></div>
          <div class="extract-row"><span class="label">原文发布时间</span><div class="value">${escapeHtml(ex.published_text || '未注明')}</div></div>
        </div>
        <div class="deadline-box ${ex.deadline_at ? '' : 'ambiguous'}">
          <div class="deadline-icon" aria-hidden="true">⌛</div>
          <div><span class="label">${ex.deadline_at ? '主要截止时间' : '截止时间待人工核对'}</span>
            <div class="deadline-main">${escapeHtml(ex.deadline_text || '原通知未写明')}</div>
            <div class="deadline-iso">${ex.deadline_at ? '标准化：' + escapeHtml(ex.deadline_at) : '未得到确定的 ISO 时间，不会自行猜测'}</div>
          </div>
        </div>
        <div class="extract-row"><span class="label">涉及对象</span><div class="chips">${ex.audiences.map((a) => `<span class="chip audience">${escapeHtml(a)}</span>`).join('')}</div></div>
        <div class="extract-row"><span class="label">要做的动作</span><ol class="actions">${ex.actions.map((a) => `<li>${escapeHtml(a)}</li>`).join('')}</ol></div>
        <div class="extract-row"><span class="label">模型的目标群建议 <span class="soft">仅供参考</span></span>
          ${modelSuggestions.length
            ? `<div class="suggestions">${modelSuggestions.map((s) => `<div class="suggestion"><span class="chip suggest">${escapeHtml(s.group_hint)}</span><span class="reason">${escapeHtml(s.reason || '未说明理由')}</span></div>`).join('')}</div>`
            : '<div class="value muted">模型未提出目标群建议</div>'}
        </div>
        <div class="extract-row uncertainty-row"><span class="label">不确定信息</span>
          ${ex.uncertainties.length ? renderList(ex.uncertainties, 'uncertainty-list') : '<div class="value muted">模型未标记不确定项，仍请结合原文核对。</div>'}
        </div>
        <div class="model-foot">抽取 / 文案模型：<strong>${escapeHtml(modelLabel(model))}</strong>${model.promptVersion ? ` · ${escapeHtml(model.promptVersion)}` : ''}</div>
      </article>
    </div>
  </section>`;
}

function renderRoutingNotes(task) {
  if (!task.routingNotes?.length) return '';
  return `<div class="route-notes">${task.routingNotes.map((n) => `<div class="route-note ${escapeHtml(n.type)}"><span class="note-symbol">${n.type === 'uncertain' ? '!' : 'i'}</span><span>${escapeHtml(n.text)}</span></div>`).join('')}</div>`;
}

function basisHtml(list) {
  if (!list || list.length === 0) return '<span class="muted">无规则命中；手动选择时请自行核对。</span>';
  return `<ul class="basis-list">${list.map((b) => `<li><span class="rule-tag">${b.type === 'rule' ? escapeHtml(b.ruleId) : '人工'}</span><span>${escapeHtml(b.explanation || b.ruleName)}${b.matchedTerms?.length ? `<span class="matched">命中：${b.matchedTerms.map(escapeHtml).join('、')}</span>` : ''}</span></li>`).join('')}</ul>`;
}

function renderEditableGroups(task, values) {
  const deliveryById = new Map(task.deliveries.map((d) => [d.groupId, d]));
  return `<div class="group-stack">${task.candidates.map((c, index) => {
    const d = deliveryById.get(c.groupId);
    const checked = values ? values.selected.has(c.groupId) : Boolean(d);
    const text = values ? (values.copies[c.groupId] ?? '') : (d?.text ?? '');
    const chars = countChars(text);
    const basis = d?.basis ?? (c.reasons.length ? c.reasons : []);
    const origin = d?.copyOrigin === 'model' ? '模型生成' : d?.copyOrigin === 'manual' ? '人工改写' : d?.copyOrigin === 'counselor-original' ? '导员原文' : '';
    const inputId = `pick_${index}`;
    return `
    <article class="group-card ${checked ? 'picked' : 'unpicked'}" data-group="${escapeHtml(c.groupId)}">
      <div class="group-top">
        <label class="check-wrap" for="${inputId}">
          <input type="checkbox" id="${inputId}" name="target" value="${escapeHtml(c.groupId)}" ${checked ? 'checked' : ''}>
          <span class="fake-check" aria-hidden="true"></span>
          <span class="group-name">${escapeHtml(c.name)}</span>
        </label>
        <div class="group-badges">
          <span class="soft-badge">${c.adapter === 'mock' ? '模拟渠道' : escapeHtml(c.adapter)}</span>
          <span class="soft-badge">上限 ${c.maxChars} 字</span>
          ${d ? `<span class="soft-badge origin">${escapeHtml(origin)}</span>` : '<span class="soft-badge unpicked-badge">未选：不会发送</span>'}
        </div>
      </div>
      <div class="group-meta"><span>目标群 ID：<code>${escapeHtml(c.groupId)}</code></span><span>渠道：<code>${escapeHtml(c.channelId)}</code></span></div>
      ${c.proactiveAllowed === false ? '<div class="inline-warning">该群未开启“允许机器人主动发言”。发送前会被系统拦截并显示失败原因，不会调用发送接口。</div>' : ''}
      <div class="basis-row"><span class="basis-label">路由依据</span>${basisHtml(basis)}</div>
      <label class="sr-only" for="copy_${index}">${escapeHtml(c.name)} 的发送文案</label>
      <textarea id="copy_${index}" class="copy-input" name="copy_${escapeHtml(c.groupId)}" rows="10" spellcheck="false" placeholder="${checked ? '' : '勾选此群后，请在这里填写该群的独立文案；未勾选的群不会发送。'}">${escapeHtml(text)}</textarea>
      <div class="copy-foot">
        <span>${text ? `当前已填写 <strong>${chars}</strong> / ${c.maxChars} 字（${task.taskKind === 'counselor-direct' ? '导员定向原文，不追加来源行' : '含自动保留的来源行'}）` : '尚未填写文案'}</span>
        <span class="style-hint" title="${escapeHtml(c.styleHint || '')}">群风格：${escapeHtml(c.styleHint || '未设置')}</span>
      </div>
    </article>`;
  }).join('')}</div>`;
}

function renderReadonlyGroups(task) {
  if (task.deliveries.length === 0) return '<div class="empty-card">该任务没有选择目标群，未发送。</div>';
  return `<div class="result-stack">${task.deliveries.map((d) => {
    const a = d.latest;
    let resultBadge;
    let resultBody = '';
    if (!a) {
      resultBadge = task.status === 'cancelled'
        ? '<span class="pill neutral">未发送 · 已取消</span>'
        : '<span class="pill neutral">尚未尝试发送</span>';
      resultBody = task.status === 'cancelled'
        ? '<div class="muted small">任务取消后没有调用发送适配器。</div>'
        : '<div class="inline-warning">该群尚未开始发送。发送进程若曾中断，导员可在下方对未尝试的群显式重试。</div>';
    } else {
      const st = ATTEMPT[a.status] ?? { label: a.status, cls: 'neutral' };
      resultBadge = `<span class="pill ${st.cls}">${escapeHtml(st.label)}${a.adapter === 'mock' && a.status === 'sent' ? ' · 模拟' : ''}</span>`;
      if (a.status === 'sent') {
        resultBody = `<div class="receipt-grid">
          <div><span class="label">发送 msg_id</span><code class="msg-id">${escapeHtml(a.msgId)}</code></div>
          <div><span class="label">发送时间</span><span>${fmtTime(a.sentAt)}</span></div>
          <div><span class="label">操作人</span><span>${escapeHtml(a.operator)}</span></div>
          <div><span class="label">目标群</span><span>${escapeHtml(d.name)} · <code>${escapeHtml(a.channelId)}</code></span></div>
          <div><span class="label">尝试次数</span><span>第 ${a.attempt} 次尝试</span></div>
          <div><span class="label">批准版本</span><span>v${a.revision} · ${escapeHtml(a.approvedBy)}</span></div>
        </div>`;
      } else if (a.status === 'failed') {
        resultBody = `<div class="error-box"><div class="error-code">${escapeHtml(a.errorCode)} · 第 ${a.attempt} 次尝试</div><div>${escapeHtml(a.errorMessage)}</div><div class="error-hint">${escapeHtml(a.errorHint)}</div>${a.retryable ? '<div class="retry-hint">已明确失败，可安全重试（只会重试失败项）。</div>' : '<div class="retry-hint stop">不可直接重试；请先修复权限、长度或配置问题。</div>'}</div>`;
      } else if (a.status === 'unknown') {
        resultBody = `<div class="unknown-box"><div class="error-code">${escapeHtml(a.errorCode)} · 第 ${a.attempt} 次尝试</div><div>${escapeHtml(a.errorMessage)}</div><div class="error-hint">${escapeHtml(a.errorHint)}</div><div class="retry-hint stop">防重复：系统不会自动或手动重发该群，请先人工核实。</div></div>`;
      } else {
        resultBody = `<div class="muted small">正在发送或等待结果，请稍后刷新。</div>`;
      }
    }
    return `<article class="result-card">
      <div class="result-head"><div><h3>${escapeHtml(d.name)}</h3><div class="group-meta"><span>目标群 ID：<code>${escapeHtml(d.groupId)}</code></span><span>渠道：<code>${escapeHtml(d.channelId)}</code></span></div></div>${resultBadge}</div>
      ${resultBody}
      <details class="copy-details" ${a?.status === 'sent' ? '' : 'open'}><summary>已批准 / 待发送的完整文案 <span>${d.chars} 字</span></summary><pre class="sent-copy">${escapeHtml(d.text)}</pre></details>
    </article>`;
  }).join('')}</div>`;
}

function renderApprovals(task) {
  if (!task.approvals.length) return '';
  return `<section class="panel audit-panel"><div class="section-head compact"><span class="step">✓</span><div><h2>操作留痕</h2><p class="section-sub">确认、取消、修订与重试均记录版本、操作人和本地时间。</p></div></div>
    <ol class="timeline">${task.approvals.map((a) => `<li><span class="timeline-dot ${escapeHtml(a.action)}"></span><div><div class="timeline-title">${escapeHtml(APPROVAL_LABEL[a.action] ?? a.action)} <span class="rev">v${a.revision}</span></div><div class="timeline-meta">${fmtTime(a.at)} · ${escapeHtml(a.actor)} · ${a.source === 'review-ui' ? '本地确认卡片' : '智能体工具'}</div>${a.detail?.groups?.length ? `<div class="timeline-detail">目标群：${a.detail.groups.map(escapeHtml).join('、')}</div>` : ''}</div></li>`).join('')}</ol>
  </section>`;
}

function pageShell({ title, body, subtitle = '', brand = {} }) {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(title)}</title>
<style>${STYLE}
.mode-badge.mixed{background:#ffe6bf;color:#6e430d;border-color:#efd09a}.real-note{margin-top:12px;background:rgba(255,225,214,.16);border:1px solid rgba(255,190,171,.42);color:#fff0ea;padding:8px 12px;border-radius:9px;font-size:13px;position:relative;z-index:1}
</style>
</head>
<body>
<header class="topbar"><div class="topbar-inner"><div class="brand"><span class="brand-mark" aria-hidden="true"><svg width="24" height="24" viewBox="0 0 24 24" fill="none"><path d="M5 4.5h10.5L19 8v11.5H5V4.5Z" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"/><path d="M8 11h8M8 14.5h5.5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="18" cy="6" r="3.2" fill="#e5a04b" stroke="#0b4f4a" stroke-width="1.6"/></svg></span><div><div class="brand-name">${escapeHtml(brand.name ?? '辅导员工作流')}</div><div class="brand-sub">${escapeHtml(brand.sub ?? '通知与群消息分发 · 本地确认台')}</div></div></div><div class="local-pill"><span class="dot"></span>仅本机访问 · 127.0.0.1</div></div></header>
<main class="page">${body}${subtitle}</main>
<footer class="footer"><span>辅导员工作流智能体 · 第一版垂直切片</span><span>所有发送先经导员确认 · 本页面含访问令牌，请勿转发链接</span></footer>
</body></html>`;
}

export function renderHome({ mode = 'demo', pendingCount = 0, recent = [], dshUrl = 'http://127.0.0.1:3080', bindingUrl = null } = {}) {
  const modeBadge = mode === 'real'
    ? '<span class="hmode real"><span class="dot"></span>真实 QQ 模式 · 官方机器人</span>'
    : mode === 'mixed'
      ? '<span class="hmode mixed"><span class="dot"></span>混合模式 · 含真实 QQ 发送</span>'
      : '<span class="hmode demo"><span class="dot"></span>演示模式 · 本地模拟，不连接真实 QQ</span>';
  const pendingList = recent.filter((t) => t.status === 'pending_confirmation');
  const pendingHtml = pendingList.length === 0
    ? '<div class="home-pending-empty">当前没有待导员确认的任务。</div>'
    : `<ul class="home-tasks compact">${pendingList.map((t) => `<li class="home-task"><span class="home-task-status pending">待确认</span><div class="home-task-main"><div class="home-task-title">${escapeHtml(t.title)}</div><div class="home-task-meta">${fmtTime(t.createdAt)}${t.simulated ? ' · 模拟' : ''}</div></div></li>`).join('')}</ul>`;
  const recentHtml = recent.length === 0
    ? '<div class="home-empty">还没有任务。通过上级 QQ 群转发通知、或在 DSH 对话中提交通知后，任务会出现在这里。</div>'
    : `<ul class="home-tasks">${recent.map((t) => {
        const st = statusOf(t.status);
        const deadline = t.deadlineText ? `<span class="home-deadline">截止 ${escapeHtml(t.deadlineText)}</span>` : '';
        return `<li class="home-task"><span class="home-task-status ${st.cls}">${escapeHtml(st.label)}</span><div class="home-task-main"><div class="home-task-title">${escapeHtml(t.title)}</div><div class="home-task-meta">${fmtTime(t.createdAt)}${t.simulated ? ' · 模拟' : ''}${deadline ? ` · ${deadline}` : ''}</div></div></li>`;
      }).join('')}</ul>`;
  const body = `<style>${HOME_STYLE}</style>
  <section class="home-hero">
    <div class="home-eyebrow">AI MATCH AGENT</div>
    <h1>辅导员工作流智能体</h1>
    <p class="home-value">把上级群通知，变成经导员确认、发到正确目标群、可追溯的任务。</p>
    <div class="home-badges">${modeBadge}</div>
  </section>
  <section class="home-grid">
    <div class="home-card">
      <h2>开始使用</h2>
      <div class="home-actions">
        <a class="home-btn primary" href="${escapeHtml(dshUrl)}">进入 Agent 对话 →</a>
        ${bindingUrl ? `<a class="home-btn" href="${escapeHtml(bindingUrl)}">绑定群聊</a>` : ''}
        <a class="home-btn" href="${escapeHtml(dshUrl)}">提交上级通知</a>
        <a class="home-btn" href="#pending">查看待确认</a>
        <a class="home-btn" href="#recent">查看最近任务</a>
      </div>
      <div class="home-note">「进入 Agent 对话」打开 DSH 的 Web 界面；DSH 首次在浏览器中打开时需要终端里显示的 token（启动时已打印）。提交通知在 DSH 对话中完成，通知会先形成待确认卡片，只有导员本人确认后才发送。</div>
    </div>
    <div class="home-card" id="pending">
      <h2>当前状态</h2>
      <div class="home-pending-count">待确认 <strong>${pendingCount}</strong> 个</div>
      ${pendingHtml}
      <div class="home-note">离线演示（不连 QQ、不调真实模型）：在仓库目录运行 <code>node scripts\\demo.mjs</code></div>
    </div>
  </section>
  <section class="home-card home-recent" id="recent">
    <h2>最近任务（只读）</h2>
    ${recentHtml}
  </section>`;
  return pageShell({
    title: 'AI Match Agent · 辅导员工作流智能体',
    body,
    brand: { name: 'AI Match Agent', sub: '辅导员工作流智能体 · 本地首页' },
  });
}

/** 自家网页的首次配置向导：只生成短时绑定码和显示已落盘进度，不发送任何消息。 */
export function renderBindPage({ csrfToken, scriptNonce }) {
  const body = `<style>
.bind-wrap{max-width:1000px;margin:24px auto 0;padding:0 24px;color:#123e39}.bind-hero h1{font-size:clamp(28px,4vw,40px);margin:4px 0 8px}.bind-eyebrow{font-family:var(--mono);font-size:12px;letter-spacing:2px;color:#2e7e71}.bind-lead{color:#48645d;line-height:1.8;margin:0}.bind-panel{margin-top:18px;background:#fff;border:1px solid var(--line);border-radius:18px;padding:22px 24px;box-shadow:var(--shadow)}.bind-panel h2{font-size:17px;margin:0 0 12px}.bind-btn{font:inherit;font-size:13.5px;font-weight:650;cursor:pointer;border-radius:10px;padding:9px 16px;border:1px solid #a7d2c5;background:#e9f4f0;color:#0d5c54}.bind-btn.primary{background:linear-gradient(180deg,#158174,#0b655d);border-color:transparent;color:#fff}.bind-btn:disabled{opacity:.55;cursor:wait}.bind-actions{display:flex;gap:10px;flex-wrap:wrap;margin-top:14px}.bind-code{font-family:ui-monospace,Consolas,monospace;font-size:34px;font-weight:750;letter-spacing:7px;color:#0b5f56;background:#e6f4ef;border:1px dashed #79b9aa;border-radius:14px;padding:12px 18px;display:inline-block;user-select:all}.bind-timer{color:#8b5b16;font-weight:650;margin:7px 0 2px}.bind-hint{font-size:13px;color:#596e68;line-height:1.75;margin:9px 0}.bind-cmd{background:#f3f8f5;border:1px solid #d5e6dd;border-radius:10px;padding:10px 12px;margin:8px 0;font-size:13px;line-height:1.7}.bind-cmd code{font-family:ui-monospace,Consolas,monospace;font-weight:650;color:#0b534e;white-space:pre-wrap;overflow-wrap:anywhere;user-select:all}.bind-groups{display:grid;gap:8px;margin:10px 0}.bind-group{display:flex;align-items:center;gap:9px;flex-wrap:wrap;padding:9px 12px;border:1px solid #cfe3da;border-radius:10px;background:#f8fbfa;font-size:13px}.bind-tag{font-size:11.5px;font-weight:700;border-radius:99px;padding:3px 9px;background:#d9f4eb;color:#0a5d45}.bind-tag.target{background:#fff0d7;color:#76500f}.bind-empty{font-size:13px;color:#667a74}.bind-ready{font-size:13px;font-weight:650;color:#0a5d45;margin-top:10px}.bind-msg{font-size:13px;line-height:1.65;border-radius:9px;padding:9px 12px;margin-top:12px;background:#f0f5f3;color:#38534b}.bind-msg.error{background:#fff0ea;color:#943d27}.bind-msg.ok{background:#e6f5ee;color:#0a5d45}[hidden]{display:none!important}
</style>
<div class="bind-wrap" id="bindApp" data-csrf="${escapeHtml(csrfToken)}">
  <section class="bind-hero"><div class="bind-eyebrow">AI MATCH AGENT · 首次配置</div><h1>绑定群聊</h1><p class="bind-lead">在电脑上生成一个短时绑定码，再由授权导员本人在各个 QQ 群里 @新机器人 发送指令。后台只认官方消息里的真实群身份和您的授权身份，不调用模型猜路由。</p></section>
  <section class="bind-panel">
    <h2>1. 生成本次绑定码</h2>
    <p class="bind-hint" id="bindHint">点击后生成 10 分钟有效的绑定码。同一个码可连续绑定多个上级来源群和多个下级目标群。</p>
    <div id="bindCodeBox" hidden><div class="bind-code" id="bindCode"></div><div class="bind-timer" id="bindTimer"></div></div>
    <div class="bind-actions"><button class="bind-btn primary" id="bindStart" type="button">生成绑定码</button><button class="bind-btn" id="bindRotate" type="button" hidden>重新生成绑定码</button><button class="bind-btn" id="bindEnd" type="button" hidden>结束本次绑定</button></div>
    <div class="bind-msg" id="bindMsg" role="status" hidden></div>
  </section>
  <section class="bind-panel" id="bindGuide" hidden>
    <h2>2. 在对应 QQ 群里发送指令</h2>
    <p class="bind-hint">必须由扫描绑定的授权导员本人账号发送，并真实 @新机器人。每条指令只在它所描述的那个群里发送：群身份取消息实际所在的群，不是文字里写的名称。来源群可以有多个；目标受众只能是下面三种，每种可绑定多个群。</p>
    <div class="bind-cmd">① 在<b>上级来源群</b>（例如「上级群1」）：<br><code id="bindCmdSource"></code></div>
    <div class="bind-cmd">② 在<b>本科生目标群</b>（例如「2025级本科生群」）：<br><code id="bindCmdUndergrad"></code></div>
    <div class="bind-cmd">③ 在<b>研究生目标群</b>（例如「2025级研究生群」）：<br><code id="bindCmdGrad"></code></div>
    <div class="bind-cmd">④ 在<b>班长目标群</b>（例如「本科生班长群」）：<br><code id="bindCmdCadres"></code></div>
    <p class="bind-hint">「上级群1」「2025级本科生群」等只是示例群名称，可换成你群里实际使用的名称（1–40 字符、不能与已绑定群重名）。有多个上级群时，在每个群里分别发送 ① 并把末尾名称改成该群名称。绑定后来源群保持静默是设计预期；不需要在群里回复任何内容，也不会在群里刷绑定结果。</p>
  </section>
  <section class="bind-panel">
    <h2>3. 绑定进度</h2>
    <div class="bind-groups" id="bindGroups"><div class="bind-empty">尚未绑定任何 QQ 群。</div></div>
    <div class="bind-ready" id="bindReady"></div>
    <noscript><div class="bind-msg error">此页面需要启用 JavaScript 才能生成绑定码和刷新进度。</div></noscript>
  </section>
</div>
<script nonce="${escapeHtml(scriptNonce)}">
(function () {
  'use strict';
  var csrf = document.getElementById('bindApp').getAttribute('data-csrf');
  function el(id) { return document.getElementById(id); }
  var reasons = {
    invalid_command: '指令格式不正确，请对照页面示例。', invalid_audience: '受众只能是 本科生、研究生、班长。',
    invalid_name: '群名称须为 1–40 个字符且不能含特殊控制字符。', no_active_binding: '当前没有有效的绑定码，请先点击生成。',
    expired: '绑定码已过期，请点击重新生成。', invalid_code: '绑定码不正确。',
    unauthorized_sender: '只有扫描绑定的授权导员本人可以执行绑定，这条指令没有生效。',
    invalid_group_identity: '无法确认当前群身份。', rate_limited: '错误尝试次数过多，请稍后再试。',
    group_already_bound: '这个群已经绑定为其他角色，不能重复或改作他用。',
    name_conflict: '该群名称已被另一个群使用，请换一个容易区分的名称。',
    routes_unreadable: '现有路由配置无法读取，未修改。', routes_invalid: '现有路由配置校验失败，未修改。',
    routes_write_failed: '写入路由配置失败，原配置未改。', id_conflict: '群标识冲突，请重试。', internal_error: '绑定失败，原配置未改。'
  };
  var state = null;
  var busy = false;
  var messageKind = '';
  function say(text, kind) { var box = el('bindMsg'); box.hidden = !text; box.textContent = text || ''; box.className = 'bind-msg' + (kind ? ' ' + kind : ''); }
  function audienceLabel(key) { var found = (state && state.audiences || []).filter(function (a) { return a.key === key; })[0]; return found ? found.label : key; }
  function timeText(seconds) { var s = Math.max(0, Math.floor(seconds)); return Math.floor(s / 60) + ':' + ('0' + (s % 60)).slice(-2); }
  function setBusy(value) { busy = value; ['bindStart', 'bindRotate', 'bindEnd'].forEach(function (id) { el(id).disabled = value; }); }
  async function api(path, options) {
    var response = await fetch(path, Object.assign({ credentials: 'same-origin', headers: { 'Accept': 'application/json' } }, options || {}));
    var data = {}; try { data = await response.json(); } catch (e) { }
    if (!response.ok) { throw new Error(data.error || ('请求失败（HTTP ' + response.status + '）')); }
    return data;
  }
  function render(s) {
    state = s;
    el('bindCodeBox').hidden = !s.active;
    el('bindGuide').hidden = !s.active;
    el('bindStart').hidden = s.active;
    el('bindRotate').hidden = !s.active;
    el('bindEnd').hidden = !s.active;
    if (s.active) {
      el('bindCode').textContent = s.code;
      el('bindRotate').textContent = '重新生成绑定码（旧码立即失效）';
      el('bindCmdSource').textContent = '绑定路由 ' + s.code + ' 来源 上级群1';
      el('bindCmdUndergrad').textContent = '绑定路由 ' + s.code + ' 目标 本科生 2025级本科生群';
      el('bindCmdGrad').textContent = '绑定路由 ' + s.code + ' 目标 研究生 2025级研究生群';
      el('bindCmdCadres').textContent = '绑定路由 ' + s.code + ' 目标 班长 本科生班长群';
      el('bindHint').textContent = '绑定码只在本机内存保存，过期、重新生成或点击结束后失效；已成功写入的路由不会因此丢失。';
    } else if (s.expired) {
      el('bindHint').textContent = '绑定码已过期并失效。已写入的路由仍保留；需要继续绑定其他群时请重新生成。';
      if (messageKind !== 'ok') { say('绑定码已过期，请重新生成。', 'error'); messageKind = 'error'; }
    } else if (s.groups.length > 0) {
      el('bindHint').textContent = '当前没有进行中的绑定码。可以继续生成新码来添加更多群聊；已有路由不受影响。';
    } else {
      el('bindHint').textContent = '点击后生成 10 分钟有效的绑定码。同一个码可连续绑定多个上级来源群和多个下级目标群。';
    }
    var box = el('bindGroups'); box.textContent = '';
    if (!s.groups.length) { var empty = document.createElement('div'); empty.className = 'bind-empty'; empty.textContent = '尚未绑定任何 QQ 群。'; box.appendChild(empty); }
    s.groups.forEach(function (g) {
      var row = document.createElement('div'); row.className = 'bind-group';
      var tag = document.createElement('span'); tag.className = 'bind-tag' + (g.kind === 'target' ? ' target' : ''); tag.textContent = g.kind === 'source' ? '上级来源群' : ('目标 · ' + (g.audienceLabel || '未分类'));
      var name = document.createElement('strong'); name.textContent = g.name;
      row.appendChild(tag); row.appendChild(name); if (g.kind === 'source') { var tip = document.createElement('span'); tip.textContent = '只接收通知，不会向外发送'; row.appendChild(tip); } box.appendChild(row);
    });
    el('bindReady').textContent = s.routesReady ? '✓ 路由已生效：现在可以从上级来源群发送真实通知，由导员本人在私聊或确认页确认后发往下级目标群。' : (s.routesError ? '现有路由文件无效，绑定写入前会报错，不会覆盖。' : '至少绑定 1 个上级来源群和 1 个下级目标群后，真实路由才会生效。');
    if (s.lastResult) {
      var r = s.lastResult;
      if (r.outcome === 'bound') { messageKind = 'ok'; say('已保存并生效：' + (r.role === 'source' ? '上级来源群' : (audienceLabel(r.audience) + '目标群')) + '「' + r.name + '」。', 'ok'); }
      else if (r.outcome === 'already_bound') { messageKind = 'ok'; say('「' + r.name + '」此前已绑定，无需重复操作。', 'ok'); }
      else { messageKind = 'error'; say((r.reason === 'expired' ? '' : '未绑定：') + (reasons[r.reason] || '绑定未完成。'), 'error'); }
    }
    tick();
  }
  function tick() {
    if (!state || !state.active) { return; }
    var left = Math.max(0, Math.ceil((Date.parse(state.expiresAt) - Date.now()) / 1000));
    el('bindTimer').textContent = left > 0 ? ('剩余有效时间 ' + timeText(left)) : '绑定码已过期，正在刷新状态……';
  }
  async function refresh(showError) {
    if (busy) { return; }
    try { render(await api('/bind/status')); }
    catch (e) { if (showError) { say('无法读取绑定状态：' + e.message + '。请刷新页面重试。', 'error'); } }
  }
  async function action(path, okText) {
    if (busy) { return; }
    setBusy(true);
    try {
      var body = new URLSearchParams(); body.set('csrf', csrf);
      var next = await api(path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: body.toString() });
      render(next); if (okText) { messageKind = ''; say(okText, ''); }
    } catch (e) { messageKind = 'error'; say('操作失败：' + e.message, 'error'); }
    finally { setBusy(false); }
  }
  el('bindStart').addEventListener('click', function () { action('/bind/start', '新的绑定码已生成，请在 10 分钟内按下方指令操作。'); });
  el('bindRotate').addEventListener('click', function () { action('/bind/start', '已重新生成，旧绑定码立即失效，请使用新的码。'); });
  el('bindEnd').addEventListener('click', function () { action('/bind/cancel', '本次绑定已结束。已保存的路由保留，可随时生成新码继续添加群聊。'); });
  refresh(true);
  setInterval(function () { tick(); refresh(false); }, 1500);
}());
</script>`;
  return pageShell({
    title: '绑定群聊 · AI Match Agent',
    body,
    brand: { name: 'AI Match Agent', sub: '辅导员工作流智能体 · 绑定群聊' },
  });
}

const HOME_STYLE = `
.home-hero{max-width:1120px;margin:26px auto 0;padding:0 24px}.home-hero h1{font-size:clamp(28px,4vw,42px);color:#123e39;margin:6px 0 10px;font-weight:780;letter-spacing:.3px}.home-eyebrow{font-family:var(--mono);font-size:12px;letter-spacing:3px;color:#2e7e71;font-weight:750}.home-value{color:#4d6861;font-size:16px;max-width:720px;margin:0 0 16px}.home-badges{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:8px}.hmode{display:inline-flex;align-items:center;gap:7px;font-size:12.5px;font-weight:650;padding:6px 13px;border-radius:99px;border:1px solid}.hmode .dot{width:8px;height:8px;border-radius:50%;background:currentColor}.hmode.demo{background:#fff2df;color:#7a4d10;border-color:#f0d3a0}.hmode.real{background:#d9f4eb;color:#0a5d45;border-color:#a8d9c9}.hmode.mixed{background:#ffe6bf;color:#6e430d;border-color:#efd09a}.home-grid{max-width:1120px;margin:22px auto 0;padding:0 24px;display:grid;grid-template-columns:1fr 1fr;gap:18px}.home-card{background:var(--paper);border:1px solid var(--line);border-radius:20px;padding:24px 26px;box-shadow:var(--shadow)}.home-card h2{font-size:17px;margin-bottom:14px}.home-actions{display:flex;flex-direction:column;gap:9px;align-items:flex-start}.home-btn{display:inline-block;text-decoration:none;font-size:13.5px;font-weight:650;border-radius:10px;padding:9px 15px;border:1px solid #badbd0;background:#e9f4f0;color:#0d5c54}.home-btn:hover{border-color:#52a895}.home-btn.primary{background:linear-gradient(180deg,#158174,#0b655d);color:#fff;border-color:transparent;box-shadow:0 5px 12px rgba(14,98,91,.2)}.home-note{font-size:12px;color:var(--muted);margin-top:14px;line-height:1.7}.home-note code{font-size:11px}.home-pending-count{font-size:15px;margin-bottom:10px}.home-pending-count strong{font-size:26px;color:var(--amber);margin:0 2px}.home-pending-empty{font-size:13px;color:var(--muted)}.home-recent{margin:18px auto 0;max-width:1120px}.home-tasks{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}.home-tasks.compact{gap:7px}.home-task{display:flex;align-items:flex-start;gap:12px;border:1px solid var(--line);border-radius:12px;padding:12px 14px;background:#fff}.home-task-status{flex:none;font-size:11px;font-weight:700;border-radius:99px;padding:3px 9px;white-space:nowrap;background:#edf1ed;color:#657570;border:1px solid #d8e0da}.home-task-status.pending{background:var(--amber-soft);color:#8a5a12;border-color:#f2d4a7}.home-task-status.success{background:var(--green-soft);color:#0f6f50;border-color:#b5dfcb}.home-task-status.danger{background:var(--red-soft);color:#9d3030;border-color:#efc2bc}.home-task-status.warning{background:#fff4df;color:#845818;border-color:#f2dbad}.home-task-status.unknown{background:#efeafd;color:#5e4e91;border-color:#d4c8ef}.home-task-status.info{background:#e5f1f8;color:#296580;border-color:#bfd8e6}.home-task-main{min-width:0}.home-task-title{font-size:14px;font-weight:650;overflow-wrap:anywhere}.home-task-meta{font-size:11.5px;color:var(--muted);margin-top:2px}.home-deadline{color:#7c4709}.home-empty{padding:22px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:12px;font-size:13.5px}
@media(max-width:760px){.home-grid{grid-template-columns:1fr}.home-hero h1{font-size:28px}}
`;

export function renderErrorPage(message, status = 400) {
  return pageShell({
    title: `无法打开确认卡片 · ${status}`,
    body: `<section class="error-page"><div class="error-symbol">!</div><h1>无法打开这张确认卡片</h1><p>${escapeHtml(message)}</p><p class="muted">请回到 DSH 对话，让智能体重新生成确认链接。本页面没有执行任何发送操作。</p></section>`,
  });
}

export function renderTaskPage(task, token, { notice = null, error = null, values = null } = {}) {
  const isPending = task.status === 'pending_confirmation';
  const meta = statusOf(task.status);
  const selectedCount = values ? values.selected.size : task.deliveries.length;
  const hero = `
  <section class="hero ${meta.cls}">
    <div class="hero-top">
      <div class="status-line"><span class="status-dot"></span><span class="status-text">${escapeHtml(meta.label)}</span></div>
      <div class="hero-badges">${modeBadge(task)}<span class="revision-chip">修订 v${task.revision}</span></div>
    </div>
    <h1>${escapeHtml(task.extraction.title)}</h1>
    <p class="hero-desc">${escapeHtml(meta.desc)}</p>
    <div class="hero-meta"><span>任务 <code>${escapeHtml(task.id)}</code></span><span>创建 ${fmtTime(task.createdAt)}</span><span>${isPending ? `当前选择 ${selectedCount} 个目标群` : `共 ${task.deliveries.length} 个目标群`}</span>${task.approvedAt ? `<span>导员确认 ${fmtTime(task.approvedAt)} · ${escapeHtml(task.approvedBy || '')}</span>` : ''}</div>
    ${task.simulated ? '<div class="sim-note"><strong>模拟演示：</strong>此任务只使用 mock 适配器与假群 / 假 msg_id，不会向任何真实 QQ 群发送消息。</div>' : '<div class="real-note"><strong>真实发送：</strong>确认后将通过 QQ 官方机器人接口，向下方选中的真实目标群发送。确认前不会发出任何真实消息；确认后不可撤回。</div>'}
  </section>`;
  const errorHtml = error ? `<div class="banner danger" role="alert"><strong>操作未完成：</strong>${escapeHtml(error)}</div>` : '';
  const noticeHtml = noticeBanner(task, notice);
  let groupsSection;
  let actionBar = '';
  if (isPending) {
    groupsSection = `<section class="panel routing-panel" aria-labelledby="route-title">
      <div class="section-head"><span class="step">2</span><div><h2 id="route-title">目标群与分群文案</h2><p class="section-sub">勾选要发送的群，可直接改写文案。每个群版本应体现自己的称呼、语气和重点。</p></div></div>
      ${renderRoutingNotes(task)}
      <form method="post" action="/r/${escapeHtml(token)}/action" id="review-form" autocomplete="off">
        <input type="hidden" name="revision" value="${task.revision}">
        ${renderEditableGroups(task, values)}
        <div class="action-bar">
          <div class="action-hint"><strong>最后一步由你决定。</strong><br>保存修改只会生成新修订并重新等待确认；只有点击“确认并发送”才会发送当前已保存版本。</div>
          <div class="action-buttons">
            <button class="btn ghost danger-text" type="submit" name="action" value="cancel" formnovalidate>取消分发</button>
            <button class="btn secondary" type="submit" name="action" value="save">保存修改并重新确认</button>
            <button class="btn primary" type="submit" name="action" value="confirm">确认无误，发送至所选群 →</button>
          </div>
        </div>
      </form>
    </section>`;
  } else {
    groupsSection = `<section class="panel routing-panel" aria-labelledby="route-title">
      <div class="section-head"><span class="step">2</span><div><h2 id="route-title">路由依据与发送结果</h2><p class="section-sub">以下内容来自导员确认或取消时锁定的版本快照，可由版本、msg_id 与发送日志回溯。</p></div></div>
      ${renderRoutingNotes(task)}
      ${renderReadonlyGroups(task)}
      ${task.retryAvailable ? `<form method="post" action="/r/${escapeHtml(token)}/action" class="retry-form"><input type="hidden" name="revision" value="${task.revision}"><div class="retry-copy"><strong>可以安全恢复</strong><br>仅对明确失败且可重试的群再次发送；已成功、正在发送和结果未知的群都不会重发。</div><button class="btn secondary" type="submit" name="action" value="retry">仅重试失败项 ↻</button></form>` : ''}
    </section>`;
  }
  const decisionLabel = isPending ? '待你确认' : task.status === 'cancelled' ? '未批准' : '已批准';
  const body = `${hero}${errorHtml}${noticeHtml}
  ${renderSources(task)}
  ${groupsSection}
  ${isPending ? '<div class="pending-footnote">在导员点击确认之前，系统不会调用发送适配器。文案末尾的来源行会随消息一并保留。</div>' : ''}
  ${renderApprovals(task)}`;
  return pageShell({ title: `${meta.label} · ${task.extraction.title}`, body: '' }) .replace('<main class="page"></main>', `<main class="page">${body}</main>`);
}

const STYLE = `
:root{--ink:#17332f;--muted:#667b77;--line:#d8e3e0;--paper:#fffdf9;--bg:#f2f5ef;--teal:#0e625b;--teal-dark:#0a4d48;--teal-soft:#e4f2ef;--amber:#b86b16;--amber-soft:#fff2df;--red:#b83a3a;--red-soft:#fdeceb;--green:#16805c;--green-soft:#e5f5ec;--shadow:0 10px 35px rgba(23,51,47,.075);--mono:ui-monospace,"Cascadia Code","SFMono-Regular",Consolas,monospace}
*{box-sizing:border-box}html{scroll-behavior:smooth}body{margin:0;color:var(--ink);font-family:"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;background:radial-gradient(circle at 8% 0%,#dcefe8 0,transparent 28%),radial-gradient(circle at 100% 10%,#f8e9cf 0,transparent 26%),var(--bg);line-height:1.65;font-size:15px}code{font-family:var(--mono);font-size:.9em;background:#eff3ef;border-radius:5px;padding:1px 5px;word-break:break-all}h1,h2,h3,p{margin-top:0}h2{font-size:19px;line-height:1.4;margin-bottom:3px;letter-spacing:.2px}h3{font-size:16px;margin-bottom:5px}.topbar{background:#0d5751;color:#fff;box-shadow:0 2px 12px rgba(11,74,68,.2)}.topbar-inner{max-width:1120px;margin:auto;padding:15px 26px;display:flex;align-items:center;justify-content:space-between;gap:16px}.brand{display:flex;align-items:center;gap:11px}.brand-mark{display:grid;place-items:center;width:42px;height:42px;border-radius:12px;background:#fff1d7;color:#0b4f4a;box-shadow:inset 0 0 0 2px rgba(11,79,74,.14)}.brand-name{font-weight:750;font-size:17px;letter-spacing:.5px}.brand-sub{font-size:12px;opacity:.76;letter-spacing:.3px}.local-pill{font-size:12px;display:flex;align-items:center;gap:6px;background:rgba(255,255,255,.1);border:1px solid rgba(255,255,255,.18);padding:5px 11px;border-radius:99px;white-space:nowrap}.dot{width:7px;height:7px;border-radius:50%;background:currentColor;display:inline-block}.local-pill .dot{background:#83e2bb}.page{max-width:1120px;margin:24px auto 44px;padding:0 24px}.hero{position:relative;background:linear-gradient(135deg,#124a46 0%,#176c63 58%,#1d7a6e 100%);color:#fff;border-radius:24px;padding:28px 32px 25px;box-shadow:0 16px 36px rgba(14,79,72,.19);overflow:hidden}.hero:after{content:"";position:absolute;right:-64px;top:-86px;width:270px;height:270px;border-radius:50%;background:radial-gradient(circle,rgba(255,220,161,.27),transparent 68%);pointer-events:none}.hero.cancelled,.hero.neutral{background:linear-gradient(135deg,#475b58,#667c78)}.hero.send_failed,.hero.danger{background:linear-gradient(135deg,#87352e,#b74b3f)}.hero.partially_sent,.hero.warning{background:linear-gradient(135deg,#79501e,#ad792e)}.hero.delivery_unknown,.hero.unknown{background:linear-gradient(135deg,#4d466f,#75679c)}.hero.sending,.hero.info{background:linear-gradient(135deg,#224f67,#2d7791)}.hero-top{display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;margin-bottom:13px;position:relative;z-index:1}.status-line{display:flex;align-items:center;gap:8px;font-weight:700;letter-spacing:.7px;font-size:15px}.status-dot{width:10px;height:10px;border-radius:50%;background:#ffd78d;box-shadow:0 0 0 4px rgba(255,215,141,.17)}.hero.sent .status-dot{background:#8df0c0;box-shadow:0 0 0 4px rgba(141,240,192,.18)}.hero-badges{display:flex;gap:8px;flex-wrap:wrap}.mode-badge,.revision-chip{font-size:12px;padding:5px 11px;border-radius:99px;background:rgba(255,255,255,.13);border:1px solid rgba(255,255,255,.2);display:inline-flex;align-items:center;gap:6px}.mode-badge.mock{background:#fff0d5;color:#6e450e;border-color:#f8dca7}.mode-badge.real{background:#d9f4eb;color:#0a5d45}.revision-chip{font-family:var(--mono)}.hero h1{font-size:clamp(23px,3.2vw,33px);line-height:1.38;margin:0 0 8px;font-weight:760;letter-spacing:.2px;max-width:900px;position:relative;z-index:1}.hero-desc{max-width:840px;margin:0 0 19px;color:#e5f5f0;font-size:14.5px}.hero-meta{display:flex;gap:6px 20px;flex-wrap:wrap;font-size:12px;color:#d7eeea;border-top:1px solid rgba(255,255,255,.16);padding-top:13px;position:relative;z-index:1}.hero-meta code{background:rgba(255,255,255,.12);color:#fff}.hero-meta code.subtle{background:rgba(255,255,255,.13)}.sim-note{margin-top:12px;background:rgba(255,242,216,.15);border:1px solid rgba(255,224,163,.3);color:#fff3d9;padding:8px 12px;border-radius:9px;font-size:12.5px;position:relative;z-index:1}.banner{margin-top:16px;border-radius:12px;padding:12px 16px;border:1px solid var(--line);background:#fff;font-size:14px}.banner.success{background:var(--green-soft);border-color:#a7dcc4;color:#0d6647}.banner.danger{background:var(--red-soft);border-color:#efb4ae;color:#8c2929}.banner.info{background:#e8f2fa;border-color:#b3d2e7;color:#245c7c}.banner.neutral{background:#edf1ee;border-color:#d2dcd7;color:#50605c}.panel{background:var(--paper);border:1px solid var(--line);border-radius:20px;padding:25px 27px;margin-top:19px;box-shadow:var(--shadow)}.section-head{display:flex;align-items:flex-start;gap:12px;margin-bottom:19px}.section-head.compact{margin-bottom:12px}.step{flex:none;display:grid;place-items:center;width:31px;height:31px;border-radius:10px;background:var(--teal);color:white;font-weight:750;border-bottom:3px solid #083f3b}.section-sub{margin:0;color:var(--muted);font-size:13px}.source-grid{display:grid;grid-template-columns:minmax(0,.92fr) minmax(0,1.08fr);gap:20px}.source-quote{background:#f6f8f3;border:1px solid #e3e9df;border-radius:15px;padding:17px 18px;min-width:0}.quote-label{font-weight:700;font-size:13px;margin-bottom:8px;display:flex;align-items:center;gap:4px;color:#355750}.quote-mark{font:serif Georgia;font-size:34px;line-height:.6;color:#93b9ad;margin-right:2px}.source-kind{font-size:10.5px;background:#e7eedf;color:#586c4f;padding:1px 7px;border-radius:99px;margin-left:4px;font-weight:500}.meta-line{display:flex;flex-direction:column;gap:2px;color:var(--muted);font-size:11.5px;margin-bottom:11px}.meta-line code{font-size:10.5px}.raw-notice{font-family:inherit;font-size:13.5px;line-height:1.85;white-space:pre-wrap;overflow-wrap:anywhere;margin:0;background:#fff;border-left:3px solid #9dc8b8;padding:12px 14px;border-radius:4px 10px 10px 4px;max-height:370px;overflow:auto;color:#253d38}.hash-line{margin-top:9px;color:#7b8d88;font-size:10.5px}.extraction{min-width:0}.extract-row{padding:9px 0;border-bottom:1px dashed #dde6e1}.extract-row:last-child{border-bottom:0}.label{display:block;font-size:11.5px;color:#71847f;letter-spacing:.4px;margin-bottom:2px;font-weight:600}.value{font-size:14px;overflow-wrap:anywhere}.value.strong{font-weight:700;font-size:15px}.value.muted{color:var(--muted);font-size:13px}.soft{display:inline-block;margin-left:5px;padding:0 6px;background:#eef3eb;border-radius:4px;font-weight:400;color:#68807a;font-size:10.5px}.extract-pair{display:grid;grid-template-columns:1fr 1fr;gap:12px}.deadline-box{display:flex;gap:11px;align-items:center;background:var(--amber-soft);border:1px solid #f2d4a7;border-radius:12px;padding:11px 13px;margin:5px 0}.deadline-box.ambiguous{background:#fff7e5;border-style:dashed}.deadline-icon{font-size:21px;flex:none;color:#9a5c14}.deadline-main{font-weight:750;font-size:15.5px;color:#7c4709}.deadline-iso{font-size:11px;color:#9a7b4b;margin-top:1px}.chips{display:flex;flex-wrap:wrap;gap:5px}.chip{display:inline-block;border-radius:7px;padding:3px 9px;font-size:12px;line-height:1.55}.chip.audience{background:#e7f2ed;color:#246157;border:1px solid #c9e0d7}.chip.suggest{background:#eef0fa;color:#4a588e;border:1px solid #d5daf0}.actions{margin:4px 0 0;padding-left:22px;font-size:13.5px}.actions li{padding-left:2px;margin-bottom:4px}.suggestions{display:flex;flex-direction:column;gap:4px}.suggestion{display:flex;align-items:baseline;gap:7px;flex-wrap:wrap}.suggestion .reason{font-size:12px;color:var(--muted)}.uncertainty-row{background:#fffaef;margin-top:4px;border:1px solid #f4e3bd;border-radius:10px;padding:10px 12px!important;border-bottom:1px solid #f4e3bd!important}.uncertainty-list{margin:2px 0 0;padding-left:18px;font-size:12.5px;color:#775819}.uncertainty-list li{margin-bottom:2px}.model-foot{margin-top:10px;color:#7b8d88;font-size:11px}.route-notes{display:flex;flex-direction:column;gap:7px;margin-bottom:16px}.route-note{font-size:12.5px;padding:9px 12px;background:#eef5f2;border:1px solid #d5e7df;border-radius:9px;display:flex;gap:8px;align-items:flex-start;color:#3b625b}.route-note.uncertain{background:#fff7e7;border-color:#f0ddb3;color:#78581d}.note-symbol{display:inline-grid;place-items:center;flex:none;width:17px;height:17px;border-radius:50%;background:currentColor;color:#fff;font-size:11px;font-weight:700;margin-top:3px}.route-note.uncertain .note-symbol{color:#d19236}.group-stack,.result-stack{display:flex;flex-direction:column;gap:14px}.group-card{border:1px solid var(--line);border-radius:15px;padding:17px 18px;background:#fff;transition:border-color .15s}.group-card.picked{border-color:#8ac5b5;box-shadow:inset 4px 0 0 #2c9a85}.group-card.unpicked{background:#fafbf8;border-style:dashed}.group-top{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap}.check-wrap{display:flex;align-items:center;gap:9px;cursor:pointer;font-weight:750;font-size:16px;user-select:none}.check-wrap input{position:absolute;opacity:0;width:1px;height:1px}.fake-check{width:20px;height:20px;border:2px solid #8caaa4;border-radius:6px;display:grid;place-items:center;background:#fff;flex:none}.check-wrap input:checked+.fake-check{background:var(--teal);border-color:var(--teal)}.check-wrap input:checked+.fake-check:after{content:"";width:8px;height:4px;border-left:2px solid #fff;border-bottom:2px solid #fff;transform:rotate(-45deg) translateY(-1px)}.check-wrap input:focus-visible+.fake-check{outline:3px solid #f3b857;outline-offset:2px}.group-badges{display:flex;gap:6px;flex-wrap:wrap}.soft-badge{font-size:11px;background:#eff4f1;border:1px solid #dce7e2;padding:2px 8px;border-radius:6px;color:#5d7570;white-space:nowrap}.soft-badge.origin{background:#e8f2ef;color:#246157}.soft-badge.unpicked-badge{background:#f1f1ee;color:#7a827e}.group-meta{display:flex;gap:5px 16px;flex-wrap:wrap;font-size:11.5px;color:var(--muted);margin:7px 0}.group-meta code{background:#eef3f0;font-size:10.5px}.basis-row{display:flex;gap:8px;align-items:flex-start;margin:9px 0 11px;font-size:12px;color:#4a665f}.basis-label{flex:none;background:#e6f0ec;border-radius:5px;padding:0 6px;font-size:11px;font-weight:650;line-height:1.75}.basis-list{margin:0;padding:0;list-style:none;display:flex;flex-direction:column;gap:3px}.basis-list li{display:flex;gap:5px;align-items:baseline}.rule-tag{font-family:var(--mono);background:#edf2ee;border:1px solid #dce5df;border-radius:4px;padding:0 4px;font-size:10px;white-space:nowrap}.matched{display:block;color:#80918c;font-size:10.5px}.copy-input{width:100%;display:block;resize:vertical;min-height:170px;border:1px solid #cfddd8;border-radius:11px;padding:13px 14px;font-family:inherit;font-size:14px;line-height:1.8;color:#203a35;background:#fffefb;outline:none;transition:border-color .15s,box-shadow .15s}.copy-input:focus{border-color:#52a895;box-shadow:0 0 0 3px rgba(44,154,133,.13)}.group-card.unpicked .copy-input{background:#f5f7f3;color:#6e807a}.copy-foot{display:flex;justify-content:space-between;gap:4px 18px;flex-wrap:wrap;font-size:11.5px;color:#738580;margin-top:6px}.copy-foot strong{color:#285e54}.style-hint{max-width:58%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.inline-warning{font-size:12px;background:#fff4df;color:#845818;border:1px solid #f2dbad;border-radius:8px;padding:7px 10px;margin:7px 0}.action-bar{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;border-top:1px solid var(--line);margin-top:20px;padding-top:17px}.action-hint{font-size:12px;color:var(--muted);max-width:390px;line-height:1.75}.action-hint strong{color:#30564e}.action-buttons{display:flex;gap:8px;flex-wrap:wrap;justify-content:flex-end}.btn{appearance:none;border-radius:10px;padding:10px 15px;font-family:inherit;font-size:13px;font-weight:650;cursor:pointer;border:1px solid transparent;transition:transform .12s,box-shadow .12s,background .12s;line-height:1.5}.btn:hover{transform:translateY(-1px)}.btn:focus-visible{outline:3px solid #e6b05a;outline-offset:2px}.btn.primary{background:linear-gradient(180deg,#158174,#0b655d);color:#fff;box-shadow:0 5px 12px rgba(14,98,91,.23),inset 0 1px rgba(255,255,255,.15)}.btn.primary:hover{background:#0b655d}.btn.secondary{background:#e9f4f0;color:#0d5c54;border-color:#badbd0}.btn.ghost{background:transparent;border-color:#ccd9d4;color:#526c65}.btn.ghost.danger-text{color:#a6443e;border-color:#ebc2bd}.btn.ghost:hover{background:#fff5f3}.pending-footnote{font-size:12px;color:var(--muted);margin:11px 3px 0}.result-card{border:1px solid var(--line);border-radius:15px;padding:17px 18px;background:#fff}.result-head{display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;margin-bottom:8px}.pill{display:inline-flex;align-items:center;gap:5px;font-size:11.5px;font-weight:650;border-radius:99px;padding:4px 10px;white-space:nowrap}.pill.success{background:var(--green-soft);color:#0f6f50;border:1px solid #b5dfcb}.pill.danger{background:var(--red-soft);color:#9d3030;border:1px solid #efc2bc}.pill.unknown{background:#efeafd;color:#5e4e91;border:1px solid #d4c8ef}.pill.neutral{background:#edf1ed;color:#657570;border:1px solid #d8e0da}.pill.info{background:#e5f1f8;color:#296580;border:1px solid #bfd8e6}.receipt-grid{display:grid;grid-template-columns:1fr 1fr;gap:8px 20px;background:#f4f9f5;border:1px solid #dbeee2;border-radius:11px;padding:12px 14px;font-size:12.5px;margin:8px 0 4px}.receipt-grid .label{margin-bottom:0;font-size:10.5px}.msg-id{font-size:12px;background:#e6f4ec!important;color:#0c6748;border:1px solid #c5e7d5;font-weight:600}.error-box,.unknown-box{border-radius:11px;padding:11px 13px;font-size:13px;margin:8px 0 4px}.error-box{background:var(--red-soft);border:1px solid #efc2bc;color:#7e2b2b}.unknown-box{background:#f1ecfc;border:1px solid #d4c8ef;color:#4e417a}.error-code{font-weight:750;font-family:var(--mono);font-size:11.5px;letter-spacing:.2px;margin-bottom:2px}.error-hint{opacity:.86;margin-top:4px;font-size:12px}.retry-hint{margin-top:6px;font-weight:650;font-size:12px}.retry-hint.stop{font-weight:500}.copy-details{margin-top:10px;border-top:1px dashed #dde6e1;padding-top:9px}.copy-details summary{cursor:pointer;font-size:12.5px;color:#2d655c;font-weight:600;list-style-position:inside}.copy-details summary span{font-weight:400;color:var(--muted);margin-left:6px}.sent-copy{margin:10px 0 0;padding:14px 16px;background:#f7faf7;border:1px solid #e1ebe5;border-radius:11px;white-space:pre-wrap;overflow-wrap:anywhere;font-family:inherit;font-size:13.5px;line-height:1.85;color:#233d37;max-height:380px;overflow:auto}.retry-form{display:flex;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;margin-top:17px;padding:14px 16px;border:1px dashed #b5cec5;border-radius:13px;background:#f0f7f3}.retry-copy{font-size:12.5px;color:#4c6c63;max-width:630px}.retry-copy strong{color:#155c51}.audit-panel{padding-bottom:19px}.timeline{list-style:none;padding:0;margin:2px 0 0;display:flex;flex-direction:column;gap:11px}.timeline li{display:flex;gap:10px;align-items:flex-start}.timeline-dot{flex:none;width:9px;height:9px;border-radius:50%;margin-top:6px;background:#8cbab0;box-shadow:0 0 0 3px #e4f2ed}.timeline-dot.approved{background:#1e9b75;box-shadow:0 0 0 3px #d5f2e5}.timeline-dot.edited{background:#cc8a2d;box-shadow:0 0 0 3px #fcecd2}.timeline-dot.cancelled,.timeline-dot.retry_requested{background:#8e81b6;box-shadow:0 0 0 3px #ebe6f8}.timeline-title{font-size:13px;font-weight:650}.rev{font-family:var(--mono);font-weight:400;font-size:10.5px;background:#edf3ef;border-radius:4px;padding:1px 5px;color:#5d756e}.timeline-meta{font-size:11.5px;color:var(--muted)}.timeline-detail{font-size:11.5px;color:#546e67;margin-top:2px}.empty-card{padding:21px;text-align:center;color:var(--muted);border:1px dashed var(--line);border-radius:12px}.small{font-size:12px}.muted{color:var(--muted)}.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}.landing{max-width:750px;margin:45px auto;background:var(--paper);border:1px solid var(--line);border-radius:24px;padding:48px;box-shadow:var(--shadow)}.landing-badge{font-family:var(--mono);font-size:11px;letter-spacing:2px;color:#2e7e71;font-weight:700;margin-bottom:15px}.landing h1{font-size:38px;line-height:1.38;margin-bottom:18px;color:#123e39;letter-spacing:.3px}.landing p{color:#4d6861;max-width:570px}.landing-points{display:flex;gap:9px;flex-wrap:wrap;margin:25px 0}.landing-points span{font-size:12px;background:#e9f4ef;border:1px solid #cfe5dc;border-radius:99px;padding:5px 11px;color:#2e6258}.error-page{max-width:650px;margin:45px auto;background:var(--paper);border:1px solid var(--line);border-radius:22px;padding:44px;text-align:center;box-shadow:var(--shadow)}.error-symbol{width:50px;height:50px;border:2px solid #ca695f;color:#b3473e;display:grid;place-items:center;margin:0 auto 16px;border-radius:50%;font-weight:800;font-size:23px}.error-page h1{font-size:23px}.footer{max-width:1120px;margin:0 auto;padding:0 27px 27px;display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap;color:#81928d;font-size:11px}
@media(max-width:840px){.source-grid{grid-template-columns:1fr}.hero{padding:22px 21px}.panel{padding:20px 17px}.page{padding:0 13px;margin-top:16px}.topbar-inner{padding:12px 15px}.local-pill{display:none}.action-buttons{justify-content:flex-start;width:100%}.action-buttons .btn.primary{flex-basis:100%}.extract-pair{grid-template-columns:1fr}.style-hint{max-width:100%}.landing{padding:29px 22px;margin:24px 13px}.landing h1{font-size:28px}.receipt-grid{grid-template-columns:1fr}}
@media print{.topbar,.action-bar,.retry-form,.footer{display:none}.page{margin:0;max-width:none}.panel,.hero{box-shadow:none}body{background:#fff}}
`;
