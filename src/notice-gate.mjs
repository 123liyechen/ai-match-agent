import { resolveQqSessionOrigin } from './qq-origin.mjs';
import { sha256 } from './util.mjs';

/**
 * 真实 QQ 群消息的确定性入口闸门。
 *
 * 这里不调用模型：只有「群/发送者路由允许 + 官方消息信封可解析 + 文本具有明确
 * 正式通知特征（或导员显式 #通知 触发）」的消息，才会交给 WorkflowService；
 * 模型只负责已被放行的通知候选的语义判断/抽取。普通闲聊、其他群和格式不明的
 * 消息在进入工作流前被丢弃，不生成任务，也不向群发送任何回复。
 */

export const EXPLICIT_NOTICE_TRIGGER = /^#通知(?:分发)?[\s:：]*/u;
export const MAX_NOTICE_CHARS = 20000;

const TITLE_KEYWORD = /(?:通知|公告|通告|提醒|须知|公示|方案|意见|细则|办法|安排|提示|倡议书|公开信)/u;
const TITLE_SUFFIX = /(?:通知|公告|通告|提醒|须知|公示|方案|意见|细则|办法|安排|提示|倡议书|公开信)[。.!！]*$/u;
const SALUTATION = /^(?:各位|各班|各学院|各年级|各班级|各团支部|各党支部|各科室|各部门|全体|所有|亲爱的|尊敬的|20\d{2}级|本科生|研究生|同学们|老师们|辅导员|老师|同学|学生)[^\n]{0,28}[：:]$/u;
const DIRECTIVE = /请(?!问)|须|需(?:要)?|务必|负责|要求|组织|开展|举办|召开|提交|报送|上报|填写|参加|报名|转发|汇总|统计|收集|准备|领取|办理|登记|缴纳|上交|交至|完成|落实|观看|学习|下载|安装|关注|申报|申请|核对|确认/u;
const TIME_CUE = /(?:(?:\d{1,4}\s*[年./-]\s*)?\d{1,2}\s*月\s*\d{1,2}\s*[日号])|(?:\d{1,2}\s*[时点]\s*(?:\d{1,2}\s*分?)?)|(?:\d{1,2}[:：]\d{2})|(?:(?:本|下|这)?(?:周|星期)[一二三四五六日天])|(?:今[天日晚]|明[天日晚]|上午|下午|晚上|中午)|(?:截止|截至)|(?:之前|以前)|(?:前完成|前提交|前报送|前上报|前交|前报)|(?:限期|期限|即日起)/u;
const ISSUER = /(?:办公室|工作部|工作处|学生处|学工处|教务处|研究生院|研究院|团委|团总支|党总支|党委|党支部|委员会|学生会|研究生会|学校|学院|中心|领导小组|秘书处)[（(]?[^。！？!?]{0,16}[）)]*$/u;
const AUDIENCE = /(?:20\d{2}\s*级|本科生|研究生|硕士研究生|博士研究生|学生干部|班长|班委|团支部|全体|各班|各学院|同学|老师|辅导员|党员|团员|教职工|初中生|高中生)/u;

export function normalizeIngressText(value) {
  return String(value ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\u200B-\u200D\u2060\uFEFF]/gu, '')
    .replace(/\u00A0/g, ' ')
    .trim();
}

function looksLikeTitle(firstLine) {
  const line = firstLine.replace(/^[\s\-—_*•·]+/u, '').trim();
  if (TITLE_KEYWORD.test(line) && /^[【\[《][^】\]》\n]{1,100}[】\]》]/u.test(line)) return true;
  if (line.length <= 100 && TITLE_SUFFIX.test(line) && !/^(?:通知|提醒)(?:一下|大家|各位)/u.test(line)) return true;
  return false;
}

function looksLikeIssuer(lines) {
  return lines.slice(-4).some((line) => line.length <= 70 && ISSUER.test(line.replace(/[。.!！]+$/u, '')));
}

function hasDirective(text) {
  return DIRECTIVE.test(text);
}

function hasTimeCue(text) {
  return TIME_CUE.test(text);
}

function hasAudienceCue(lines, text) {
  return lines.some((line) => line.length <= 70 && SALUTATION.test(line)) || AUDIENCE.test(text);
}

/**
 * 纯函数：判断文本是否是「允许调用模型的正式通知候选」。
 * 返回 accepted/candidate、稳定原因码、是否需要剥离显式触发前缀以及可观测信号；
 * 不返回或记录原文。
 */
export function classifyInboundNotice(value) {
  const normalized = normalizeIngressText(value);
  if (!normalized) return { candidate: false, code: 'empty', trigger: false, text: '' };
  if (normalized.length > MAX_NOTICE_CHARS) {
    return { candidate: false, code: 'too_long', trigger: false, text: '' };
  }

  let text = normalized;
  let trigger = false;
  const triggerMatch = EXPLICIT_NOTICE_TRIGGER.exec(text);
  if (triggerMatch) {
    trigger = true;
    text = text.slice(triggerMatch[0].length).trim();
    if (!text) return { candidate: false, code: 'trigger_without_body', trigger: true, text: '' };
    if (text.length > MAX_NOTICE_CHARS) return { candidate: false, code: 'too_long', trigger: true, text: '' };
    return {
      candidate: true,
      code: 'explicit_trigger',
      trigger: true,
      text,
      signals: { explicitTrigger: true, chars: text.length },
    };
  }

  if (text.length < 18) return { candidate: false, code: 'too_short', trigger: false, text: '' };

  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  if (lines.length === 0) return { candidate: false, code: 'empty', trigger: false, text: '' };
  const firstLine = lines[0];
  const signals = {
    title: looksLikeTitle(firstLine),
    salutation: lines.slice(0, 4).some((line) => SALUTATION.test(line)),
    directive: hasDirective(text),
    time: hasTimeCue(text),
    issuer: looksLikeIssuer(lines),
    audience: hasAudienceCue(lines, text),
  };
  const score = Object.values(signals).filter(Boolean).length;
  const base = { trigger: false, text, signals, score };

  // 有正式标题、明确行动与时间/落款：正式通知候选。
  if (signals.title && signals.directive && (signals.time || signals.issuer) && score >= 3) {
    return { ...base, candidate: true, code: 'formal_title' };
  }
  // 无标题但「抬头称呼 + 行动 + 时间 + 落款/受众」齐全：例如样例中的简短口头通知。
  if (signals.salutation && signals.directive && signals.time && (signals.issuer || signals.audience) && score >= 3) {
    return { ...base, candidate: true, code: 'formal_salutation' };
  }
  // 无标题无称呼但「行动 + 时间 + 落款 + 明确受众」齐全：只用于较完整的正式正文。
  if (signals.directive && signals.time && signals.issuer && signals.audience && score >= 4) {
    return { ...base, candidate: true, code: 'formal_body' };
  }
  return { ...base, candidate: false, code: score >= 3 ? 'uncertain_ignored' : 'not_notice_like' };
}

/**
 * 只解析官方 dsh-qqbot 0.5.6 群入站给 DSH agent 的文本信封：
 *   [发送者昵称 (sender_openid)] 原始文本
 * 引用/历史消息由官方插件放在前面的块中，只取 [Current message] 后当前行。
 * 解析失败返回 null（fail-closed：不猜原文、不把整段信封模型化）。
 */
export function parseOfficialQqGroupMessage(message) {
  if (!message || message.role !== 'user') return null;
  const rawContent = Array.isArray(message.content)
    ? message.content.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text).join('\n')
    : typeof message.content === 'string' ? message.content : '';
  let body = rawContent.replace(/\r\n?/g, '\n').trim();
  if (!body || body.startsWith('[Chat history begins]')) return null;
  const currentMarker = '[Current message]\n';
  const currentIndex = body.lastIndexOf(currentMarker);
  if (currentIndex !== -1) body = body.slice(currentIndex + currentMarker.length).trim();
  if (body.startsWith('[Quoted message begins]')) return null;

  const envelope = /^\[([\s\S]+?) \(([^()\n]{1,200})\)\] ([\s\S]+)$/u.exec(body);
  if (!envelope) return null;
  const rawText = envelope[3].replace(/\s*\(@you\)\s*$/u, '').trim();
  if (!rawText) return null;
  return { rawText, senderName: envelope[1].slice(0, 120), senderId: envelope[2] };
}

function shortHash(value) {
  return sha256(String(value ?? '')).slice(0, 16);
}

function errorFields(error) {
  return { code: error?.code ?? 'ERROR', message: String(error?.message ?? error).slice(0, 200) };
}

/**
 * 返回可用于 DSH `agent/pre-step` waterfall 的处理器，并暴露可直接单测的 process()。
 *
 * 对任何解析为官方 QQ 群来源的 Agent 回合，处理器都返回 `{kind:'enter',messages:[]}`：
 * 不调用 `next()`（next 会附运行时上下文并进入模型），未领取任何模型调用；
 * DSH 以 `completed` 关闭空回合，官方 QQ 插件因此不会拿到可发送的 assistant 文本。
 * 非群/未知来源的会话（包括导员的 c2c 确认私聊）原样放行给后续处理器。
 */
export function createQqGroupIngressGuard({ service, runtime, logger, resolveOrigin = resolveQqSessionOrigin, bindingManager = null }) {
  if (!service || typeof service.prepare !== 'function' || typeof service.currentRoutes !== 'function') {
    throw new Error('qq ingress guard 需要 WorkflowService');
  }
  if (!logger) throw new Error('qq ingress guard 需要 logger');
  if (bindingManager && typeof bindingManager.processInbound !== 'function') throw new Error('qq ingress guard 的 bindingManager 无效');

  async function process(payload, origin) {
    const agentId = payload?.agent?.id;
    const outcomes = [];
    const normalMessages = [];
    for (const message of Array.isArray(payload?.messages) ? payload.messages : []) {
      if (!message || message.role !== 'user') continue;
      const parsed = parseOfficialQqGroupMessage(message);
      if (parsed && bindingManager) {
        let binding;
        try {
          binding = await bindingManager.processInbound({ rawText: parsed.rawText, senderId: parsed.senderId, groupOpenid: origin.channelId });
        } catch (error) {
          // 绑定流程自身异常也只能静默忽略，绝不能把疑似口令/配置消息交给模型。
          logger.error('qq_route_binding_failed', errorFields(error));
          outcomes.push({ outcome: 'error', reason: 'route_binding_failed' });
          continue;
        }
        if (binding) {
          outcomes.push({
            outcome: 'route_binding', result: {
              outcome: binding.outcome, reason: binding.reason ?? null,
              role: binding.role ?? null, audience: binding.audience ?? null,
            },
          });
          continue;
        }
      }
      normalMessages.push({ message, parsed });
    }
    if (normalMessages.length === 0) return outcomes;

    let routes;
    try {
      routes = service.currentRoutes();
    } catch (error) {
      logger.warn('qq_group_ignored', { reason: 'routes_unavailable', ...errorFields(error) });
      return outcomes;
    }
    if (bindingManager && typeof bindingManager.isRoutingReady === 'function'
      && !bindingManager.isRoutingReady(routes) && routes.groups.some((group) => group.adapter === 'qq')) {
      logger.info('qq_group_ignored', { reason: 'binding_incomplete', groupHash: shortHash(origin.channelId) });
      return outcomes;
    }
    const source = routes.groups.find((group) => group.kind === 'source' && group.adapter === 'qq' && group.channelId === origin.channelId);
    if (!source) {
      logger.info('qq_group_ignored', { reason: 'not_allowed_source', groupHash: shortHash(origin.channelId) });
      return outcomes;
    }

    for (const { message, parsed } of normalMessages) {
      if (!parsed) {
        logger.info('qq_group_ignored', { reason: 'unrecognized_message_envelope', group: source.id });
        outcomes.push({ outcome: 'ignored', reason: 'unrecognized_message_envelope' });
        continue;
      }
      if (typeof message.id !== 'string' || !message.id.trim() || message.id.length > 250) {
        logger.warn('qq_group_ignored', { reason: 'missing_stable_message_id', group: source.id });
        outcomes.push({ outcome: 'ignored', reason: 'missing_stable_message_id' });
        continue;
      }
      const verdict = classifyInboundNotice(parsed.rawText);
      if (!verdict.candidate) {
        logger.info('qq_group_ignored', { reason: verdict.code, group: source.id, signals: verdict.signals ?? null });
        outcomes.push({ outcome: 'ignored', reason: verdict.code });
        continue;
      }

      const sourceMsgId = `dsh-msg:${message.id.trim()}`;
      let prepared;
      try {
        prepared = await service.prepare({
          rawText: verdict.text,
          sourceGroupId: origin.channelId,
          sourceGroupName: source.name,
          sourceMsgId,
          sourceSenderId: parsed.senderId,
        });
      } catch (error) {
        logger.error('qq_group_prepare_failed', { group: source.id, reason: verdict.code, ...errorFields(error) });
        outcomes.push({ outcome: 'error', reason: verdict.code });
        continue;
      }
      if (prepared.ignored) {
        outcomes.push({ outcome: 'ignored', reason: 'model_not_notice' });
        continue;
      }
      if (prepared.duplicate) {
        logger.info('qq_group_duplicate_ignored', { taskId: prepared.taskId, group: source.id });
        outcomes.push({ outcome: 'duplicate', taskId: prepared.taskId });
        continue;
      }

      logger.info('qq_group_notice_accepted', {
        taskId: prepared.taskId, revision: prepared.revision, group: source.id,
        trigger: verdict.trigger, reason: verdict.code, simulated: prepared.simulated, agentHash: shortHash(agentId),
      });
      if (prepared.simulated) {
        outcomes.push({ outcome: 'prepared', taskId: prepared.taskId, simulated: true });
        continue;
      }
      try {
        if (typeof runtime?.notifyCounselor !== 'function') throw new Error('notice counselor prompt channel is unavailable');
        await runtime.notifyCounselor(prepared.taskId);
      } catch (error) {
        logger.error('qq_group_private_prompt_failed', { taskId: prepared.taskId, ...errorFields(error) });
      }
      outcomes.push({ outcome: 'prepared', taskId: prepared.taskId, simulated: false });
    }
    return outcomes;
  }

  async function handle(payload, next) {
    let origin = null;
    try {
      origin = resolveOrigin({ agentId: payload?.agent?.id });
    } catch (error) {
      logger.warn('qq_group_origin_lookup_failed', errorFields(error));
      // 来源映射读取异常时不能把未知来源继续交给模型（fail-closed）：空回合即可，不产生回复。
      return { kind: 'enter', messages: [] };
    }
    if (!origin || origin.scope !== 'group') return next();
    try {
      await process(payload, origin);
    } catch (error) {
      logger.error('qq_group_ingress_failed', errorFields(error));
    }
    // 所有 QQ 群回合都由确定性入口接管；空 enter 不进入模型且不会产生可发回的 assistant 文本。
    return { kind: 'enter', messages: [] };
  }

  return { handle, process };
}
