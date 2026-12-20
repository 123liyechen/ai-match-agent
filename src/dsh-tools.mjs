import { WorkflowError } from './errors.mjs';
import { resolveQqGroupOrigin, resolveQqSessionOrigin } from './qq-origin.mjs';
import { approvalCodeForTask } from './qq-approval.mjs';

export const NOTIFY_TOOL_NAMES = [
  'notify_prepare', 'notify_prepare_direct', 'notify_status', 'notify_revise', 'notify_cancel', 'notify_review_link', 'notify_routes',
  'notify_private_confirm', 'notify_private_cancel',
];

function assertArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new WorkflowError('INVALID_INPUT', '工具参数必须是对象');
  return args;
}

function jsonSafe(value) {
  return JSON.parse(JSON.stringify(value));
}

function errorToThrow(error) {
  if (error instanceof WorkflowError) {
    const wrapped = new Error(`${error.message}（${error.code}）`);
    wrapped.code = error.code;
    return wrapped;
  }
  return error instanceof Error ? error : new Error(String(error));
}

function taskBrief(task) {
  return {
    taskId: task.id,
    status: task.status,
    revision: task.revision,
    title: task.extraction.title,
    issuer: task.extraction.issuer,
    deadlineAt: task.extraction.deadline_at,
    deadlineText: task.extraction.deadline_text,
    approvedRevision: task.approvedRevision,
    approvedBy: task.approvedBy,
    approvedAt: task.approvedAt,
    simulated: task.simulated,
    taskKind: task.taskKind ?? 'notice',
  };
}

function taskDetail(task) {
  return {
    ...taskBrief(task),
    source: {
      groupId: task.source.groupId, groupName: task.source.groupName, msgId: task.source.msgId, sentAt: task.source.sentAt,
    },
    extraction: {
      title: task.extraction.title,
      issuer: task.extraction.issuer,
      publishedAt: task.extraction.published_at,
      publishedText: task.extraction.published_text,
      deadlineAt: task.extraction.deadline_at,
      deadlineText: task.extraction.deadline_text,
      audiences: task.extraction.audiences,
      actions: task.extraction.actions,
      uncertainties: task.extraction.uncertainties,
    },
    model: task.model,
    adapterKind: task.adapterKind,
    routingNotes: task.routingNotes,
    deliveries: task.deliveries.map((d) => ({
      groupId: d.groupId, name: d.name, channelId: d.channelId, maxChars: d.maxChars, chars: d.chars,
      copyOrigin: d.copyOrigin, focus: d.focus, text: d.text, basis: d.basis,
      latest: d.latest ? {
        status: d.latest.status, msgId: d.latest.msgId, sentAt: d.latest.sentAt, operator: d.latest.operator,
        approvedBy: d.latest.approvedBy, attempt: d.latest.attempt, errorCode: d.latest.errorCode,
        errorMessage: d.latest.errorMessage, errorHint: d.latest.errorHint, retryable: d.latest.retryable,
      } : null,
    })),
    retryAvailable: task.retryAvailable,
    approvals: task.approvals.map((a) => ({ action: a.action, revision: a.revision, actor: a.actor, at: a.at, source: a.source })),
  };
}

function requireAuthorizedCounselorPrivateChat(exec, runtime) {
  const resolver = typeof runtime?.resolveQqSessionOrigin === 'function' ? runtime.resolveQqSessionOrigin : resolveQqSessionOrigin;
  const origin = resolver({ agentId: exec?.agent?.id });
  const allowed = runtime?.getCounselorOpenId?.();
  if (!origin || origin.scope !== 'c2c' || !allowed || origin.channelId !== allowed) {
    throw new WorkflowError('PRIVATE_APPROVAL_DENIED', '真实发送的确认/取消只能在已授权导员的 QQ 私聊会话中执行；当前不是该私聊，未对任务做任何更改。');
  }
  return origin;
}

function statusSummary(task) {
  const label = {
    pending_confirmation: '待导员确认（尚未发送）', cancelled: '已取消（未发送）', sending: '发送处理中',
    sent: '全部发送成功', partially_sent: '部分发送', send_failed: '发送失败', delivery_unknown: '送达结果未知',
  }[task.status] ?? task.status;
  const mode = task.simulated ? '模拟发送' : task.adapterKind === 'qq' ? '真实 QQ 群发送' : task.adapterKind === 'mixed' ? '混合渠道（含真实 QQ）' : `适配器 ${task.adapterKind}`;
  const lines = task.taskKind === 'counselor-direct'
    ? [`任务 ${task.id}｜导员本人定向原文发送｜${label}｜修订 v${task.revision}｜${mode}`, `目标群：${task.deliveries.map((d) => d.name).join('、')}`, '正文为导员原文，不经过模型抽取或改写，不追加来源行。']
    : [`任务 ${task.id}｜${label}｜修订 v${task.revision}｜${mode}`, `《${task.extraction.title}》`,
        `截止：${task.extraction.deadline_at ?? '未解析出确定时间'}（原文：${task.extraction.deadline_text || '未写明'}）`];
  for (const d of task.deliveries) {
    const a = d.latest;
    if (a?.status === 'sent') lines.push(`- ${d.name}：已发送，msg_id=${a.msgId}，时间=${a.sentAt}，操作人=${a.operator}${task.simulated ? '【模拟】' : ''}`);
    else if (a?.status === 'failed') lines.push(`- ${d.name}：失败 ${a.errorCode}（${a.errorMessage}）${a.retryable ? '，可仅重试失败项' : '，不可直接重试'}`);
    else if (a?.status === 'unknown') lines.push(`- ${d.name}：结果未知 ${a.errorCode}（${a.errorMessage}）——不会自动重发，请人工核实`);
    else lines.push(`- ${d.name}：${a?.status ?? '尚未尝试发送'}`);
  }
  if (task.retryAvailable) lines.push('可利用导员确认卡片上的“仅重试失败项”恢复；智能体工具不能发送或重试。');
  return lines.join('\n');
}

export function registerNotifyTools(ctx, { service, runtime }) {
  const tools = ctx.get('tools') ?? ctx.tools;
  if (!tools || typeof tools.register !== 'function') throw new Error('DSH tools 服务不可用');

  const output = {
    schema: { type: 'object', additionalProperties: true },
    render(_args, value) {
      const v = value && typeof value === 'object' ? value : {};
      return [{ type: 'text', text: typeof v.summary === 'string' ? v.summary : JSON.stringify(v) }];
    },
  };
  const make = ({ name, description, parameters, execute }) => ({
    name, description, parameters, output,
    async execute(args, exec) {
      try {
        return jsonSafe(await execute(assertArgs(args), exec));
      } catch (error) {
        throw errorToThrow(error);
      }
    },
  });

  const definitions = [
    make({
      name: 'notify_prepare',
      description: [
        '把一条上级群通知原文送入“辅导员通知分发”工作流：用当前 DSH 模型判断是否为通知并结构化抽取标题/发文单位/发布时间/截止时间/涉及对象/动作/目标群建议/不确定项，',
        '再按本地可编辑规则映射目标群、为每个群生成不同文案，写入 SQLite 并生成导员本地确认卡片。',
        '本工具永远不会发送消息；只有导员本人打开返回的 reviewUrl 并点击确认后才会经适配器发送。不要声称“已发送”，除非 notify_status 返回 sent。',
        '非通知会安静忽略且不落库。若用户只是询问规则/台账，不要调用本工具。仅用于上级群/转发的正式通知；导员本人自拟消息并指定群名定向发送请用 notify_prepare_direct。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          raw_text: { type: 'string', description: '上级群通知原文（不是摘要）。保留标题、日期、涉及对象、动作与发文单位。' },
          source_group_id: { type: 'string', description: '来源群的标识。真实 QQ 源群请使用收到的 group_openid；手动转发入口可省略。' },
          source_group_name: { type: 'string', description: '来源群的可读名称，可选。' },
          source_msg_id: { type: 'string', description: '若转发自 QQ 群且上下文给出了原消息 msg_id，请提供用于防重；不知道就省略，绝不猜测或编造。' },
          target_group_ids: { type: 'array', items: { type: 'string' }, description: '仅当用户已明确指定/修正目标群时传入，覆盖本地规则的初步建议；id 必须来自 notify_routes。' },
        },
        required: ['raw_text'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        let sourceGroupId = args.source_group_id;
        let sourceGroupName = args.source_group_name;
        if (!sourceGroupId) {
          const origin = resolveQqGroupOrigin({ agentId: exec?.agent?.id });
          if (origin) {
            sourceGroupId = origin.channelId;
            if (!sourceGroupName) {
              try {
                const matched = service.routesInfo().groups.find((g) => g.channelId === origin.channelId);
                sourceGroupName = matched?.name ?? `QQ群 ${origin.channelId.slice(0, 8)}…`;
              } catch { sourceGroupName = `QQ群 ${origin.channelId.slice(0, 8)}…`; }
            }
          }
        }
        const result = await service.prepare({
          rawText: args.raw_text,
          sourceGroupId,
          sourceGroupName,
          sourceMsgId: args.source_msg_id,
          targetGroupIds: args.target_group_ids,
        });
        if (result.ignored) return { ...result, summary: result.message };
        if (result.duplicate) return { ...result, summary: result.message };
        const targetNames = result.deliveries.map((d) => `${d.name}（${d.chars}/${d.maxChars}字）`).join('、') || '尚未选择目标群';
        if (!result.simulated) {
          const approvalCode = approvalCodeForTask(result.taskId);
          let privatePrompt = null;
          let promptError = null;
          try {
            if (typeof runtime?.notifyCounselor !== 'function') throw new WorkflowError('PRIVATE_PROMPT_UNAVAILABLE', '导员私聊确认通知通道尚未就绪');
            privatePrompt = await runtime.notifyCounselor(result.taskId);
          } catch (error) { promptError = error?.message ?? String(error); }
          const { reviewUrl: _localOnlyReviewUrl, ...safeResult } = result;
          const failText = promptError
            ? `私聊确认消息发送失败：${promptError}。尚未向目标群发送任何消息；请导员稍后在私聊中联系机器人查询/确认，或再发一次通知重试。`
            : '已通过机器人私聊把确认卡发给导员。请只简短告知用户“已提交导员确认”；不要在本群贴出文案、确认码或本地链接，也不要在群里替导员确认。';
          return {
            ...safeResult, approvalCode, privatePrompt: privatePrompt ? { sent: true, msgId: privatePrompt.msgId } : { sent: false, error: promptError },
            summary: [
              `已创建真实 QQ 待确认任务 ${result.taskId}（修订 v${result.revision}），确认码 ${approvalCode}。`,
              `模型：${result.model.kind === 'dsh-llm' ? `DSH 实时模型（${result.model.provider}/${result.model.model}）` : result.model.kind}。`,
              `拟定目标：${targetNames}。`,
              failText,
            ].join('\n'),
          };
        }
        const mode = '模拟发送（不连接真实 QQ）';
        const summary = [
          `已创建待确认任务 ${result.taskId}（修订 v${result.revision}），${mode}。`,
          `模型：${result.model.kind}${result.model.kind === 'dsh-llm' ? `（${result.model.provider}/${result.model.model}）` : ''}。`,
          `文案已生成：${targetNames}。`,
          result.uncertainties?.length ? `需要人工留意：${result.uncertainties.join('；')}` : '模型未标记额外不确定项，仍请核对原文。',
          `请导员本人打开本地确认卡片核对：${result.reviewUrl}`,
          result.simulated ? '确认前不会发送任何消息。你可以把卡片链接告诉用户，但不要替用户确认。' : '这是真实 QQ 发送任务：确认前不会发送任何消息。请把卡片链接告诉导员本人核对，绝不能替导员确认。',
        ].join('\n');
        return { ...result, summary };
      },
    }),
    make({
      name: 'notify_prepare_direct',
      description: [
        '仅在已授权导员的 QQ 私聊会话中可用：导员本人要求把自己的话/通知发到指定 QQ 目标群时，制作“导员原文定向群发”确认任务。',
        '当导员说“把下面这条发到××群：……”或“给××群发个通知：……”时调用。message_text 必须只包含要发到群里的完整原文，逐字保留导员给出的正文，不要改写、不要增删、不要加来源行，也不要把“发到××群”这句指令或你的解释放进正文。',
        'target_groups 必须是导员明确指定的一个或多个已配置目标群名称/简称/id；不确定就先用 notify_routes 查清或向导员询问，不得猜测、不得把上级来源群当目标群。',
        '本工具不直接发送：只创建 pending 定向任务并由机器人私聊导员发送确认卡；只有导员本人在私聊回复“确认发送 确认码”后才会真实发送。它不是上级通知的抽取/改写工具；上级/转发的正式通知用 notify_prepare。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          message_text: { type: 'string', description: '导员要求原样发到群里的完整正文；不含对机器人的发送指令、目标群说明或助手解释。' },
          target_groups: {
            type: 'array', minItems: 1, maxItems: 20, items: { type: 'string' },
            description: '导员明确指定的目标群名称、常用简称或本地路由 id；由代码精确解析，不接受“随便找个群”之类的猜测。',
          },
        },
        required: ['message_text', 'target_groups'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        requireAuthorizedCounselorPrivateChat(exec, runtime);
        const result = service.prepareCounselorDirect({
          content: args.message_text, targetGroupRefs: args.target_groups, actor: service.operator,
        });
        const targetNames = result.deliveries.map((d) => `${d.name}（${d.chars}/${d.maxChars}字）`).join('、');
        if (!result.simulated) {
          const approvalCode = approvalCodeForTask(result.taskId);
          let privatePrompt = null;
          let promptError = null;
          try {
            if (typeof runtime?.notifyCounselor !== 'function') throw new WorkflowError('PRIVATE_PROMPT_UNAVAILABLE', '导员私聊确认通知通道尚未就绪');
            privatePrompt = await runtime.notifyCounselor(result.taskId);
          } catch (error) { promptError = error?.message ?? String(error); }
          const { reviewUrl: _localOnlyReviewUrl, ...safeResult } = result;
          const failText = promptError
            ? `私聊确认消息发送失败：${promptError}。任务仍是待确认，尚未向任何目标群发送；请勿在未确认的情况下声称已发送。`
            : '已在本私聊通过机器人发出确认卡。请等待导员本人回复确认码；不要代替导员确认，也不要在未确认前声称已发送。';
          return {
            ...safeResult, approvalCode,
            privatePrompt: privatePrompt ? { sent: true, msgId: privatePrompt.msgId } : { sent: false, error: promptError },
            summary: [
              `已创建导员本人定向发送待确认任务 ${result.taskId}（修订 v${result.revision}），确认码 ${approvalCode}。`,
              `目标群：${targetNames}。正文按导员原文逐字锁定，工作流未再调用模型抽取/改写，未追加来源行。`,
              failText,
            ].join('\n'),
          };
        }
        return {
          ...result,
          summary: [
            `已创建导员定向发送模拟任务 ${result.taskId}（修订 v${result.revision}，${result.model.kind}）。`,
            `目标群：${targetNames}。正文为导员原文，当前只模拟发送，不连接真实 QQ。`,
            '真实发送路径不会把模拟任务发出；请在真实路由下使用。',
          ].join('\n'),
        };
      },
    }),
    make({
      name: 'notify_status',
      description: '查询通知分发任务与台账状态。传 task_id 返回该任务的抽取字段（回答“截止时间是什么”）、每个目标群的路由依据（回答“为什么发这个群”）、各群当前文案与逐群发送回执/错误（模拟 msg_id）。不传 task_id 返回最近任务摘要。只读，不发送。',
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: 'notify_prepare 返回的任务 id，例如 task_…。' },
          limit: { type: 'integer', minimum: 1, maximum: 50, description: '未传 task_id 时最多返回多少条最近任务，默认 10。' },
        },
        additionalProperties: false,
      },
      async execute(args) {
        if (args.task_id !== undefined) {
          const task = service.getTask(String(args.task_id));
          return { task: taskDetail(task), summary: statusSummary(task) };
        }
        const tasks = service.listTasks({ limit: args.limit }).map((r) => ({
          taskId: r.id, status: r.status, revision: r.current_revision, title: r.title, issuer: r.issuer,
          deadlineAt: r.deadline_at, deadlineText: r.deadline_text, approvedRevision: r.approved_revision,
          approvedBy: r.approved_by, approvedAt: r.approved_at, simulated: r.simulated, adapterKind: r.adapter_kind,
        }));
        const summary = tasks.length
          ? `最近 ${tasks.length} 条任务：\n` + tasks.map((t) => `- ${t.taskId}｜${t.status}｜${t.simulated ? '模拟' : t.adapterKind === 'qq' ? '真实 QQ' : t.adapterKind === 'mixed' ? '混合渠道' : t.adapterKind}｜《${t.title}》`).join('\n')
          : '当前还没有通知分发任务。';
        return { tasks, summary };
      },
    }),
    make({
      name: 'notify_revise',
      description: [
        '根据导员在对话中的要求，修改一个“待确认”任务的目标群或分群文案：可传新的 target_group_ids 和/或 copies 完整文案映射。',
        '普通上级通知任务：若新增目标群但未在 copies 提供文案，会用模型为该群生成，系统会追加来源行。导员本人定向群发任务（taskKind=counselor-direct）：copies 是新的完整原文，系统逐字保留、不改写/不追来源行，新增目标群未给 copies 时沿用导员原文，不调用模型。',
        '修改只生成新修订、轮换确认链接/令牌并让旧确认失效；真实任务会重新私聊导员确认卡，仍需本人重新确认，绝不发送。',
        '已经确认、正在发送、已完成或已取消的任务不可修改。调用后把新 reviewUrl 告诉导员。',
      ].join(''),
      parameters: {
        type: 'object',
        properties: {
          task_id: { type: 'string', description: '待确认任务 id。' },
          target_group_ids: { type: 'array', items: { type: 'string' }, description: '修订后的完整目标群 id 列表（替换而不是追加）；省略则保持当前目标群。' },
          copies: { type: 'object', additionalProperties: { type: 'string' }, description: '可选：目标群 id → 完整新文案/原文。仅可包含本次选中的群；普通通知系统追加来源行，导员定向任务则逐字保留（不追加来源行）。' },
        },
        required: ['task_id'],
        additionalProperties: false,
      },
      async execute(args) {
        const result = await service.revise(String(args.task_id), {
          targetGroupIds: args.target_group_ids, copies: args.copies, source: 'agent-tool', actor: service.operator,
        });
        if (!result.changed) return { ...result, summary: result.message };
        const current = service.getTask(result.taskId);
        if (!current.simulated) {
          let prompt = null;
          let promptError = null;
          try { prompt = await runtime.notifyCounselor(result.taskId); } catch (error) { promptError = error?.message ?? String(error); }
          const { reviewUrl: _localOnlyReviewUrl, ...safeResult } = result;
          return {
            ...safeResult, approvalCode: approvalCodeForTask(result.taskId), privatePrompt: prompt ? { sent: true, msgId: prompt.msgId } : { sent: false, error: promptError },
            summary: [
              `任务 ${result.taskId} 已保存为修订 v${result.revision}（旧版本 v${result.previousRevision} 已失效）。`,
              promptError ? `更新后的私聊确认消息发送失败：${promptError}` : '已把更新后的确认卡重新私聊发给导员，旧文案不再具有确认效力；尚未发送到目标群。',
              ...result.deliveries.map((d) => `- ${d.name}：${d.chars}/${d.maxChars} 字`),
            ].join('\n'),
          };
        }
        const lines = [
          `任务 ${result.taskId} 已保存为修订 v${result.revision}（旧版本 v${result.previousRevision} 已失效）。`,
          result.message,
          `请导员打开新的确认卡片重新核对：${result.reviewUrl}`,
          ...result.deliveries.map((d) => `- ${d.name}：${d.chars}/${d.maxChars} 字，${d.basis.map((b) => b.explanation).join('；')}`),
        ];
        return { ...result, summary: lines.join('\n') };
      },
    }),
    make({
      name: 'notify_cancel',
      description: '取消一个“待确认”的通知分发任务。取消后不会发送任何消息，也不能再确认或修改；已确认/发送中的任务不能通过本工具取消。幂等，不发送。',
      parameters: {
        type: 'object', properties: { task_id: { type: 'string', description: '待取消的任务 id。' } }, required: ['task_id'], additionalProperties: false,
      },
      async execute(args) {
        const result = service.cancel(String(args.task_id), { actor: service.operator, source: 'agent-tool' });
        return { ...result, summary: `${result.message}（任务 ${result.taskId}）` };
      },
    }),
    make({
      name: 'notify_review_link',
      description: '为已有任务生成一张新的本地确认卡片链接，同时使旧链接失效。仅用于导员遗失链接或需要重新打开卡片；不会自动确认或发送，已发送/已取消任务的新链接是只读结果页。',
      parameters: {
        type: 'object', properties: { task_id: { type: 'string', description: '任务 id。' } }, required: ['task_id'], additionalProperties: false,
      },
      async execute(args) {
        const result = service.rotateReviewToken(String(args.task_id));
        return { ...result, summary: `已生成任务 ${result.taskId} 的新确认卡片链接（旧链接失效）：${result.reviewUrl}\n${result.note}` };
      },
    }),
    make({
      name: 'notify_routes',
      description: '只读查看本地可编辑的群路由配置：所有源群/目标群（id、模拟或真实渠道、长度上限、风格要求、是否允许主动发言）以及规则（id、启用状态、匹配词、目标群、依据）。回答“为什么发这个群/有哪些群/怎么改规则”时使用；修改规则请编辑返回的 editableFile 后再次调用即可生效，无需重装。',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async execute() {
        const info = service.routesInfo();
        const targets = info.groups.filter((g) => g.kind === 'target');
        const lines = [
          `本地路由配置：${info.source}（规则 ${info.rules.length} 条，目标群 ${targets.length} 个）。`,
          ...targets.map((g) => `- ${g.id}｜${g.name}｜渠道 ${g.channelId}（${g.adapter}）｜上限 ${g.maxChars} 字｜主动发言${g.proactiveAllowed ? '已允许' : '未允许'}`),
          ...info.rules.map((r) => `- 规则 ${r.id}｜${r.enabled ? '启用' : '停用'}｜${r.name}｜命中 ${r.matchAny.join(' / ')} → ${r.targets.join('、')}`),
          info.editable ? `如需调整，编辑 ${info.source} 后下一次调用即按新配置生效；已生成的卡片仍保留其快照。` : '当前路由由内存配置提供，未绑定可编辑文件。',
        ];
        return { ...info, summary: lines.join('\n') };
      },
    }),
    make({
      name: 'notify_private_confirm',
      description: '仅当当前 DSH Agent 是由已授权导员的 QQ 私聊会话发起，且导员在私聊中明确说出“确认发送”时调用。可传私聊确认卡的确认码；如导员只说“确认发送”且只有一条待确认真实 QQ 任务可省略 code。工具会校验来源私聊 OpenID、确认码、待确认状态并由同一状态机真实发送；在群聊或桌面会话调用会被拒绝，不会发送。绝不可在群聊或替导员调用。',
      parameters: {
        type: 'object',
        properties: { code: { type: 'string', description: '导员私聊确认卡上的 6 位纯数字确认码（字符串）或完整任务 id；仅有一条待确认真实 QQ 任务时可由导员自然语言确认而省略。' } },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const origin = requireAuthorizedCounselorPrivateChat(exec, runtime);
        const result = await service.confirmFromPrivateChat({ code: args.code, actor: service.operator });
        const task = result.task;
        const lines = [];
        if (result.alreadyHandled) lines.push(`任务 ${task.id} 此前已处理，本次没有重复发送。当前状态：${task.status}。`);
        else if (task.status === 'sent') {
          lines.push('已确认并真实发送成功。');
          for (const d of task.deliveries) if (d.latest?.status === 'sent') lines.push(`- ${d.name}：已发送，QQ msg_id=${d.latest.msgId}，时间=${d.latest.sentAt}，操作人=${d.latest.operator}`);
        } else {
          lines.push(`已确认并尝试发送，结果为：${task.status}。`);
          for (const d of task.deliveries) {
            const a = d.latest;
            if (a?.status === 'sent') lines.push(`- ${d.name}：已发送，msg_id=${a.msgId}`);
            else if (a) lines.push(`- ${d.name}：${a.status} ${a.errorCode ?? ''} ${a.errorMessage ?? ''} ${a.errorHint ?? ''}`.trim());
            else lines.push(`- ${d.name}：尚未尝试`);
          }
        }
        return { ...result, approvedFromOpenid: origin.channelId, summary: lines.join('\n') };
      },
    }),
    make({
      name: 'notify_private_cancel',
      description: '仅当当前 Agent 是已授权导员的 QQ 私聊会话，且导员明确回复“取消发送/取消分发”时调用。按确认码取消对应待确认真实 QQ 任务；只在私聊鉴权通过时生效，绝不发送目标群消息。',
      parameters: {
        type: 'object',
        properties: { code: { type: 'string', description: '导员私聊确认卡上的 6 位纯数字确认码（字符串）或完整任务 id；仅有一条待确认真实 QQ 任务时可省略。' } },
        additionalProperties: false,
      },
      async execute(args, exec) {
        requireAuthorizedCounselorPrivateChat(exec, runtime);
        const result = service.cancelFromPrivateChat({ code: args.code, actor: service.operator });
        return { ...result, summary: `已取消任务 ${result.taskId}，不会向目标群发送任何消息。` };
      },
    }),
  ];
  for (const definition of definitions) {
    ctx.effect(() => tools.register(definition));
  }
}
