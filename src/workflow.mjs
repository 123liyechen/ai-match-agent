import { randomUUID } from 'node:crypto';
import { addEvent, inTransaction, openDatabase } from './db.mjs';
import { ERROR_HINTS, SendError, WorkflowError } from './errors.mjs';
import { createLogger } from './logger.mjs';
import { countChars, decorateCopy, normalizedCopy, sourceFooter } from './copy.mjs';
import { loadRoutes, normalizeRoutes, resolveTargetGroupRefs, routeNotice, routingNotes, targetGroups, validateTargetIds } from './routes.mjs';
import { normalizeExtraction } from './schema.mjs';
import { approvalCodeForTask } from './qq-approval.mjs';
import { deepClone, deepEqual, newId, newToken, nowIso, sha256, stableStringify } from './util.mjs';

const ACTIVE_STATUSES = new Set(['sending', 'sent', 'partially_sent', 'send_failed', 'delivery_unknown']);
const RETRYABLE_STATUSES = new Set(['partially_sent', 'send_failed', 'delivery_unknown']);

function parseJson(text, fallback = null) {
  if (text === null || text === undefined) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

function manualBasis(explanation) {
  return [{ type: 'manual', ruleId: 'manual', ruleName: '人工指定', matchedTerms: [], explanation }];
}

function validateCopiesShape(copies) {
  if (copies === undefined) return {};
  if (!copies || typeof copies !== 'object' || Array.isArray(copies)) {
    throw new WorkflowError('INVALID_COPIES', 'copies 必须是“目标群 id → 完整文案”的对象');
  }
  for (const [groupId, text] of Object.entries(copies)) {
    if (typeof text !== 'string') throw new WorkflowError('INVALID_COPIES', `copies.${groupId} 必须是字符串`);
    if (text.trim().length === 0) throw new WorkflowError('INVALID_COPIES', `copies.${groupId} 不能为空`);
    if (text.length > 6000) throw new WorkflowError('INVALID_COPIES', `copies.${groupId} 过长`);
  }
  return copies;
}

export class WorkflowService {
  constructor({ dbPath, routesFile, routes, model, adapter, adapters = {}, operator, reviewBaseUrl = 'http://127.0.0.1:43110', logger, now = () => new Date() }) {
    if (!dbPath) throw new Error('WorkflowService 需要 dbPath');
    if (!routes && !routesFile) throw new Error('WorkflowService 需要 routes 或 routesFile');
    this.dbPath = dbPath;
    this.db = openDatabase(dbPath);
    this.routesStatic = routes ? normalizeRoutes(routes) : null;
    this.routesFile = routesFile ?? null;
    this.model = model ?? null;
    this.adapters = new Map();
    if (adapter) this.adapters.set(adapter.kind, adapter);
    for (const [kind, candidate] of Object.entries(adapters)) {
      if (candidate) this.adapters.set(candidate.kind ?? kind, candidate);
    }
    this.adapter = adapter ?? this.adapters.values().next().value ?? null;
    this.now = now;
    this.reviewBaseUrl = String(reviewBaseUrl).replace(/\/+$/, '');
    this.operator = operator || '导员';
    this.logger = logger ?? createLogger(null);
  }

  iso() { return this.now().toISOString(); }

  close() { try { this.db.close(); } catch { /* 已关闭 */ } }

  _adapterFor(kind) {
    return this.adapters.get(kind) ?? null;
  }

  /** 仅返回当前可用的适配器类型；已安装 SDK 但尚未绑定凭据的 QQ 适配器不算可用。 */
  availableAdapterKinds() {
    return [...this.adapters.values()]
      .filter((adapter) => {
        if (!adapter) return false;
        if (typeof adapter.isAvailable !== 'function') return true;
        try { return adapter.isAvailable() === true; } catch { return false; }
      })
      .map((adapter) => adapter.kind)
      .filter(Boolean);
  }

  _modeForDeliveries(deliveries) {
    const kinds = [...new Set(deliveries.map((d) => d.adapter))];
    if (kinds.length === 0) return this.adapter?.kind ?? 'mock';
    if (kinds.length === 1) return kinds[0];
    return 'mixed';
  }

  currentRoutes() {
    return this.routesStatic ? normalizeRoutes(this.routesStatic) : loadRoutes(this.routesFile);
  }

  routesInfo() {
    const routes = this.currentRoutes();
    return {
      source: this.routesStatic ? 'inline' : this.routesFile,
      editable: Boolean(this.routesFile),
      version: routes.version ?? null,
      operatorDefault: routes.operatorDefault,
      groups: routes.groups,
      rules: routes.rules,
    };
  }

  _task(id) {
    return this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id);
  }

  _bySource(sourceGroupId, sourceMsgId) {
    return this.db.prepare('SELECT * FROM tasks WHERE source_group_id = ? AND source_msg_id = ?').get(sourceGroupId, sourceMsgId);
  }

  _byToken(token) {
    if (typeof token !== 'string' || token.length < 20 || token.length > 200) return undefined;
    return this.db.prepare('SELECT * FROM tasks WHERE review_token_hash = ?').get(sha256(token));
  }

  _revision(taskId, revision) {
    return this.db.prepare('SELECT * FROM revisions WHERE task_id = ? AND revision = ?').get(taskId, revision);
  }

  _snapshot(taskId, revision) {
    const row = this._revision(taskId, revision);
    if (!row) throw new WorkflowError('REVISION_NOT_FOUND', `任务 ${taskId} 的修订 v${revision} 不存在`);
    return JSON.parse(row.snapshot_json);
  }

  _insertRevision(taskId, revision, snapshot, createdAt, createdBy) {
    const json = JSON.stringify(snapshot);
    this.db.prepare(
      'INSERT INTO revisions (task_id, revision, snapshot_json, snapshot_hash, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(taskId, revision, json, sha256(stableStringify(snapshot)), createdAt, createdBy);
  }

  reviewUrl(token) {
    return `${this.reviewBaseUrl}/r/${token}`;
  }

  _event(level, event, taskId, detail) {
    addEvent(this.db, { level, event, taskId, detail, at: this.iso() });
  }

  async _draft(targets, extraction, rawText, signal) {
    if (targets.length === 0) return {};
    if (!this.model?.draft) throw new WorkflowError('MODEL_UNAVAILABLE', '模型服务不可用，无法生成分群文案；未创建任务。');
    const rawCopies = await this.model.draft({
      extraction,
      targets,
      rawText,
      footerFor: () => sourceFooter(extraction),
      signal,
    });
    if (!rawCopies || typeof rawCopies !== 'object') throw new WorkflowError('MODEL_BAD_OUTPUT', '模型未返回分群文案映射');
    return rawCopies;
  }

  _decoratedDelivery(candidate, rawItem, extraction, basis, copyOrigin = 'model', focusOverride) {
    if (!rawItem || typeof rawItem.text !== 'string' || !rawItem.text.trim()) {
      throw new WorkflowError('MODEL_BAD_OUTPUT', `模型缺少 ${candidate.name} 的文案`);
    }
    const text = decorateCopy(rawItem.text, extraction);
    const chars = countChars(text);
    if (chars > candidate.maxChars) {
      throw new WorkflowError('COPY_TOO_LONG', `「${candidate.name}」文案含来源行共 ${chars} 字，超过该群上限 ${candidate.maxChars} 字；未创建/修改任务。请缩短文案后重试。`);
    }
    return {
      groupId: candidate.groupId,
      name: candidate.name,
      channelId: candidate.channelId,
      adapter: candidate.adapter,
      maxChars: candidate.maxChars,
      proactiveAllowed: candidate.proactiveAllowed === true,
      text,
      chars,
      focus: focusOverride ?? (typeof rawItem.focus === 'string' ? rawItem.focus.trim() : ''),
      copyOrigin,
      basis: deepClone(basis),
    };
  }

  _directDelivery(candidate, content, focus = '导员本人私聊指定；原文逐字发送，不改写') {
    const text = String(content ?? '').replace(/\r\n?/g, '\n').trim();
    if (!text) throw new WorkflowError('INVALID_INPUT', `「${candidate.name}」的定向发送正文不能为空`);
    if (text.length > 20000) throw new WorkflowError('INVALID_INPUT', '导员定向发送正文超过 20000 字符上限');
    const chars = countChars(text);
    if (chars > candidate.maxChars) {
      throw new WorkflowError('COPY_TOO_LONG', `导员原文共 ${chars} 字，超过目标群「${candidate.name}」上限 ${candidate.maxChars} 字；未创建任务，请缩短正文后重试。本功能不会让模型自动压缩或改写导员原文。`);
    }
    if (!this._adapterFor(candidate.adapter)) {
      throw new WorkflowError('ADAPTER_UNAVAILABLE', `目标群「${candidate.name}」需要 ${candidate.adapter} 适配器，但当前插件未加载该适配器；未创建任务。`);
    }
    return {
      groupId: candidate.groupId, name: candidate.name, channelId: candidate.channelId, adapter: candidate.adapter,
      maxChars: candidate.maxChars, proactiveAllowed: candidate.proactiveAllowed === true, text, chars, focus,
      copyOrigin: 'counselor-original',
      basis: manualBasis(`导员本人在授权 QQ 私聊中明确指定目标群「${candidate.name}」；发送导员原文，不经过通知规则匹配或模型改写。`),
    };
  }

  /**
   * 导员本人私聊下达的定向群发：内容来自导员、目标群由导员明确指定。
   * 完全不调用模型、不做通知规则路由、不追加来源行、不压缩改写；只创建 pending 任务。
   * 是否真正发送仍由授权私聊中的本人确认码（或受控的本机确认面）决定。
   */
  prepareCounselorDirect({ content, targetGroupRefs, actor } = {}) {
    if (typeof content !== 'string') throw new WorkflowError('INVALID_INPUT', 'message_text 必须是要发给群里的完整文本');
    const text = content.replace(/\r\n?/g, '\n').trim();
    if (!text) throw new WorkflowError('INVALID_INPUT', 'message_text 不能为空');
    if (text.length > 20000) throw new WorkflowError('INVALID_INPUT', 'message_text 超过 20000 字符上限');
    if (!Array.isArray(targetGroupRefs) || targetGroupRefs.length === 0) throw new WorkflowError('INVALID_TARGETS', '必须由导员明确指定目标群（target_groups 不能为空）');
    const routes = this.currentRoutes();
    const chosen = resolveTargetGroupRefs(targetGroupRefs, routes);
    const now = this.iso();
    const createdBy = actor ?? this.operator;
    const deliveries = chosen.map((group) => this._directDelivery({
      groupId: group.id, name: group.name, channelId: group.channelId, adapter: group.adapter ?? 'mock',
      maxChars: group.maxChars, proactiveAllowed: group.proactiveAllowed === true,
    }, text));
    if (deliveries.length === 0) throw new WorkflowError('NO_TARGETS', '没有可用的定向发送目标群');
    const selectedIds = new Set(deliveries.map((delivery) => delivery.groupId));
    const candidates = targetGroups(routes).map((group) => ({
      groupId: group.id, name: group.name, channelId: group.channelId, adapter: group.adapter,
      maxChars: group.maxChars, styleHint: group.style ?? '', proactiveAllowed: group.proactiveAllowed === true,
      suggested: selectedIds.has(group.id),
      reasons: selectedIds.has(group.id) ? manualBasis(`导员本人在授权 QQ 私聊中明确指定目标群「${group.name}」。`) : [],
    }));
    const firstLine = text.split('\n').map((line) => line.trim().replace(/^#{1,6}\s*/u, '')).find(Boolean) ?? '导员定向消息';
    const title = firstLine.length > 120 ? `${firstLine.slice(0, 120)}…` : firstLine;
    const targetNames = deliveries.map((delivery) => delivery.name).join('、');
    const extraction = {
      is_notice: true,
      title: title || '导员定向消息',
      issuer: createdBy,
      published_at: null,
      published_text: '',
      deadline_at: null,
      deadline_text: '',
      audiences: deliveries.map((delivery) => delivery.name),
      actions: [`按导员本人私聊指令向 ${targetNames} 发送原文`],
      target_group_suggestions: [],
      uncertainties: [],
    };
    const modelInfo = {
      kind: 'counselor-direct', provider: 'none', model: 'none', promptVersion: null,
      note: '导员本人授权私聊下达的定向发送；原文逐字保留，不调用模型抽取/改写，不做通知规则路由。',
    };
    const taskId = newId('task');
    const token = newToken();
    const adapterKind = this._modeForDeliveries(deliveries);
    const routingNotes = [{
      type: 'info', code: 'counselor_direct',
      text: '发送来源为导员本人的授权 QQ 私聊，目标群和正文均由导员提供；本任务为原文定向发送，不经过上级通知抽取或规则路由。',
    }];
    const snapshot = {
      schemaVersion: 1,
      taskKind: 'counselor-direct',
      taskId,
      revision: 1,
      createdAt: now,
      updatedAt: now,
      source: {
        groupId: 'qq-private:counselor-direct',
        groupName: '导员本人授权私聊（定向发送）',
        msgId: `direct-${randomUUID()}`,
        senderId: null,
        sentAt: now,
        rawText: text,
        sha256: sha256(text),
        requestedBy: createdBy,
        requestedVia: 'qq-private-chat',
      },
      extraction,
      model: modelInfo,
      adapterKind,
      routesVersion: routes.version ?? null,
      candidates,
      routingNotes,
      deliveries,
    };
    inTransaction(this.db, () => {
      this.db.prepare(`INSERT INTO tasks (
        id, status, current_revision, created_at, updated_at,
        source_group_id, source_group_name, source_msg_id, source_sender_id, source_sent_at, source_text,
        title, issuer, published_at, deadline_at, deadline_text, audiences_json, actions_json, uncertainties_json,
        model_json, adapter_kind, review_token_hash
      ) VALUES (?, 'pending_confirmation', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
        taskId, now, now,
        snapshot.source.groupId, snapshot.source.groupName, snapshot.source.msgId, null, now, text,
        extraction.title, extraction.issuer, null, null, '',
        JSON.stringify(extraction.audiences), JSON.stringify(extraction.actions), JSON.stringify(extraction.uncertainties),
        JSON.stringify(modelInfo), adapterKind, sha256(token),
      );
      this._insertRevision(taskId, 1, snapshot, now, 'counselor-direct');
      this._event('info', 'prepared', taskId, {
        revision: 1, model: modelInfo.kind, taskKind: 'counselor-direct',
        suggested: deliveries.map((delivery) => delivery.groupId), selected: deliveries.map((delivery) => delivery.groupId),
        simulated: adapterKind === 'mock',
      });
    }, { immediate: true });
    this.logger.info('prepared_direct', { taskId, revision: 1, model: modelInfo.kind, adapter: adapterKind, targets: deliveries.map((delivery) => delivery.groupId), simulated: adapterKind === 'mock' });
    return {
      ignored: false, duplicate: false, taskKind: 'counselor-direct', taskId, status: 'pending_confirmation', revision: 1,
      reviewUrl: this.reviewUrl(token), model: modelInfo, simulated: adapterKind === 'mock', adapterKind,
      deliveries: deliveries.map((delivery) => ({ groupId: delivery.groupId, name: delivery.name, chars: delivery.chars, maxChars: delivery.maxChars, focus: delivery.focus })),
      suggestedGroupIds: deliveries.map((delivery) => delivery.groupId),
      uncertainties: [], routeNotes: routingNotes,
      instructions: '这是导员本人原文的定向发送；仍须导员本人确认后才会发送。',
    };
  }

  /**
   * 手动/显式入口：模型识别并抽取 → 本地路由 → 分群文案 → 待确认卡。
   * 本方法永不调用发送适配器；发送只能由确认页的确认动作触发。
   */
  async prepare({
    rawText, sourceGroupId = 'manual:chat', sourceGroupName = '手动转发入口', sourceMsgId,
    sourceSenderId = null, sourceSentAt = null, targetGroupIds, signal,
  } = {}) {
    if (typeof rawText !== 'string' || rawText.trim().length === 0) throw new WorkflowError('INVALID_INPUT', 'raw_text 不能为空');
    const text = rawText.replace(/\r\n/g, '\n').trim();
    if (text.length > 20000) throw new WorkflowError('INVALID_INPUT', 'raw_text 超过 20000 字符上限');
    if (typeof sourceGroupId !== 'string' || !sourceGroupId.trim() || sourceGroupId.length > 200) throw new WorkflowError('INVALID_INPUT', 'source_group_id 无效');
    const msgId = typeof sourceMsgId === 'string' && sourceMsgId.trim() ? sourceMsgId.trim() : `manual-${randomUUID()}`;
    if (msgId.length > 300) throw new WorkflowError('INVALID_INPUT', 'source_msg_id 过长');
    if (!this.model?.extract) throw new WorkflowError('MODEL_UNAVAILABLE', '模型服务不可用，无法识别/抽取通知。');

    const existingBefore = this._bySource(sourceGroupId, msgId);
    if (existingBefore) return this._duplicateResult(existingBefore);

    const startedAt = this.iso();
    const modelInfo = this.model.info?.() ?? { kind: 'custom' };
    if (!modelInfo.note) modelInfo.note = modelInfo.kind === 'dsh-llm' ? '由 DSH 当前配置的模型实时抽取与生成' : '';
    this.logger.info('extract_started', { sourceGroupId, msgId, model: modelInfo });
    let rawExtraction;
    try {
      rawExtraction = await this.model.extract(text, { sourceGroupId, sourceMsgId: msgId, signal });
    } catch (error) {
      this._event('error', 'extract_failed', null, { code: error.code ?? 'MODEL_ERROR', sourceGroupId, msgId });
      this.logger.error('extract_failed', { sourceGroupId, msgId, code: error.code ?? 'MODEL_ERROR', message: String(error.message).slice(0, 300) });
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError('MODEL_CALL_FAILED', `模型抽取失败：${error.message}`, { cause: error });
    }
    const extraction = normalizeExtraction(rawExtraction);
    if (!extraction.is_notice) {
      this.logger.info('not_notice_ignored', { sourceGroupId, msgId, model: modelInfo.kind });
      this._event('info', 'not_notice_ignored', null, { sourceGroupId, msgId });
      return { ignored: true, isNotice: false, taskId: null, message: '判定为非通知，已安静忽略；未写入台账，也不打扰导员。' };
    }

    let routes;
    try { routes = this.currentRoutes(); } catch (error) {
      this._event('error', 'routes_invalid', null, { code: error.code ?? 'ROUTES_INVALID' });
      throw error;
    }
    const candidates = routeNotice(extraction, text, routes);
    let explicitIds;
    if (targetGroupIds !== undefined) explicitIds = validateTargetIds(targetGroupIds, routes);
    const selectedIds = explicitIds ?? candidates.filter((c) => c.suggested).map((c) => c.groupId);
    const candidateById = new Map(candidates.map((c) => [c.groupId, c]));
    const draftTargets = candidates.filter((c) => selectedIds.includes(c.groupId));
    const rawCopies = await this._draft(draftTargets, extraction, text, signal);
    const deliveries = draftTargets.map((candidate) => {
      const basis = candidate.reasons.length > 0
        ? candidate.reasons
        : manualBasis('由调用方明确指定为目标群；本地规则未建议该群，请重点核对是否误发。');
      return this._decoratedDelivery(candidate, rawCopies[candidate.groupId], extraction, basis);
    });
    const duplicateText = this._findDuplicateCopy(deliveries);
    if (duplicateText) throw new WorkflowError('COPY_NOT_DISTINCT', `模型为多个目标群生成了相同文案（${duplicateText}），请重试生成或手动改写后再确认。`);

    const notes = routingNotes(extraction, candidates, routes, explicitIds);
    for (const groupId of selectedIds) {
      if (!candidateById.has(groupId)) throw new WorkflowError('INVALID_TARGETS', `未知目标群：${groupId}`);
    }
    if (draftTargets.length > 0 && deliveries.length !== draftTargets.length) {
      throw new WorkflowError('MODEL_BAD_OUTPUT', '模型返回的群文案数量与目标群不一致');
    }
    const taskId = newId('task');
    const token = newToken();
    const createdAt = this.iso();
    const adapterKind = this._modeForDeliveries(deliveries);
    const snapshot = {
      schemaVersion: 1,
      taskId,
      revision: 1,
      createdAt,
      updatedAt: createdAt,
      source: {
        groupId: sourceGroupId,
        groupName: sourceGroupName || null,
        msgId,
        senderId: sourceSenderId,
        sentAt: sourceSentAt,
        rawText: text,
        sha256: sha256(text),
      },
      extraction,
      model: modelInfo,
      adapterKind,
      routesVersion: routes.version ?? null,
      candidates,
      routingNotes: notes,
      deliveries,
    };
    let existingId = null;
    let saved = false;
    try {
      inTransaction(this.db, () => {
        const existing = this._bySource(sourceGroupId, msgId);
        if (existing) { existingId = existing.id; return; }
        this.db.prepare(`INSERT INTO tasks (
          id, status, current_revision, created_at, updated_at,
          source_group_id, source_group_name, source_msg_id, source_sender_id, source_sent_at, source_text,
          title, issuer, published_at, deadline_at, deadline_text, audiences_json, actions_json, uncertainties_json,
          model_json, adapter_kind, review_token_hash
        ) VALUES (?, 'pending_confirmation', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          taskId, createdAt, createdAt,
          sourceGroupId, sourceGroupName || null, msgId, sourceSenderId, sourceSentAt, text,
          extraction.title, extraction.issuer, extraction.published_at, extraction.deadline_at, extraction.deadline_text,
          JSON.stringify(extraction.audiences), JSON.stringify(extraction.actions), JSON.stringify(extraction.uncertainties),
          JSON.stringify(modelInfo), snapshot.adapterKind, sha256(token),
        );
        this._insertRevision(taskId, 1, snapshot, createdAt, modelInfo.kind ?? 'model');
        this._event('info', 'prepared', taskId, {
          revision: 1, model: modelInfo.kind, suggested: candidates.filter((c) => c.suggested).map((c) => c.groupId),
          selected: deliveries.map((d) => d.groupId), simulated: snapshot.adapterKind === 'mock',
        });
        saved = true;
      }, { immediate: true });
    } catch (error) {
      const raced = this._bySource(sourceGroupId, msgId);
      if (raced) return this._duplicateResult(raced);
      throw error;
    }
    if (existingId) return this._duplicateResult(this._task(existingId));
    if (!saved) throw new Error('任务未能写入');
    this.logger.info('prepared', { taskId, revision: 1, model: modelInfo.kind, adapter: snapshot.adapterKind, targets: deliveries.map((d) => d.groupId), simulated: snapshot.adapterKind === 'mock' });
    return {
      ignored: false,
      duplicate: false,
      taskId,
      status: 'pending_confirmation',
      revision: 1,
      reviewUrl: this.reviewUrl(token),
      model: modelInfo,
      simulated: snapshot.adapterKind === 'mock',
      adapterKind: snapshot.adapterKind,
      deliveries: deliveries.map((d) => ({ groupId: d.groupId, name: d.name, chars: d.chars, maxChars: d.maxChars, focus: d.focus })),
      suggestedGroupIds: candidates.filter((c) => c.suggested).map((c) => c.groupId),
      uncertainties: [...extraction.uncertainties, ...notes.filter((n) => n.type === 'uncertain').map((n) => n.text)],
      routeNotes: notes,
      instructions: snapshot.adapterKind === 'mock'
        ? '当前为模拟发送。请导员本人打开 reviewUrl 核对并点击确认；确认前不会发送。'
        : snapshot.adapterKind === 'qq'
          ? '当前为真实 QQ 机器人发送。请导员本人打开 reviewUrl 核对并点击确认；确认前不会向任何真实群发送。'
          : '当前为混合渠道，包含真实 QQ 发送。请导员本人打开 reviewUrl 核对并点击确认；确认前不会发送。',
    };
  }

  _duplicateResult(row) {
    this.logger.info('duplicate_source_ignored', { taskId: row.id, status: row.status });
    return {
      ignored: false,
      duplicate: true,
      taskId: row.id,
      status: row.status,
      revision: row.current_revision,
      reviewUrl: null,
      message: `该来源消息（${row.source_group_id} / ${row.source_msg_id}）已经生成过任务 ${row.id}，未重复抽取或创建。原确认链接不再返回；如遗失可调用 notify_review_link 生成新链接。`,
    };
  }

  _findDuplicateCopy(deliveries) {
    const seen = new Map();
    for (const d of deliveries) {
      const key = normalizedCopy(d.text);
      if (seen.has(key)) return `${seen.get(key)} 与 ${d.name}`;
      seen.set(key, d.name);
    }
    return null;
  }

  getTask(taskId) {
    const row = this._task(taskId);
    if (!row) throw new WorkflowError('TASK_NOT_FOUND', `任务不存在：${taskId}`);
    return this._view(row);
  }

  getTaskByToken(token) {
    const row = this._byToken(token);
    if (!row) throw new WorkflowError('REVIEW_LINK_INVALID', '确认链接无效或已被更新，请向智能体索取新链接。');
    return this._view(row);
  }

  _attemptView(a) {
    if (!a) return null;
    return {
      id: a.id,
      groupId: a.target_group_id,
      attempt: a.attempt,
      status: a.status,
      msgId: a.msg_id,
      sentAt: a.sent_at,
      startedAt: a.started_at,
      finishedAt: a.finished_at,
      operator: a.operator,
      approvedBy: a.approved_by,
      errorCode: a.error_code,
      errorMessage: a.error_message,
      errorHint: a.error_code ? (ERROR_HINTS[a.error_code] ?? '请查看错误详情。') : null,
      errorDetail: parseJson(a.error_detail_json, null),
      retryable: a.retryable === 1,
      adapter: a.adapter,
      channelId: a.channel_id,
      revision: a.revision,
      bodyHash: a.body_hash,
    };
  }

  _view(row) {
    const revisionRow = this._revision(row.id, row.current_revision);
    const snapshot = JSON.parse(revisionRow.snapshot_json);
    const attempts = this.db.prepare('SELECT * FROM send_log WHERE task_id = ? ORDER BY id').all(row.id).map((a) => this._attemptView(a));
    const deliveries = snapshot.deliveries.map((d) => {
      const rows = attempts.filter((a) => a.groupId === d.groupId);
      return { ...d, latest: rows.length ? rows[rows.length - 1] : null, attempts: rows };
    });
    const approvals = this.db.prepare('SELECT * FROM approvals WHERE task_id = ? ORDER BY id').all(row.id).map((a) => ({
      id: a.id, revision: a.revision, action: a.action, actor: a.actor, source: a.source, at: a.created_at, detail: parseJson(a.detail_json, null),
    }));
    return {
      id: row.id,
      approvalCode: approvalCodeForTask(row.id),
      status: row.status,
      revision: row.current_revision,
      revisionHash: revisionRow.snapshot_hash,
      approvedRevision: row.approved_revision,
      approvedBy: row.approved_by,
      approvedAt: row.approved_at,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      taskKind: snapshot.taskKind ?? 'notice',
      source: snapshot.source,
      extraction: snapshot.extraction,
      model: snapshot.model,
      adapterKind: snapshot.adapterKind,
      simulated: snapshot.adapterKind === 'mock',
      routesVersion: snapshot.routesVersion,
      candidates: snapshot.candidates,
      routingNotes: snapshot.routingNotes,
      deliveries,
      approvals,
      retryAvailable: RETRYABLE_STATUSES.has(row.status) && deliveries.some((d) => !d.latest || (d.latest.status === 'failed' && d.latest.retryable)),
    };
  }

  listTasks({ limit = 10 } = {}) {
    const n = Math.max(1, Math.min(50, Number(limit) || 10));
    return this.db.prepare(`SELECT id, status, title, issuer, deadline_at, deadline_text, current_revision, approved_by, approved_at, created_at, updated_at, source_group_id, source_msg_id, adapter_kind
      FROM tasks ORDER BY created_at DESC LIMIT ?`).all(n).map((r) => ({ ...r, simulated: r.adapter_kind === 'mock' }));
  }

  /** 供后续周报工作流只读复用：只返回已确认（进入台账）的任务，按截止时间升序。 */
  listLedger({ limit = 100 } = {}) {
    const n = Math.max(1, Math.min(1000, Number(limit) || 100));
    return this.db.prepare(`SELECT id, title, issuer, published_at, deadline_at, deadline_text, audiences_json, actions_json, uncertainties_json, status, approved_by, approved_at, created_at, updated_at
      FROM tasks WHERE approved_at IS NOT NULL ORDER BY COALESCE(deadline_at, '9999-12-31T23:59:59') ASC LIMIT ?`).all(n).map((r) => ({
      taskId: r.id, title: r.title, issuer: r.issuer, publishedAt: r.published_at, deadlineAt: r.deadline_at, deadlineText: r.deadline_text,
      audiences: parseJson(r.audiences_json, []), actions: parseJson(r.actions_json, []), uncertainties: parseJson(r.uncertainties_json, []),
      status: r.status, approvedBy: r.approved_by, approvedAt: r.approved_at, createdAt: r.created_at, updatedAt: r.updated_at,
    }));
  }

  /** 品牌首页只读摘要：待确认数量 + 最近任务（脱敏，不含群/消息标识，供本地首页展示）。 */
  homeStats({ recentLimit = 6 } = {}) {
    const pending = this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE status = 'pending_confirmation'").get();
    const recent = this.listTasks({ limit: recentLimit }).map((r) => ({
      id: r.id,
      status: r.status,
      title: r.title,
      deadlineAt: r.deadline_at,
      deadlineText: r.deadline_text,
      createdAt: r.created_at,
      approvedAt: r.approved_at,
      simulated: r.simulated,
    }));
    return { pendingCount: Number(pending?.n ?? 0), recent };
  }

  rotateReviewToken(taskId) {
    const row = this._task(taskId);
    if (!row) throw new WorkflowError('TASK_NOT_FOUND', `任务不存在：${taskId}`);
    const token = newToken();
    const at = this.iso();
    inTransaction(this.db, () => {
      this.db.prepare('UPDATE tasks SET review_token_hash = ? WHERE id = ?').run(sha256(token), taskId);
      this._event('info', 'review_link_rotated', taskId, { at });
    }, { immediate: true });
    this.logger.info('review_link_rotated', { taskId });
    return { taskId, status: row.status, revision: row.current_revision, reviewUrl: this.reviewUrl(token), note: '旧确认链接已失效；新链接仍只读/待确认，不会自动发送。' };
  }

  _validateCandidateIds(groupIds, candidates) {
    if (!Array.isArray(groupIds)) throw new WorkflowError('INVALID_TARGETS', 'target_group_ids 必须是数组');
    if (new Set(groupIds).size !== groupIds.length) throw new WorkflowError('INVALID_TARGETS', 'target_group_ids 不能重复');
    const ids = new Set(candidates.map((c) => c.groupId));
    for (const id of groupIds) if (typeof id !== 'string' || !ids.has(id)) throw new WorkflowError('INVALID_TARGETS', `未知或已停用的目标群：${id}`);
    return [...groupIds];
  }

  /**
   * 修订待确认任务：可改目标群或文案。旧确认从未生效/已失效；只生成新修订，绝不发送。
   */
  async revise(taskId, { targetGroupIds, copies: inputCopies, actor, source = 'agent-tool', signal } = {}) {
    const copies = validateCopiesShape(inputCopies);
    const row = this._task(taskId);
    if (!row) throw new WorkflowError('TASK_NOT_FOUND', `任务不存在：${taskId}`);
    if (row.status !== 'pending_confirmation') {
      throw new WorkflowError('NOT_PENDING', `任务当前状态为 ${row.status}，只有待确认任务可以修改；已确认或已取消的任务不会因修订而自动发送。`);
    }
    const originalRevision = row.current_revision;
    const snapshot = deepClone(this._snapshot(taskId, originalRevision));
    const direct = snapshot.taskKind === 'counselor-direct';
    const candidateById = new Map(snapshot.candidates.map((c) => [c.groupId, c]));
    let chosenIds = targetGroupIds !== undefined
      ? this._validateCandidateIds(targetGroupIds, snapshot.candidates)
      : snapshot.deliveries.map((d) => d.groupId);
    for (const key of Object.keys(copies)) {
      if (!chosenIds.includes(key)) throw new WorkflowError('INVALID_COPIES', `copies 包含未选中的群 ${key}；如要一起发送请先在 target_group_ids 中加入它`);
    }
    if (chosenIds.length === 0) throw new WorkflowError('INVALID_TARGETS', '至少保留一个目标群；如不想发送请取消任务。');
    const previous = new Map(snapshot.deliveries.map((d) => [d.groupId, d]));
    const needGenerated = chosenIds.filter((id) => !previous.has(id) && copies[id] === undefined);
    const generated = direct
      ? {}
      : await this._draft(needGenerated.map((id) => candidateById.get(id)), snapshot.extraction, snapshot.source.rawText, signal);
    const now = this.iso();
    const orderedIds = snapshot.candidates.map((c) => c.groupId).filter((id) => chosenIds.includes(id));
    const deliveries = [];
    for (const id of orderedIds) {
      const candidate = candidateById.get(id);
      const prev = previous.get(id);
      let next;
      if (Object.prototype.hasOwnProperty.call(copies, id)) {
        if (direct) {
          next = this._directDelivery(candidate, copies[id], prev && prev.text === String(copies[id] ?? '').replace(/\r\n?/g, '\n').trim() ? prev.focus : '导员在私聊中修订的原文；直接发送，不改写');
          if (prev && prev.text === next.text) {
            next.focus = prev.focus;
            next.copyOrigin = prev.copyOrigin;
            next.basis = deepClone(prev.basis);
          }
          deliveries.push(next);
          continue;
        }
        const text = decorateCopy(copies[id], snapshot.extraction);
        if (text === sourceFooter(snapshot.extraction)) throw new WorkflowError('INVALID_COPIES', `「${candidate.name}」正文不能为空`);
        const chars = countChars(text);
        if (chars > candidate.maxChars) throw new WorkflowError('COPY_TOO_LONG', `「${candidate.name}」文案含来源行共 ${chars} 字，超过该群上限 ${candidate.maxChars} 字；未保存。`);
        const unchanged = prev && normalizedCopy(prev.text) === normalizedCopy(text);
        next = {
          groupId: candidate.groupId, name: candidate.name, channelId: candidate.channelId, adapter: candidate.adapter,
          maxChars: candidate.maxChars, proactiveAllowed: candidate.proactiveAllowed === true, text, chars,
          focus: unchanged ? prev.focus : '人工修改或重新撰写',
          copyOrigin: unchanged ? prev.copyOrigin : 'manual',
          basis: deepClone(prev ? prev.basis : (candidate.reasons.length ? candidate.reasons : manualBasis('导员在确认卡片中手动选择；本地规则未建议该群。'))),
        };
      } else if (prev) {
        next = deepClone(prev);
      } else if (direct) {
        next = this._directDelivery(candidate, snapshot.source.rawText, '导员定向发送；修订新增目标群沿用导员原文');
      } else {
        const rawItem = generated[id];
        const basis = candidate.reasons.length ? candidate.reasons : manualBasis('导员在确认卡片中手动选择；本地规则未建议该群。');
        next = this._decoratedDelivery(candidate, rawItem, snapshot.extraction, basis);
      }
      deliveries.push(next);
    }
    const sameShape = deliveries.length === snapshot.deliveries.length
      && deliveries.every((d, i) => d.groupId === snapshot.deliveries[i].groupId
        && (direct ? d.text === snapshot.deliveries[i].text : normalizedCopy(d.text) === normalizedCopy(snapshot.deliveries[i].text)));
    if (sameShape) return { changed: false, taskId, status: row.status, revision: originalRevision, message: '没有检测到目标群或文案变化，未创建新修订。', reviewUrl: null };
    const newRevision = originalRevision + 1;
    const before = snapshot.deliveries.map((d) => ({ groupId: d.groupId, chars: d.chars }));
    snapshot.deliveries = deliveries;
    snapshot.adapterKind = this._modeForDeliveries(deliveries);
    snapshot.revision = newRevision;
    snapshot.updatedAt = now;
    snapshot.routingNotes = snapshot.routingNotes.filter((n) => n.code !== 'explicit_override');
    snapshot.routingNotes.push({ type: 'info', code: 'revised', text: `当前为修订 v${newRevision}：由${actor ?? this.operator}调整了目标群或文案，请按本版本重新核对并确认。` });
    const nextToken = newToken();
    let result;
    inTransaction(this.db, () => {
      const fresh = this._task(taskId);
      if (!fresh || fresh.status !== 'pending_confirmation' || fresh.current_revision !== originalRevision) {
        throw new WorkflowError('REVISION_CONFLICT', '任务状态或版本已变化（可能刚被确认或取消），本次修改未保存。请刷新卡片后重试。');
      }
      this.db.prepare('UPDATE tasks SET current_revision = ?, updated_at = ?, approved_revision = NULL, approved_by = NULL, approved_at = NULL, review_token_hash = ?, adapter_kind = ? WHERE id = ?').run(newRevision, now, sha256(nextToken), snapshot.adapterKind, taskId);
      this._insertRevision(taskId, newRevision, snapshot, now, actor ?? this.operator);
      const detail = {
        fromRevision: originalRevision, toRevision: newRevision,
        fromGroups: before.map((d) => d.groupId), toGroups: deliveries.map((d) => d.groupId),
        changedCopies: deliveries.filter((d) => {
          const old = snapshot.deliveries.find((x) => x.groupId === d.groupId);
          return old && normalizedCopy(old.text) !== normalizedCopy(d.text);
        }).map((d) => d.groupId),
        snapshotHash: sha256(stableStringify(snapshot)),
      };
      this.db.prepare("INSERT INTO approvals (task_id, revision, action, actor, source, created_at, detail_json) VALUES (?, ?, 'edited', ?, ?, ?, ?)")
        .run(taskId, newRevision, actor ?? this.operator, source, now, JSON.stringify(detail));
      this._event('info', 'revised', taskId, detail);
      result = { changed: true, taskId, status: 'pending_confirmation', revision: newRevision, previousRevision: originalRevision };
    }, { immediate: true });
    this.logger.info('revised', { taskId, revision: newRevision, ...result, actor: actor ?? this.operator });
    return {
      ...result,
      reviewUrl: this.reviewUrl(nextToken),
      message: `已保存为 v${newRevision}，旧的待确认内容/确认已失效；必须由导员在卡片中重新确认，尚未发送。`,
      deliveries: deliveries.map((d) => ({ groupId: d.groupId, name: d.name, chars: d.chars, maxChars: d.maxChars, basis: d.basis })),
    };
  }

  cancel(taskId, { actor, source = 'agent-tool' } = {}) {
    const row = this._task(taskId);
    if (!row) throw new WorkflowError('TASK_NOT_FOUND', `任务不存在：${taskId}`);
    const now = this.iso();
    let changed = false;
    inTransaction(this.db, () => {
      const fresh = this._task(taskId);
      if (fresh.status === 'cancelled') return;
      if (fresh.status !== 'pending_confirmation') {
        throw new WorkflowError('NOT_PENDING', `任务当前状态为 ${fresh.status}，不能取消；已确认或正在发送的任务不能通过取消拦截。`);
      }
      this.db.prepare("UPDATE tasks SET status='cancelled', updated_at=? WHERE id=? AND status='pending_confirmation'").run(now, taskId);
      this.db.prepare("INSERT INTO approvals (task_id, revision, action, actor, source, created_at, detail_json) VALUES (?, ?, 'cancelled', ?, ?, ?, ?)")
        .run(taskId, fresh.current_revision, actor ?? this.operator, source, now, JSON.stringify({ note: '未确认，未发送' }));
      this._event('info', 'cancelled', taskId, { revision: fresh.current_revision, actor: actor ?? this.operator, source });
      changed = true;
    }, { immediate: true });
    this.logger.info('cancelled', { taskId, actor: actor ?? this.operator, changed });
    return { taskId, status: 'cancelled', changed, message: '已取消；不会发送任何消息。' };
  }

  _findPendingRealTask(code) {
    const rows = this.db.prepare("SELECT * FROM tasks WHERE status='pending_confirmation'").all().filter((row) => {
      const rev = this._revision(row.id, row.current_revision);
      if (!rev) return false;
      try { return ['qq', 'mixed'].includes(JSON.parse(rev.snapshot_json).adapterKind); } catch { return false; }
    });
    const raw = typeof code === 'string' ? code.trim() : '';
    if (!raw) {
      if (rows.length === 1) return rows[0];
      if (rows.length === 0) throw new WorkflowError('NO_PENDING_PRIVATE_TASK', '当前没有等待导员确认的真实 QQ 分发任务。');
      throw new WorkflowError('APPROVAL_CODE_REQUIRED', '当前有多条待确认任务，请回复“确认发送 确认码”指定其中一条。');
    }
    const normalized = raw.replace(/^#/, '').replace(/^task_/i, '').toUpperCase();
    const matches = rows.filter((row) => approvalCodeForTask(row.id) === normalized || row.id.toUpperCase() === raw.toUpperCase() || row.id.toUpperCase().endsWith(`_${normalized}`));
    if (matches.length === 1) return matches[0];
    if (matches.length === 0) throw new WorkflowError('APPROVAL_CODE_NOT_FOUND', `没有找到确认码 ${raw} 对应的待确认真实 QQ 任务；可能已发送、已取消或确认码有误。`);
    throw new WorkflowError('APPROVAL_CODE_REQUIRED', '确认码匹配到多条任务，请使用更完整的任务编号。');
  }

  recordApprovalPrompt(taskId, { openidHash, msgId, at = this.iso(), channel = 'qq-c2c' } = {}) {
    this._event('info', 'approval_prompt_sent', taskId, { channel, openidHash: openidHash ? String(openidHash).slice(0, 16) : null, msgId });
  }

  /**
   * QQ 私聊人工确认（由 DSH 工具在验证来源会话是已授权导员后调用）。
   * 与网页确认共用同一套认领/幂等/逐目标发送/失败恢复；不依赖 127.0.0.1 页面。
   */
  async confirmFromPrivateChat({ code, actor = this.operator } = {}) {
    const row = this._findPendingRealTask(code);
    const taskId = row.id;
    const revision = row.current_revision;
    const now = this.iso();
    let claimed = false;
    let snapshotHash = null;
    let adapterKind = null;
    inTransaction(this.db, () => {
      const fresh = this._task(taskId);
      if (!fresh || fresh.status !== 'pending_confirmation' || fresh.current_revision !== revision) return;
      const snapshot = this._snapshot(taskId, revision);
      if (snapshot.deliveries.length === 0) throw new WorkflowError('NO_TARGETS', '尚未选择任何目标群，不能确认发送。');
      const changed = this.db.prepare(`UPDATE tasks SET status='sending', approved_revision=current_revision, approved_by=?, approved_at=?, updated_at=?
        WHERE id=? AND status='pending_confirmation' AND current_revision=?`).run(actor, now, now, taskId, revision);
      if (changed.changes !== 1) return;
      snapshotHash = sha256(stableStringify(snapshot));
      adapterKind = snapshot.adapterKind;
      const detail = { snapshotHash, groups: snapshot.deliveries.map((d) => d.groupId), simulated: false, adapterKind, approvalChannel: 'qq-c2c', approvalCode: approvalCodeForTask(taskId) };
      this.db.prepare("INSERT INTO approvals (task_id, revision, action, actor, source, created_at, detail_json) VALUES (?, ?, 'approved', ?, 'qq-private-chat', ?, ?)")
        .run(taskId, revision, actor, now, JSON.stringify(detail));
      this._event('info', 'confirmed', taskId, { revision, actor, ...detail });
      claimed = true;
    }, { immediate: true });
    if (!claimed) {
      const current = this.getTask(taskId);
      if (current.status === 'cancelled') throw new WorkflowError('TASK_CANCELLED', '任务已取消，不能发送。');
      return { dispatched: false, alreadyHandled: true, task: current };
    }
    this.logger.info('confirmed', { taskId, revision, actor, simulated: adapterKind === 'mock', adapterKind, channel: 'qq-private-chat' });
    const task = await this._dispatch(taskId, { mode: 'first' });
    return { dispatched: true, alreadyHandled: false, task };
  }

  cancelFromPrivateChat({ code, actor = this.operator } = {}) {
    const row = this._findPendingRealTask(code);
    return this.cancel(row.id, { actor, source: 'qq-private-chat' });
  }

  async confirmFromReview(token, submittedRevision, actor = this.operator) {
    const found = this._byToken(token);
    if (!found) throw new WorkflowError('REVIEW_LINK_INVALID', '确认链接无效或已被更新，请向智能体索取新链接。');
    const revision = Number(submittedRevision);
    if (!Number.isInteger(revision) || revision < 1) throw new WorkflowError('REVISION_CONFLICT', '确认卡片缺少有效的版本号，请刷新后重试。');
    const taskId = found.id;
    const tokenHash = sha256(token);
    const now = this.iso();
    let claimed = false;
    let snapshotHash = null;
    let adapterKind = null;
    inTransaction(this.db, () => {
      const fresh = this._task(taskId);
      if (fresh.status !== 'pending_confirmation') return;
      if (fresh.review_token_hash !== tokenHash) throw new WorkflowError('REVIEW_LINK_INVALID', '确认链接已被更新，请使用最新链接。');
      if (fresh.current_revision !== revision) throw new WorkflowError('REVISION_CONFLICT', '这张卡片已过期：任务有更新修订，请刷新并重新核对后再确认。');
      const snapshot = this._snapshot(taskId, revision);
      if (snapshot.deliveries.length === 0) throw new WorkflowError('NO_TARGETS', '尚未选择任何目标群，不能确认发送。');
      const changed = this.db.prepare(`UPDATE tasks SET status='sending', approved_revision=current_revision, approved_by=?, approved_at=?, updated_at=?
        WHERE id=? AND status='pending_confirmation' AND current_revision=?`).run(actor, now, now, taskId, revision);
      if (changed.changes !== 1) return;
      snapshotHash = sha256(stableStringify(snapshot));
      adapterKind = snapshot.adapterKind;
      this.db.prepare("INSERT INTO approvals (task_id, revision, action, actor, source, created_at, detail_json) VALUES (?, ?, 'approved', ?, 'review-ui', ?, ?)")
        .run(taskId, revision, actor, now, JSON.stringify({ snapshotHash, groups: snapshot.deliveries.map((d) => d.groupId), simulated: snapshot.adapterKind === 'mock', adapterKind: snapshot.adapterKind }));
      this._event('info', 'confirmed', taskId, { revision, actor, snapshotHash, groups: snapshot.deliveries.map((d) => d.groupId), simulated: snapshot.adapterKind === 'mock', adapterKind: snapshot.adapterKind });
      claimed = true;
    }, { immediate: true });
    if (!claimed) {
      const current = this.getTask(taskId);
      if (current.status === 'cancelled') throw new WorkflowError('TASK_CANCELLED', '任务已取消，不能发送。');
      return { dispatched: false, alreadyHandled: true, task: current };
    }
    this.logger.info('confirmed', { taskId, revision, actor, simulated: adapterKind === 'mock', adapterKind });
    const task = await this._dispatch(taskId, { mode: 'first' });
    return { dispatched: true, alreadyHandled: false, task };
  }

  async retryFromReview(token, actor = this.operator) {
    const found = this._byToken(token);
    if (!found) throw new WorkflowError('REVIEW_LINK_INVALID', '确认链接无效或已被更新，请向智能体索取新链接。');
    const taskId = found.id;
    const tokenHash = sha256(token);
    const now = this.iso();
    let targets = [];
    inTransaction(this.db, () => {
      const fresh = this._task(taskId);
      if (fresh.review_token_hash !== tokenHash) throw new WorkflowError('REVIEW_LINK_INVALID', '确认链接已被更新，请使用最新链接。');
      if (!RETRYABLE_STATUSES.has(fresh.status)) {
        if (fresh.status === 'sending') throw new WorkflowError('SEND_IN_PROGRESS', '正在发送中，请稍后刷新查看结果。');
        throw new WorkflowError('NO_RETRY', '当前状态没有可安全重试的失败项。');
      }
      const snapshot = this._snapshot(taskId, fresh.approved_revision);
      const latest = this._latestMap(taskId);
      targets = snapshot.deliveries.map((d) => d.groupId).filter((id) => {
        const row = latest.get(id);
        return !row || (row.status === 'failed' && row.retryable === 1);
      });
      if (targets.length === 0) throw new WorkflowError('NO_RETRY', '没有可安全重试的失败项。结果未知的群请先人工核实，系统不会自动重发。');
      const changed = this.db.prepare("UPDATE tasks SET status='sending', updated_at=? WHERE id=? AND status=?").run(now, taskId, fresh.status);
      if (changed.changes !== 1) throw new WorkflowError('SEND_IN_PROGRESS', '任务状态正在变化，请刷新后重试。');
      this.db.prepare("INSERT INTO approvals (task_id, revision, action, actor, source, created_at, detail_json) VALUES (?, ?, 'retry_requested', ?, 'review-ui', ?, ?)")
        .run(taskId, fresh.approved_revision, actor, now, JSON.stringify({ groups: targets }));
      this._event('info', 'retry_requested', taskId, { actor, groups: targets });
    }, { immediate: true });
    this.logger.info('retry_requested', { taskId, actor, groups: targets });
    const task = await this._dispatch(taskId, { mode: 'retry' });
    return { dispatched: true, alreadyHandled: false, task };
  }

  _latestMap(taskId) {
    const rows = this.db.prepare('SELECT * FROM send_log WHERE task_id = ? ORDER BY attempt ASC, id ASC').all(taskId);
    const latest = new Map();
    for (const row of rows) latest.set(row.target_group_id, row);
    return latest;
  }

  async _dispatch(taskId, { mode }) {
    const task = this._task(taskId);
    if (!task || task.status !== 'sending' || task.approved_revision === null) {
      return this.getTask(taskId);
    }
    const snapshot = this._snapshot(taskId, task.approved_revision);
    const operator = task.approved_by || this.operator;
    for (const delivery of snapshot.deliveries) {
      let claim = null;
      inTransaction(this.db, () => {
        const fresh = this._task(taskId);
        if (!fresh || fresh.status !== 'sending') return;
        const latest = this.db.prepare('SELECT * FROM send_log WHERE task_id = ? AND target_group_id = ? ORDER BY attempt DESC LIMIT 1').get(taskId, delivery.groupId);
        if (mode === 'first') {
          if (latest) return; // 第一轮确认永远只尝试一次：已有任何记录就不重复发。
        } else {
          if (latest && !(latest.status === 'failed' && latest.retryable === 1)) return;
          if (latest?.status === 'sent' || latest?.status === 'unknown' || latest?.status === 'sending') return;
        }
        const attempt = (latest?.attempt ?? 0) + 1;
        const at = this.iso();
        const idempotencyKey = `${taskId}:${delivery.groupId}:${attempt}`;
        this.db.prepare(`INSERT INTO send_log (
          task_id, revision, target_group_id, target_group_name, channel_id, adapter, attempt, status,
          body, body_hash, approved_by, operator, idempotency_key, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'sending', ?, ?, ?, ?, ?, ?)`).run(
          taskId, task.approved_revision, delivery.groupId, delivery.name, delivery.channelId, delivery.adapter,
          attempt, delivery.text, sha256(delivery.text), task.approved_by, operator, idempotencyKey, at,
        );
        claim = { attempt, idempotencyKey, at };
      }, { immediate: true });
      if (!claim) continue;
      this.logger.info('send_attempt_started', { taskId, groupId: delivery.groupId, attempt: claim.attempt, simulated: delivery.adapter === 'mock', adapter: delivery.adapter });
      await this._sendOne({ taskId, delivery, claim, operator, revision: task.approved_revision });
    }
    const finalTask = this._finalize(taskId, this.iso());
    this.logger.info('dispatch_finished', { taskId, mode, status: finalTask.status, deliveries: finalTask.deliveries.map((d) => ({ groupId: d.groupId, status: d.latest?.status, msgId: d.latest?.msgId ?? null, errorCode: d.latest?.errorCode ?? null })) });
    return finalTask;
  }

  async _sendOne({ taskId, delivery, claim, operator, revision }) {
    const started = this.iso();
    const adapter = this._adapterFor(delivery.adapter);
    let outcome;
    // 发送前最后一道确定性闸门：授权、长度、适配器存在性。未通过不会调用网络。
    if (delivery.proactiveAllowed !== true) {
      outcome = { status: 'failed', code: 'PROACTIVE_NOT_ALLOWED', message: ERROR_HINTS.PROACTIVE_NOT_ALLOWED, retryable: false, detail: { groupId: delivery.groupId } };
    } else if (countChars(delivery.text) > delivery.maxChars) {
      outcome = { status: 'failed', code: 'MESSAGE_TOO_LONG', message: `${ERROR_HINTS.MESSAGE_TOO_LONG}（${countChars(delivery.text)} > ${delivery.maxChars}）`, retryable: false, detail: { chars: countChars(delivery.text), maxChars: delivery.maxChars } };
    } else if (!adapter) {
      outcome = { status: 'failed', code: 'ADAPTER_UNAVAILABLE', message: `${ERROR_HINTS.ADAPTER_UNAVAILABLE}（任务需要 ${delivery.adapter}，已注册适配器：${[...this.adapters.keys()].join('、') || '无'}）`, retryable: false, detail: { expected: delivery.adapter, registered: [...this.adapters.keys()] } };
    } else {
      try {
        const response = await adapter.send({
          taskId, attempt: claim.attempt, idempotencyKey: claim.idempotencyKey,
          group: { id: delivery.groupId, name: delivery.name, channelId: delivery.channelId, adapter: delivery.adapter, maxChars: delivery.maxChars, proactiveAllowed: true },
          text: delivery.text, approvedBy: operator,
        });
        if (!response || response.ok !== true || typeof response.msgId !== 'string' || !response.msgId.trim()) {
          throw new SendError('INVALID_ADAPTER_RESPONSE', '发送适配器返回成功但缺少有效 msg_id，无法确认送达。', { ambiguous: true });
        }
        const finished = this.iso();
        this.db.prepare("UPDATE send_log SET status='sent', msg_id=?, sent_at=?, finished_at=?, error_code=NULL, error_message=NULL, error_detail_json=NULL, retryable=0 WHERE id = (SELECT id FROM send_log WHERE task_id=? AND target_group_id=? AND attempt=? AND status='sending')")
          .run(response.msgId.trim(), response.providerAt ?? finished, finished, taskId, delivery.groupId, claim.attempt);
        this._event('info', 'send_succeeded', taskId, { groupId: delivery.groupId, attempt: claim.attempt, msgId: response.msgId.trim(), simulated: adapter.kind === 'mock', adapter: adapter.kind });
        this.logger.info('send_succeeded', { taskId, groupId: delivery.groupId, attempt: claim.attempt, msgId: response.msgId.trim(), simulated: adapter.kind === 'mock', adapter: adapter.kind });
        return;
      } catch (error) {
        if (error instanceof SendError) {
          outcome = {
            status: error.ambiguous ? 'unknown' : 'failed', code: error.code, message: error.message,
            retryable: error.ambiguous ? false : error.retryable === true, detail: error.details ?? null,
          };
        } else {
          outcome = { status: 'unknown', code: 'UNEXPECTED_SEND_ERROR', message: `适配器异常，无法确认是否送达：${error?.message ?? String(error)}`, retryable: false, detail: { name: error?.name ?? typeof error } };
        }
      }
    }
    const finished = this.iso();
    this.db.prepare("UPDATE send_log SET status=?, finished_at=?, error_code=?, error_message=?, error_detail_json=?, retryable=? WHERE task_id=? AND target_group_id=? AND attempt=? AND status='sending'")
      .run(outcome.status, finished, outcome.code, outcome.message.slice(0, 800), outcome.detail === null ? null : JSON.stringify(outcome.detail), outcome.retryable ? 1 : 0, taskId, delivery.groupId, claim.attempt);
    this._event(outcome.status === 'failed' || outcome.status === 'unknown' ? 'error' : 'info', outcome.status === 'unknown' ? 'send_outcome_unknown' : 'send_failed', taskId, {
      groupId: delivery.groupId, attempt: claim.attempt, code: outcome.code, retryable: outcome.retryable, simulated: adapter?.kind === 'mock', adapter: delivery.adapter, durationMs: Math.max(0, Date.parse(finished) - Date.parse(started)),
    });
    this.logger.error(outcome.status === 'unknown' ? 'send_outcome_unknown' : 'send_failed', { taskId, groupId: delivery.groupId, attempt: claim.attempt, code: outcome.code, message: outcome.message.slice(0, 300), retryable: outcome.retryable, simulated: adapter?.kind === 'mock', adapter: delivery.adapter });
  }

  _finalize(taskId, at = this.iso()) {
    const task = this._task(taskId);
    if (!task) throw new WorkflowError('TASK_NOT_FOUND', `任务不存在：${taskId}`);
    const snapshot = this._snapshot(taskId, task.approved_revision);
    const latest = this._latestMap(taskId);
    let sent = 0; let unknown = 0; let failed = 0; let pending = 0; let sending = 0; let missing = 0;
    for (const d of snapshot.deliveries) {
      const row = latest.get(d.groupId);
      if (!row) missing += 1;
      else if (row.status === 'sent') sent += 1;
      else if (row.status === 'unknown') unknown += 1;
      else if (row.status === 'failed') failed += 1;
      else if (row.status === 'sending') sending += 1;
      else pending += 1;
    }
    let status;
    if (sending > 0) status = 'sending';
    else if (sent === snapshot.deliveries.length) status = 'sent';
    else if (sent > 0) status = 'partially_sent';
    else if (unknown > 0) status = 'delivery_unknown';
    else status = 'send_failed';
    this.db.prepare('UPDATE tasks SET status = ?, updated_at = ? WHERE id = ?').run(status, at, taskId);
    this._event('info', 'dispatch_finalized', taskId, { status, sent, unknown, failed, missing, total: snapshot.deliveries.length, simulated: snapshot.adapterKind === 'mock', adapterKind: snapshot.adapterKind });
    return this.getTask(taskId);
  }

  /**
   * 进程重启恢复：发送中且没有持久结果的记录只能判定为“结果未知”，绝不自动重发。
   * 尚未开始尝试的后续群可由导员在卡片里显式重试。
   */
  reconcileInterrupted() {
    const at = this.iso();
    let recovered = 0;
    let affected = 0;
    inTransaction(this.db, () => {
      const rows = this.db.prepare("SELECT id FROM tasks WHERE status='sending'").all();
      affected = rows.length;
      for (const { id } of rows) {
        const changed = this.db.prepare("UPDATE send_log SET status='unknown', finished_at=?, error_code='PROCESS_INTERRUPTED', error_message=?, error_detail_json=?, retryable=0 WHERE task_id=? AND status='sending'")
          .run(at, ERROR_HINTS.PROCESS_INTERRUPTED, JSON.stringify({ reason: 'process_restarted_during_send' }), id);
        recovered += Number(changed.changes);
        this._event('warn', 'interrupted_send_recovered', id, { unknownAttempts: Number(changed.changes) });
        this._finalize(id, at);
      }
    }, { immediate: true });
    if (recovered > 0 || affected > 0) {
      this.logger.warn('reconcile_interrupted', { affectedTasks: affected, unknownAttempts: recovered });
    }
    return { affectedTasks: affected, unknownAttempts: recovered };
  }
}
