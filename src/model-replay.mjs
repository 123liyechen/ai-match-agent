import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { WorkflowError } from './errors.mjs';
import { normalizeDraft, normalizeExtraction } from './schema.mjs';

/**
 * 回放模型：完全确定、离线、可复现，只用于自动化测试和模拟演示。
 * 它不调用任何大模型；工具结果与界面会明确标注为 replay。
 */
export class ReplayModel {
  constructor(cases) {
    this.cases = cases.map((item) => ({ ...item, extraction: normalizeExtraction(item.extraction) }));
    this.calls = [];
  }

  static fromFile(file) {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    const base = dirname(resolve(file));
    const cases = data.cases.map((item) => (
      item.rawFile ? { ...item, rawText: readFileSync(resolve(base, item.rawFile), 'utf8') } : item
    ));
    return new ReplayModel(cases);
  }

  info() {
    return { kind: 'replay', provider: 'fixture', model: 'replay-v1', promptVersion: 'fixture', note: '离线回放，非实时模型调用' };
  }

  #find(rawText) {
    const normalized = String(rawText).replace(/\r\n/g, '\n').trim();
    const found = this.cases.find((item) => item.sampleId && normalized.includes(item.sampleId))
      ?? this.cases.find((item) => item.rawText && item.rawText.replace(/\r\n/g, '\n').trim() === normalized)
      ?? this.cases.find((item) => item.matchText && normalized.includes(item.matchText));
    if (!found) throw new WorkflowError('REPLAY_MISS', '回放模型没有找到对应的模拟通知样例；请使用 demo 样例或改用真实模型。');
    return found;
  }

  async extract(rawText) {
    this.calls.push('extract');
    return structuredClone(this.#find(rawText).extraction);
  }

  async draft({ extraction, targets }) {
    this.calls.push('draft');
    const item = this.cases.find((c) => c.extraction.is_notice && c.extraction.title === extraction.title);
    if (!item) throw new WorkflowError('REPLAY_MISS', '回放模型没有找到该通知的文案样例');
    const copies = [];
    for (const target of targets) {
      const text = item.copies?.[target.groupId];
      if (typeof text !== 'string') throw new WorkflowError('REPLAY_MISS', `回放样例缺少 ${target.groupId} 的文案`);
      copies.push({ group_id: target.groupId, text, focus: target.styleHint ? '按群风格回放' : '回放' });
    }
    for (const target of targets) {
      const raw = copies.find((c) => c.group_id === target.groupId).text;
      if (raw.length > target.maxChars) throw new WorkflowError('MODEL_BAD_OUTPUT', `回放文案超过 ${target.groupId} 长度上限`);
    }
    return normalizeDraft({ copies }, targets);
  }
}
