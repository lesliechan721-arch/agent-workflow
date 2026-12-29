import { getOptionCandidateIds, isDimensionVisible } from './choices.mjs';
import { describeTargetShort } from './snapshot.mjs';
import {
  escapeMarkdownCaption,
  escapeMarkdownFilename,
  escapeMarkdownQuote,
  escapeRegExp,
  formatCandidateDisplay,
  formatCandidateShort,
  kindLabel,
} from './utils.mjs';

const MOVE_RELATION_LABELS = {
  before: '放到前面',
  after: '放到后面',
  inside: '移入内部',
  'to-area': '移到此区域',
};

export function formatPreferenceSummary(preference, candidates) {
  if (!preference || preference.status === 'unanswered') return '未选';
  if (preference.status === 'deferred') return '暂不选';
  if (preference.status === 'none_fit') return '都不合适';
  return (preference.candidateIds || [])
    .map((id) => formatCandidateDisplay(id, candidates))
    .join(' + ');
}

function formatMoveTargetSummary(target) {
  if (!target) return '';
  if (target.kind === 'area' && target.rect) {
    const r = target.rect;
    const scrollPart = target.scroll ? `, scroll=(${target.scroll.x}, ${target.scroll.y})` : '';
    return `区域 (x=${r.x}, y=${r.y}, ${r.w}×${r.h}px${scrollPart})`;
  }
  const text = target.text ? ` "${target.text}"` : '';
  const details = [];
  if (target.selectorHint) details.push(target.selectorHint);
  if (target.stableId) details.push(`stableId=${target.stableId}`);
  if (target.sourceRef) details.push(`sourceRef=${target.sourceRef}`);
  if (target.rect) details.push(`x=${target.rect.x}, y=${target.rect.y}, ${target.rect.w}×${target.rect.h}px`);
  return `${target.tag || 'element'}${text}${details.length > 0 ? ` (${details.join('; ')})` : ''}`;
}

function formatOptionLabel(opt) {
  const missing = getOptionCandidateIds(opt).slice();
  let prefix = opt.label;
  while (missing.length) {
    const index = missing.findIndex((id) => {
      const match = new RegExp('^(?:方案\\s*)?' + escapeRegExp(id) + '(?=$|[^a-zA-Z0-9_])', 'i').exec(prefix);
      if (!match) return false;
      prefix = prefix.slice(match[0].length);
      return true;
    });
    if (index < 0) break;
    missing.splice(index, 1);
    const separator = /^\s*[/、,，]\s*/.exec(prefix);
    if (!separator) break;
    prefix = prefix.slice(separator[0].length);
  }
  return missing.length ? opt.label + '（' + missing.map((id) => formatCandidateShort(id)).join(' / ') + '）' : opt.label;
}

function formatChoiceAnswerSummary(dim, answer) {
  if (!answer || answer.status === 'unanswered') return '未选';
  if (answer.status === 'deferred') return '暂不选';
  if (answer.status === 'none_fit') return '都不合适';
  if (answer.status === 'preferred') {
    const optMap = new Map((dim?.options || []).map((opt) => [opt.id, opt]));
    return (answer.optionIds || []).map((id) => optMap.has(id) ? formatOptionLabel(optMap.get(id)) : id).join(' + ');
  }
  return '未选';
}

export function buildOfflineMarkdown(payload) {
  const candidates = payload.candidates || null;
  const lines = [];
  lines.push(`# Web Feedback 反馈导出${payload.title ? `：${escapeMarkdownCaption(payload.title)}` : ''}`);
  lines.push('');
  lines.push('> 说明：本导出仅用于反馈收集（`feedback-only`），不代表接受或定稿。');
  lines.push('');
  lines.push(`- 来源：${escapeMarkdownCaption(payload.source)}`);
  if (payload.revision) lines.push(`- 版本：${escapeMarkdownCaption(payload.revision)}`);
  if (candidates) {
    lines.push(`- 候选列表：${candidates.map((c) => escapeMarkdownCaption(formatCandidateDisplay(c, candidates))).join(' / ')}`);
    lines.push(`- 候选偏好：${escapeMarkdownCaption(formatPreferenceSummary(payload.preference, candidates))}`);
  }
  lines.push(`- 批注总数：${payload.annotations.length}`);
  lines.push('');

  if (Array.isArray(payload.choices) && payload.choices.length > 0 && Array.isArray(payload.choiceAnswers)) {
    const dimMap = new Map(payload.choices.map((dim) => [dim.id, dim]));
    const visibleAnswers = payload.choiceAnswers.filter((ans) => {
      const dim = dimMap.get(ans.dimensionId);
      return dim && isDimensionVisible(dim, payload.preference);
    });
    if (visibleAnswers.length > 0) {
      lines.push('## 细项偏好');
      lines.push('');
      for (const ans of visibleAnswers) {
        const dim = dimMap.get(ans.dimensionId);
        lines.push(`- ${escapeMarkdownCaption(dim.label)}：${escapeMarkdownCaption(formatChoiceAnswerSummary(dim, ans))}`);
      }
      lines.push('');
    }
  }

  if (payload.summaryNote) {
    lines.push('## 总备注');
    lines.push('');
    lines.push(escapeMarkdownQuote(payload.summaryNote));
    lines.push('');
  }

  if (payload.annotations.length === 0) {
    lines.push('> 暂无批注条目。');
    return lines.join('\n');
  }

  payload.annotations.forEach((ann, idx) => {
    const candPrefix = ann.candidateId ? `\\[${escapeMarkdownCaption(formatCandidateShort(ann.candidateId, candidates))}\\] ` : '';
    lines.push(`## ${idx + 1}. ${candPrefix}${kindLabel(ann.target.kind)} — ${escapeMarkdownCaption(describeTargetShort(ann.target))}`);
    lines.push(`- 页面路径：${escapeMarkdownCaption(ann.pagePath)}`);
    if (ann.target.kind === 'element') {
      if (ann.target.precision === 'region-fallback') lines.push('- 定位精度：`region-fallback`（跨源内嵌框/画布/封闭组件降级）');
      if (ann.target.role) lines.push(`- 语义角色：${escapeMarkdownCaption(ann.target.role)}`);
      if (ann.target.text) lines.push(`- 目标文本：${escapeMarkdownCaption(ann.target.text)}`);
      if (ann.target.containerLabel) lines.push(`- 所在容器：${escapeMarkdownCaption(ann.target.containerLabel)}`);
      if (ann.target.sourceRef) lines.push(`- 源码引用：${escapeMarkdownCaption(ann.target.sourceRef)}`);
      if (ann.target.stableId) lines.push(`- 稳定标识：${escapeMarkdownCaption(ann.target.stableId)}`);
      if (ann.target.selectorHint) lines.push(`- 选择器线索：${escapeMarkdownCaption(ann.target.selectorHint)}`);
      lines.push(`- 坐标：x=${ann.target.rect.x}, y=${ann.target.rect.y}, ${ann.target.rect.w}×${ann.target.rect.h}px`);
    } else if (ann.target.kind === 'text') {
      lines.push('- 划词原文：');
      lines.push(escapeMarkdownQuote(ann.target.quote));
      if (ann.target.prefix || ann.target.suffix) {
        lines.push(`- 上下文：${escapeMarkdownCaption(ann.target.prefix || '')} \\[…选文…\\] ${escapeMarkdownCaption(ann.target.suffix || '')}`);
      }
      if (ann.target.sourceRef) lines.push(`- 源码引用：${escapeMarkdownCaption(ann.target.sourceRef)}`);
    } else if (ann.target.kind === 'area') {
      lines.push(`- 框选区域：x=${ann.target.rect.x}, y=${ann.target.rect.y}, ${ann.target.rect.w}×${ann.target.rect.h}px（滚动 ${ann.target.scroll.x}, ${ann.target.scroll.y}）`);
    } else if (ann.target.kind === 'move') {
      lines.push(`- 移动关系：${escapeMarkdownCaption(MOVE_RELATION_LABELS[ann.target.relation] || ann.target.relation)}`);
      lines.push(`- 源元素：${escapeMarkdownCaption(formatMoveTargetSummary(ann.target.source))}`);
      lines.push(`- 落点目标：${escapeMarkdownCaption(formatMoveTargetSummary(ann.target.destination))}`);
      lines.push(`- 参考位移：${escapeMarkdownCaption(`dx=${ann.target.delta.dx}, dy=${ann.target.delta.dy}`)}`);
    }
    if (Array.isArray(ann.styleTweaks) && ann.styleTweaks.length > 0) {
      for (const tweak of ann.styleTweaks) {
        lines.push(`- 样式微调：${escapeMarkdownCaption(`${tweak.property}: ${tweak.original} -> ${tweak.value}`)}`);
      }
    }
    if (ann.textOverride) {
      lines.push(`- 文案改字：${escapeMarkdownCaption(`${ann.textOverride.original} -> ${ann.textOverride.value}`)}`);
    }
    if (ann.comment) {
      lines.push('- 反馈内容：');
      lines.push(escapeMarkdownQuote(ann.comment));
    }
    if (ann.attachments && ann.attachments.length > 0) {
      for (const rawAtt of ann.attachments) {
        const filename = escapeMarkdownFilename(rawAtt.filename);
        lines.push(`- 附件：[image: ${filename} (未随纯文本复制，请通过导出 JSON 或本地接收器提交)]`);
      }
    }
    lines.push('');
  });

  return lines.join('\n');
}
