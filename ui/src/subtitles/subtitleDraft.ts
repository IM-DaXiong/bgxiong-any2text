import type { Correction, Document, ReviewGroup, SubtitleEntry, TimeRange, TimingChange, TimingOp } from '../api/any2text';

export function fromDocument(document: Document): Correction {
  return { schemaVersion: 2, entries: document.entries, reviewGroups: document.reviewGroups };
}

export function entryRange(draft: Correction, entry?: SubtitleEntry): TimeRange | undefined {
  if (!entry) return;
  if (entry.reviewGroupId) return draft.reviewGroups.find(group => group.id === entry.reviewGroupId);
  if (entry.startMs !== undefined) return { startMs: entry.startMs, endMs: entry.endMs };
}

function withTiming(entry: SubtitleEntry, timing: TimeRange | { reviewGroupId: string }): SubtitleEntry {
  return { id: entry.id, text: entry.text, sourceIds: entry.sourceIds, ...timing };
}

function newId() {
  return crypto.randomUUID();
}

function regroup(draft: Correction, entries: SubtitleEntry[], start: number, members: SubtitleEntry[], range: TimeRange, old: ReviewGroup[], boundaries: ReviewGroup['boundaries']): Correction {
  const reviewGroups = draft.reviewGroups.filter(group => !old.includes(group));
  if (members.length > 1) {
    const id = old[0]?.id ?? newId();
    reviewGroups.push({ ...range, id, memberIds: members.map(entry => entry.id), boundaries });
    entries.splice(start, members.length, ...members.map(entry => withTiming(entry, { reviewGroupId: id })));
  } else {
    entries[start] = withTiming(members[0], range);
  }
  return { ...draft, entries, reviewGroups };
}

export function split(draft: Correction, id: string, at: number): Correction | undefined {
  const index = draft.entries.findIndex(entry => entry.id === id);
  const entry = draft.entries[index];
  const range = entryRange(draft, entry);
  if (!entry || !range || !entry.text.slice(0, at).trim() || !entry.text.slice(at).trim()) return;
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
  if (segmenter.segment(entry.text).containing(at)?.index !== at) return;
  const old = draft.reviewGroups.find(group => group.id === entry.reviewGroupId);
  const members = old ? draft.entries.filter(item => item.reviewGroupId === old.id) : [entry];
  const offset = members.findIndex(item => item.id === id);
  if (range.endMs - range.startMs < members.length + 1) return;
  const left = { ...entry, text: entry.text.slice(0, at) };
  const right = { ...entry, id: newId(), text: entry.text.slice(at) };
  const boundaries = [...(old?.boundaries ?? [])];
  const min = boundaries[offset - 1]?.suggestedMs ?? range.startMs;
  const max = boundaries[offset]?.suggestedMs ?? range.endMs;
  if (max - min < 2) return;
  boundaries.splice(offset, 0, {
    suggestedMs: Math.min(max - 1, Math.max(min + 1, Math.round(min + (max - min) * at / entry.text.length))),
    ready: false,
  });
  members.splice(offset, 1, left, right);
  const entries = [...draft.entries];
  entries.splice(index, 1, left, right);
  return regroup(draft, entries, index - offset, members, range, old ? [old] : [], boundaries);
}

function joinText(left: string, right: string) {
  return left + (/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right) ? ' ' : '') + right;
}

export function merge(draft: Correction, index: number, sourceOrder: Map<string, number>): Correction | undefined {
  const left = draft.entries[index], right = draft.entries[index + 1];
  if (!left || !right) return;
  const leftRange = entryRange(draft, left), rightRange = entryRange(draft, right);
  if (!leftRange || !rightRange) return;
  const a = draft.reviewGroups.find(group => group.id === left.reviewGroupId);
  const b = draft.reviewGroups.find(group => group.id === right.reviewGroupId);
  const range = { startMs: Math.min(leftRange.startMs, rightRange.startMs), endMs: Math.max(leftRange.endMs, rightRange.endMs) };
  const start = a ? draft.entries.findIndex(entry => entry.id === a.memberIds[0]) : index;
  const end = b ? draft.entries.findIndex(entry => entry.id === b.memberIds.at(-1)) : index + 1;
  const members = draft.entries.slice(start, end + 1);
  const joined = { ...left, text: joinText(left.text, right.text),
    sourceIds: [...new Set([...left.sourceIds, ...right.sourceIds])].sort((x, y) =>
      (sourceOrder.get(x) ?? 0) - (sourceOrder.get(y) ?? 0)) };
  members.splice(index - start, 2, joined);
  const boundaries = a && a === b
    ? a.boundaries.filter((_, boundary) => boundary !== index - start)
    : [...(a?.boundaries ?? []), ...(b?.boundaries ?? [])];
  const entries = [...draft.entries];
  entries.splice(index, 2, joined);
  return regroup(draft, entries, start, members, range, [...new Set([a, b].filter(group => group !== undefined))], boundaries);
}

export function suggest(draft: Correction, sourceOrder: Map<string, number>, preserveTiming = false): Correction {
  let next = draft;
  for (const original of draft.entries) {
    const index = next.entries.findIndex(entry => entry.id === original.id);
    const entry = next.entries[index], following = next.entries[index + 1];
    if (!entry || entry.reviewGroupId) continue;
    if (following && entry.endMs !== undefined && following.startMs !== undefined
      && following.startMs >= entry.endMs && following.startMs - entry.endMs <= 180
      && !/[。！？!?；;][”’」』"')]*\s*$/.test(entry.text)
      && !/[.]\s*$/.test(entry.text) && entry.text.length + following.text.length <= 90) {
      next = merge(next, index, sourceOrder) ?? next;
    }
    let id = entry.id;
    const text = next.entries.find(item => item.id === id)?.text ?? '';
    const boundaries = [...text.matchAll(/[。！？!?]+[”’」』"')]*|(?<!\b[A-Z])\.(?=\s+[A-Z][a-z])/gu)];
    let offset = 0;
    for (const match of preserveTiming ? [] : boundaries) {
      const at = match.index + match[0].length;
      if (text.length < 45 || at - offset < 12 || text.length - at < 12) continue;
      const result = split(next, id, at - offset);
      if (!result) continue;
      const rightIndex = result.entries.findIndex(item => item.id === id) + 1;
      next = result;
      id = result.entries[rightIndex].id;
      offset = at;
    }
    const tail = next.entries.find(item => item.id === id);
    if (tail && tail.text.length > 72 && !tail.text.includes('\n')) {
      const pause = /[，、；：,;:]\s*/gu;
      const points = [...tail.text.matchAll(pause)].map(match => match.index + match[0].length)
        .filter(at => at > 18 && at < tail.text.length - 18)
        .sort((a, b) => Math.abs(a - tail.text.length / 2) - Math.abs(b - tail.text.length / 2));
      const at = points[0];
      if (at !== undefined) next = { ...next, entries: next.entries.map(item =>
        item.id === id ? { ...item, text: item.text.slice(0, at) + '\n' + item.text.slice(at) } : item) };
    }
  }
  return next;
}

export function confirm(draft: Correction, groups: ReviewGroup[]): Correction | undefined {
  const timing = new Map<string, TimeRange>();
  for (const group of groups) {
    let start = group.startMs;
    for (const [index, id] of group.memberIds.entries()) {
      const point = group.boundaries[index];
      const end = point?.suggestedMs ?? group.endMs;
      if ((point && !point.ready) || end <= start || (point && end >= group.endMs)) return;
      timing.set(id, { startMs: start, endMs: end });
      start = end;
    }
  }
  const reviewed = new Set(groups.map(group => group.id));
  return { ...draft,
    entries: draft.entries.map(entry => {
      const range = timing.get(entry.id);
      return range ? withTiming(entry, range) : entry;
    }),
    reviewGroups: draft.reviewGroups.filter(group => !reviewed.has(group.id)) };
}

export interface TimelineUnit {
  id: string;
  kind: 'entry' | 'reviewGroup';
  entryIndices: number[];
  sourceIds: string[];
  startMs: number;
  endMs: number;
  text: string;
  group?: ReviewGroup;
}

export function timelineUnits(draft: Correction, sourceOrder?: Map<string, number>): TimelineUnit[] {
  const seenGroups = new Set<string>();
  const units: TimelineUnit[] = [];
  for (let i = 0; i < draft.entries.length; i++) {
    const entry = draft.entries[i];
    if (entry.reviewGroupId) {
      if (seenGroups.has(entry.reviewGroupId)) continue;
      seenGroups.add(entry.reviewGroupId);
      const group = draft.reviewGroups.find(g => g.id === entry.reviewGroupId);
      if (!group) continue;
      const indices: number[] = [];
      const srcSet = new Set<string>();
      const texts: string[] = [];
      for (let j = i; j < draft.entries.length; j++) {
        if (draft.entries[j].reviewGroupId === group.id) {
          indices.push(j);
          texts.push(draft.entries[j].text);
          for (const s of draft.entries[j].sourceIds) srcSet.add(s);
        }
      }
      const sourceIds = [...srcSet];
      if (sourceOrder) sourceIds.sort((a, b) => (sourceOrder.get(a) ?? 0) - (sourceOrder.get(b) ?? 0));
      units.push({
        id: group.id,
        kind: 'reviewGroup',
        entryIndices: indices,
        sourceIds,
        startMs: group.startMs,
        endMs: group.endMs,
        text: texts.join(' / '),
        group,
      });
    } else if (entry.startMs !== undefined && entry.endMs !== undefined) {
      units.push({
        id: entry.id,
        kind: 'entry',
        entryIndices: [i],
        sourceIds: entry.sourceIds,
        startMs: entry.startMs,
        endMs: entry.endMs,
        text: entry.text,
      });
    }
  }
  return units;
}

export interface TimingEditResult {
  next?: Correction;
  changes?: TimingChange[];
  error?: string;
  conflictIndex?: number;
  validRange?: [number, number];
}

function applyUnitTiming(draft: Correction, unit: TimelineUnit, startMs: number, endMs: number): Correction {
  if (unit.kind === 'reviewGroup' && unit.group) {
    const delta = startMs - unit.startMs;
    return {
      ...draft,
      reviewGroups: draft.reviewGroups.map(g => g.id === unit.id ? {
        ...g,
        startMs,
        endMs,
        boundaries: g.boundaries.map(b => ({
          ...b,
          suggestedMs: Math.min(endMs - 1, Math.max(startMs + 1, b.suggestedMs + delta)),
        })),
      } : g),
    };
  }
  return {
    ...draft,
    entries: draft.entries.map(e => e.id === unit.id ? withTiming(e, { startMs, endMs }) : e),
  };
}

export function moveUnit(
  draft: Correction,
  targetId: string,
  deltaMs: number,
  durationMs: number,
  op: TimingOp = 'move',
  sourceOrder?: Map<string, number>,
): TimingEditResult {
  const delta = Math.round(deltaMs);
  if (!Number.isSafeInteger(delta) || delta === 0) return { next: draft, changes: [] };
  const units = timelineUnits(draft, sourceOrder);
  const idx = units.findIndex(u => u.id === targetId);
  if (idx < 0) return { error: '找不到目标字幕' };
  const unit = units[idx];
  const prev = units[idx - 1];
  const nextU = units[idx + 1];
  // Allow preserving existing historical overlap, disallow new overlap or crossing
  const prevOverlap = prev ? Math.max(0, prev.endMs - unit.startMs) : 0;
  const nextOverlap = nextU ? Math.max(0, unit.endMs - nextU.startMs) : 0;
  const minStart = prev ? Math.max(prev.startMs, prev.endMs - prevOverlap) : 0;
  const maxEnd = nextU ? Math.min(nextU.endMs, nextU.startMs + nextOverlap) : durationMs;
  const minDelta = minStart - unit.startMs;
  const maxDelta = maxEnd - unit.endMs;
  const newStart = unit.startMs + delta;
  const newEnd = unit.endMs + delta;
  if (newStart < minStart) {
    return {
      error: prev ? `不能跨越或重叠第 ${prev.entryIndices[0] + 1} 段` : '开始时间不能早于 00:00:00.000',
      conflictIndex: prev?.entryIndices[0],
      validRange: [minDelta, maxDelta],
    };
  }
  if (newEnd > maxEnd) {
    return {
      error: nextU ? `不能跨越或重叠第 ${nextU.entryIndices[0] + 1} 段` : '结束时间超出素材时长',
      conflictIndex: nextU?.entryIndices[0],
      validRange: [minDelta, maxDelta],
    };
  }
  const change: TimingChange = {
    targetId: unit.id,
    targetKind: unit.kind,
    sourceIds: unit.sourceIds,
    op,
    before: { startMs: unit.startMs, endMs: unit.endMs },
    after: { startMs: newStart, endMs: newEnd },
  };
  return { next: applyUnitTiming(draft, unit, newStart, newEnd), changes: [change] };
}

export function trimUnit(
  draft: Correction,
  targetId: string,
  side: 'start' | 'end',
  targetMs: number,
  durationMs: number,
  sourceOrder?: Map<string, number>,
): TimingEditResult {
  const value = Math.round(targetMs);
  if (!Number.isSafeInteger(value)) return { error: '时间值无效' };
  const units = timelineUnits(draft, sourceOrder);
  const idx = units.findIndex(u => u.id === targetId);
  if (idx < 0) return { error: '找不到目标字幕' };
  const unit = units[idx];
  const prev = units[idx - 1];
  const nextU = units[idx + 1];
  const prevOverlap = prev ? Math.max(0, prev.endMs - unit.startMs) : 0;
  const nextOverlap = nextU ? Math.max(0, unit.endMs - nextU.startMs) : 0;
  if (side === 'start') {
    const minStart = prev ? Math.max(prev.startMs, prev.endMs - prevOverlap) : 0;
    const maxStart = unit.endMs - 1;
    if (value < minStart || value > maxStart) {
      return {
        error: `开始时间可用范围：${minStart}–${maxStart} ms`,
        conflictIndex: value < minStart ? prev?.entryIndices[0] : unit.entryIndices[0],
        validRange: [minStart, maxStart],
      };
    }
    if (value === unit.startMs) return { next: draft, changes: [] };
    const change: TimingChange = {
      targetId: unit.id,
      targetKind: unit.kind,
      sourceIds: unit.sourceIds,
      op: 'trimStart',
      before: { startMs: unit.startMs, endMs: unit.endMs },
      after: { startMs: value, endMs: unit.endMs },
    };
    return { next: applyUnitTiming(draft, unit, value, unit.endMs), changes: [change] };
  }
  const minEnd = unit.startMs + 1;
  const maxEnd = nextU ? Math.min(nextU.endMs, nextU.startMs + nextOverlap) : durationMs;
  if (value < minEnd || value > maxEnd) {
    return {
      error: `结束时间可用范围：${minEnd}–${maxEnd} ms`,
      conflictIndex: value > maxEnd ? nextU?.entryIndices[0] : unit.entryIndices[0],
      validRange: [minEnd, maxEnd],
    };
  }
  if (value === unit.endMs) return { next: draft, changes: [] };
  const change: TimingChange = {
    targetId: unit.id,
    targetKind: unit.kind,
    sourceIds: unit.sourceIds,
    op: 'trimEnd',
    before: { startMs: unit.startMs, endMs: unit.endMs },
    after: { startMs: unit.startMs, endMs: value },
  };
  return { next: applyUnitTiming(draft, unit, unit.startMs, value), changes: [change] };
}

export function adjustJoinEdge(
  draft: Correction,
  leftId: string,
  rightId: string,
  targetMs: number,
  durationMs: number,
  sourceOrder?: Map<string, number>,
): TimingEditResult {
  const value = Math.round(targetMs);
  if (!Number.isSafeInteger(value)) return { error: '时间值无效' };
  const units = timelineUnits(draft, sourceOrder);
  const leftIdx = units.findIndex(u => u.id === leftId);
  if (leftIdx < 0 || units[leftIdx + 1]?.id !== rightId) return { error: '找不到相邻公共分界' };
  const left = units[leftIdx];
  const right = units[leftIdx + 1];
  if (left.kind !== 'entry' || right.kind !== 'entry') return { error: '待复核组请先复核分界' };
  const minMs = left.startMs + 1;
  const maxMs = Math.min(durationMs, right.endMs - 1);
  if (value < minMs || value > maxMs) {
    return { error: `公共分界可用范围：${minMs}–${maxMs} ms`, validRange: [minMs, maxMs] };
  }
  if (value === left.endMs && value === right.startMs) return { next: draft, changes: [] };
  const changes: TimingChange[] = [
    {
      targetId: left.id,
      targetKind: 'entry',
      sourceIds: left.sourceIds,
      op: 'joinEdge',
      before: { startMs: left.startMs, endMs: left.endMs },
      after: { startMs: left.startMs, endMs: value },
    },
    {
      targetId: right.id,
      targetKind: 'entry',
      sourceIds: right.sourceIds,
      op: 'joinEdge',
      before: { startMs: right.startMs, endMs: right.endMs },
      after: { startMs: value, endMs: right.endMs },
    },
  ];
  let next = applyUnitTiming(draft, left, left.startMs, value);
  next = applyUnitTiming(next, right, value, right.endMs);
  return { next, changes };
}

export function setReviewBoundaryAt(
  draft: Correction,
  groupId: string,
  boundaryIndex: number,
  targetMs: number,
): { next?: Correction; error?: string } {
  const group = draft.reviewGroups.find(g => g.id === groupId);
  if (!group || boundaryIndex < 0 || boundaryIndex >= group.boundaries.length) {
    return { error: '找不到待复核分界' };
  }
  const value = Math.round(targetMs);
  const minMs = (group.boundaries[boundaryIndex - 1]?.suggestedMs ?? group.startMs) + 1;
  const maxMs = (group.boundaries[boundaryIndex + 1]?.suggestedMs ?? group.endMs) - 1;
  if (value < minMs || value > maxMs) {
    return { error: '请先把播放头移到两段的时间范围内' };
  }
  const updatedGroup: ReviewGroup = {
    ...group,
    boundaries: group.boundaries.map((b, i) => i === boundaryIndex ? { suggestedMs: value, ready: false } : b),
  };
  return {
    next: {
      ...draft,
      reviewGroups: draft.reviewGroups.map(g => g.id === groupId ? updatedGroup : g),
    },
  };
}

export function approveReviewBoundary(
  draft: Correction,
  groupId: string,
  boundaryIndex: number,
): { next?: Correction; confirmedGroup?: boolean; error?: string } {
  const group = draft.reviewGroups.find(g => g.id === groupId);
  if (!group || boundaryIndex < 0 || boundaryIndex >= group.boundaries.length) {
    return { error: '找不到待复核分界' };
  }
  const updatedGroup: ReviewGroup = {
    ...group,
    boundaries: group.boundaries.map((b, i) => i === boundaryIndex ? { ...b, ready: true } : b),
  };
  const allReady = updatedGroup.boundaries.every(b => b.ready);
  if (allReady) {
    const finalized = confirm(draft, [updatedGroup]);
    if (!finalized) return { error: '分界时间无效，请调整后再确认' };
    return { next: finalized, confirmedGroup: true };
  }
  return {
    next: {
      ...draft,
      reviewGroups: draft.reviewGroups.map(g => g.id === groupId ? updatedGroup : g),
    },
    confirmedGroup: false,
  };
}

export interface BatchShiftPlan {
  startIndex: number;
  endIndex: number;
  expandedStartIndex: number;
  expandedEndIndex: number;
  splitsReviewGroup: boolean;
  count: number;
  validRange: [number, number];
  firstBefore?: TimeRange;
  firstAfter?: TimeRange;
  lastBefore?: TimeRange;
  lastAfter?: TimeRange;
  conflictIndex?: number;
  error?: string;
  next?: Correction;
  changes?: TimingChange[];
}

export function planBatchShift(
  draft: Correction,
  startIndex: number,
  endIndex: number,
  deltaMs: number,
  durationMs: number,
  op: TimingOp = 'batchShift',
  sourceOrder?: Map<string, number>,
): BatchShiftPlan {
  const lo = Math.max(0, Math.min(startIndex, endIndex));
  const hi = Math.min(draft.entries.length - 1, Math.max(startIndex, endIndex));
  const units = timelineUnits(draft, sourceOrder);
  const touchedUnits = units.filter(u => u.entryIndices.some(idx => idx >= lo && idx <= hi));
  const expandedStartIndex = touchedUnits[0]?.entryIndices[0] ?? lo;
  const expandedEndIndex = touchedUnits.at(-1)?.entryIndices.at(-1) ?? hi;
  const splitsReviewGroup = expandedStartIndex !== lo || expandedEndIndex !== hi;

  if (!touchedUnits.length) {
    return { startIndex: lo, endIndex: hi, expandedStartIndex, expandedEndIndex, splitsReviewGroup, count: 0, validRange: [0, 0], error: '当前范围没有可平移的字幕' };
  }

  const firstUnitIdx = units.indexOf(touchedUnits[0]);
  const lastUnitIdx = units.indexOf(touchedUnits[touchedUnits.length - 1]);
  const prev = units[firstUnitIdx - 1];
  const nextU = units[lastUnitIdx + 1];

  const firstUnit = touchedUnits[0];
  const lastUnit = touchedUnits[touchedUnits.length - 1];
  const prevOverlap = prev ? Math.max(0, prev.endMs - firstUnit.startMs) : 0;
  const nextOverlap = nextU ? Math.max(0, lastUnit.endMs - nextU.startMs) : 0;

  let minDelta = prev ? Math.max(prev.startMs, prev.endMs - prevOverlap) - firstUnit.startMs : -firstUnit.startMs;
  let maxDelta = nextU ? Math.min(nextU.endMs, nextU.startMs + nextOverlap) - lastUnit.endMs : durationMs - lastUnit.endMs;
  for (const u of touchedUnits) {
    minDelta = Math.max(minDelta, -u.startMs);
    maxDelta = Math.min(maxDelta, durationMs - u.endMs);
  }

  const firstBefore = { startMs: firstUnit.startMs, endMs: firstUnit.endMs };
  const lastBefore = { startMs: lastUnit.startMs, endMs: lastUnit.endMs };
  const count = expandedEndIndex - expandedStartIndex + 1;

  if (splitsReviewGroup) {
    return {
      startIndex: lo, endIndex: hi, expandedStartIndex, expandedEndIndex, splitsReviewGroup, count,
      validRange: [minDelta, maxDelta], firstBefore, lastBefore,
      error: `所选范围截断了待复核组，请扩展至第 ${expandedStartIndex + 1}–${expandedEndIndex + 1} 段`,
    };
  }
  if (!Number.isInteger(deltaMs) || deltaMs === 0) {
    return {
      startIndex: lo, endIndex: hi, expandedStartIndex, expandedEndIndex, splitsReviewGroup, count,
      validRange: [minDelta, maxDelta], firstBefore, lastBefore,
      error: '请输入非零整数毫秒',
    };
  }
  if (deltaMs < minDelta) {
    return {
      startIndex: lo, endIndex: hi, expandedStartIndex, expandedEndIndex, splitsReviewGroup, count,
      validRange: [minDelta, maxDelta], firstBefore, lastBefore,
      conflictIndex: prev ? prev.entryIndices[0] : firstUnit.entryIndices[0],
      error: prev ? `提前量过大，将与第 ${prev.entryIndices[0] + 1} 段重叠（可用范围 ${minDelta} 至 +${maxDelta} ms）` : `偏移超出素材起点（可用范围 ${minDelta} 至 +${maxDelta} ms）`,
    };
  }
  if (deltaMs > maxDelta) {
    return {
      startIndex: lo, endIndex: hi, expandedStartIndex, expandedEndIndex, splitsReviewGroup, count,
      validRange: [minDelta, maxDelta], firstBefore, lastBefore,
      conflictIndex: nextU ? nextU.entryIndices[0] : lastUnit.entryIndices[0],
      error: nextU ? `延后量过大，将与第 ${nextU.entryIndices[0] + 1} 段重叠（可用范围 ${minDelta} 至 +${maxDelta} ms）` : `偏移超出素材终点（可用范围 ${minDelta} 至 +${maxDelta} ms）`,
    };
  }

  let next = draft;
  const changes: TimingChange[] = [];
  for (const unit of touchedUnits) {
    const newStart = unit.startMs + deltaMs;
    const newEnd = unit.endMs + deltaMs;
    next = applyUnitTiming(next, unit, newStart, newEnd);
    changes.push({
      targetId: unit.id,
      targetKind: unit.kind,
      sourceIds: unit.sourceIds,
      op,
      before: { startMs: unit.startMs, endMs: unit.endMs },
      after: { startMs: newStart, endMs: newEnd },
    });
  }
  return {
    startIndex: lo, endIndex: hi, expandedStartIndex, expandedEndIndex, splitsReviewGroup, count,
    validRange: [minDelta, maxDelta],
    firstBefore,
    firstAfter: { startMs: firstUnit.startMs + deltaMs, endMs: firstUnit.endMs + deltaMs },
    lastBefore,
    lastAfter: { startMs: lastUnit.startMs + deltaMs, endMs: lastUnit.endMs + deltaMs },
    next,
    changes,
  };
}
