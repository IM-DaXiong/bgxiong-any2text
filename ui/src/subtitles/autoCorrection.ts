import type { Correction, ReviewGroup, Segment } from '../api/any2text';
import { confirm, suggest } from './subtitleDraft';

const words = (text: string) => text.replace(/[\p{P}\s]/gu, '');
function indexUnits(units: Segment[]) {
  let end = 0;
  for (const u of units) {
    if (!u || !Number.isSafeInteger(u.startMs) || !Number.isSafeInteger(u.endMs)
      || u.startMs < end || u.endMs <= u.startMs || typeof u.text !== 'string') return [];
    end = u.endMs;
  }
  return units;
}

// Match the entire group, not just a phrase that might occur several times.
function aligned(group: ReviewGroup, texts: Map<string,string>, units: Segment[]) {
  let lo = 0, hi = units.length;
  while (lo < hi) {
    const mid = (lo+hi) >>> 1;
    if (units[mid].endMs <= group.startMs) lo = mid+1;
    else hi = mid;
  }
  const times = new Map<number,number>();
  let spoken = '';
  for (let i=lo; i<units.length && units[i].startMs<group.endMs; i++) {
    const u = units[i];
    if (u.startMs < group.startMs || u.endMs > group.endMs) return;
    const token = words(u.text);
    if (!token) continue;
    if (spoken) times.set(spoken.length,u.startMs);
    spoken += token;
  }
  const parts = group.memberIds.map(id => words(texts.get(id) ?? ''));
  if (parts.some(p => !p) || parts.join('') !== spoken) return;
  let offset = 0;
  const boundaries = [];
  for (let i=0; i<group.boundaries.length; i++) {
    offset += parts[i].length;
    const suggestedMs = times.get(offset);
    if (suggestedMs === undefined) return;
    boundaries.push({suggestedMs,ready:true});
  }
  return {...group,boundaries};
}

export function autoCorrect(draft: Correction, order: Map<string,number>, units: Segment[], full: boolean) {
  const valid = indexUnits(units);
  const proposed = suggest(draft,order);
  const texts = new Map(proposed.entries.map(e => [e.id,e.text]));
  const matched: ReviewGroup[] = [];
  const preserve = new Set<string>();
  for (const group of proposed.reviewGroups) {
    const resolved = aligned(group,texts,valid);
    if (resolved) matched.push(resolved);
    else if (full) {
      if (draft.reviewGroups.some(g => g.id === group.id)) throw new Error('已有分界缺少对应字词时间，请先复核或使用智能校订。');
      preserve.add(group.memberIds[0]);
    }
  }
  // Reuse the actual proposed IDs when keeping a whole timed segment.
  let next = proposed;
  if (preserve.size) {
    const kept = suggest(draft,order,true);
    const original = new Map(kept.entries.map(e => [e.id,e]));
    const rejected = new Set(proposed.reviewGroups.filter(g => preserve.has(g.memberIds[0])).map(g => g.id));
    next = {...proposed, entries: proposed.entries.flatMap(e => {
      if (!e.reviewGroupId || !rejected.has(e.reviewGroupId)) return [e];
      if (!preserve.has(e.id)) return [];
      const source = original.get(e.id);
      if (!source) throw new Error('无法恢复原分段，请查看自动分段预览。');
      return [source];
    }),reviewGroups:proposed.reviewGroups.filter(g => !rejected.has(g.id))};
  }
  const result = matched.length ? confirm(next,matched) : next;
  if (!result || (full && result.reviewGroups.length)) throw new Error('字幕时间无效，请复核分界。');
  return {result, aligned:matched.length, retained:preserve.size, retainedIds:[...preserve]};
}
