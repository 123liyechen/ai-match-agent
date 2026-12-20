import { WorkflowError } from './errors.mjs';
import { PROMPT_VERSION, DRAFT_SYSTEM, EXTRACTION_SYSTEM, buildDraftPrompt, buildExtractionPrompt } from './prompts.mjs';
import { normalizeDraft, normalizeExtraction, parseJsonResponse } from './schema.mjs';
import { countChars, normalizedCopy } from './copy.mjs';

function errorText(error) {
  if (!(error instanceof Error)) return String(error);
  return `${error.name}: ${error.message}`;
}

/**
 * 使用 DSH 运行中的 ctx.llm 服务（当前账号模型），不读取/保存任何 API Key。
 * 仅使用 ctx.llm.stream 的公开调用形态，不导入 DSH 内部包，降低版本耦合。
 */
export class DshLlmModel {
  constructor({ llm, provider, model, maxAttempts = 2, maxTokens = 6000, timeoutMs = 180000, logger, now = () => new Date() }) {
    if (!llm || typeof llm.stream !== 'function') throw new Error('DshLlmModel 需要 ctx.llm');
    this.llm = llm;
    this.provider = provider;
    this.model = model;
    this.maxAttempts = maxAttempts;
    this.maxTokens = maxTokens;
    this.timeoutMs = timeoutMs;
    this.logger = logger;
    this.now = now;
  }

  info() {
    return { kind: 'dsh-llm', provider: this.provider, model: this.model, promptVersion: PROMPT_VERSION };
  }

  async complete({ system, prompt, maxTokens = this.maxTokens, signal }) {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let text = '';
    let finishKind;
    let finishFailure;
    try {
      for await (const chunk of this.llm.stream({
        provider: this.provider,
        model: this.model,
        system,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens,
        signal: combined,
      })) {
        if (chunk?.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text;
        else if (chunk?.type === 'block-end' && text.length === 0 && chunk.block?.type === 'text') text += chunk.block.text;
        else if (chunk?.type === 'finish') {
          finishKind = chunk.reason?.kind;
          finishFailure = chunk.reason?.failure;
        }
      }
    } catch (error) {
      const message = timeout.aborted ? `模型调用超时（${this.timeoutMs}ms）` : `模型调用异常：${errorText(error)}`;
      throw new WorkflowError('MODEL_CALL_FAILED', message, { cause: error });
    }
    if (finishKind === 'error' || finishKind === 'aborted') {
      throw new WorkflowError('MODEL_CALL_FAILED', `模型调用失败：${finishFailure?.code ?? 'UNKNOWN'} ${finishFailure?.message ?? ''}`.trim());
    }
    if (finishKind === 'max-tokens') {
      throw new WorkflowError('MODEL_TRUNCATED', '模型输出达到长度上限，未得到完整 JSON');
    }
    if (!text.trim()) throw new WorkflowError('MODEL_EMPTY', '模型未返回文本');
    return text.trim();
  }

  async generateJson({ system, buildPrompt, normalize, signal, maxTokens = this.maxTokens }) {
    let lastError;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      try {
        const raw = await this.complete({
          system,
          prompt: buildPrompt(attempt === 1 ? '' : `\n\n上一次输出未通过校验：${lastError.message}。请重新输出完整、合法的 JSON。`),
          maxTokens,
          signal,
        });
        return normalize(parseJsonResponse(raw));
      } catch (error) {
        lastError = error;
        this.logger?.warn('model_attempt_failed', { provider: this.provider, model: this.model, attempt, code: error.code ?? 'BAD_JSON', message: String(error.message).slice(0, 240) });
        if (error.code === 'MODEL_CALL_FAILED' || error.code === 'MODEL_TRUNCATED' || error.code === 'MODEL_EMPTY') {
          if (attempt >= this.maxAttempts) throw error;
        }
      }
    }
    throw new WorkflowError('MODEL_BAD_OUTPUT', `模型连续 ${this.maxAttempts} 次未返回可用 JSON：${lastError?.message}`, { cause: lastError });
  }

  async extract(rawText, context = {}) {
    const now = this.now().toISOString();
    return this.generateJson({
      system: EXTRACTION_SYSTEM,
      buildPrompt: (retry) => buildExtractionPrompt(rawText, { ...context, now }) + retry,
      normalize: normalizeExtraction,
      signal: context.signal,
    });
  }

  async draft({ extraction, targets, rawText, footerFor, signal }) {
    return this.generateJson({
      system: DRAFT_SYSTEM,
      buildPrompt: (retry) => buildDraftPrompt({ extraction, targets, rawText, footerFor }) + retry,
      normalize: (value) => {
        const copies = normalizeDraft(value, targets);
        const seen = new Set();
        for (const target of targets) {
          const item = copies[target.groupId];
          const finalText = `${item.text.trim()}\n\n${footerFor(target)}`;
          if (countChars(finalText) > target.maxChars) {
            throw new WorkflowError('MODEL_BAD_OUTPUT', `群 ${target.groupId} 的文案含来源行共 ${countChars(finalText)} 字，超过上限 ${target.maxChars} 字`);
          }
          const fingerprint = normalizedCopy(finalText);
          if (seen.has(fingerprint)) throw new WorkflowError('MODEL_BAD_OUTPUT', '不同目标群得到了相同文案，必须按群风格分别撰写');
          seen.add(fingerprint);
        }
        return copies;
      },
      signal,
    });
  }
}
