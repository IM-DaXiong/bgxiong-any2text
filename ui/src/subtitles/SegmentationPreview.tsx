import { useMemo, useState } from 'react';
import type { Correction, SubtitleEntry } from '../api/any2text';
import { Btn } from '../uiChrome';
import { SubtitleDialog } from './SubtitleDialog';

function blocks(before: SubtitleEntry[], after: SubtitleEntry[]) {
  // Shared sources keep merges and splits on the same comparison row.
  const last = new Map<string, number>();
  before.forEach((e,i) => e.sourceIds.forEach(id => last.set(id,i)));
  const result = [];
  let start = 0;
  for (let j=0; j<after.length;) {
    const first = j;
    let end = start;
    while (j < after.length) {
      for (const id of after[j++].sourceIds) end = Math.max(end,last.get(id) ?? end);
      if (!after[j]?.sourceIds.some(id => (last.get(id) ?? Infinity) <= end)) break;
    }
    const left = before.slice(start,end+1), right = after.slice(first,j);
    const label = left.length > right.length ? '合并' : left.length < right.length ? '拆分'
      : left.some((e,i) => e.text !== right[i].text) ? '调整' : '';
    result.push({left,right,label});
    start = end+1;
  }
  return result;
}

export function SegmentationPreview({draft, next, close, apply}: {
  draft: Correction; next: Correction; close(): void; apply(): void;
}) {
  const [only, setOnly] = useState(false);
  const rows = useMemo(() => blocks(draft.entries,next.entries), [draft,next]);
  return <SubtitleDialog title="自动分段预览" close={close} footer={<>
    <Btn variant="ghost" onClick={close}>取消</Btn><Btn onClick={apply}>应用分段</Btn>
  </>}>
    <div className="row spread subtitle-summary">
      <strong>{draft.entries.length} 段 → {next.entries.length} 段</strong>
      <span>时间待复核 {draft.reviewGroups.length} → {next.reviewGroups.length} 组</span>
      <Btn variant="ghost" aria-pressed={only} onClick={() => setOnly(!only)}>{only?'显示全部':'只看变化'}</Btn>
    </div>
    {rows.map(({left,right,label},i) => only && !label ? null :
      <div className="subtitle-preview" key={i}>
        <div><strong>原分段</strong>{left.map(e => <p key={e.id}>{e.text}</p>)}</div>
        <div className={label?'subtitle-changed':''}><strong>{label || '保持原样'}</strong>{right.map(e => <p key={e.id}>{e.text}</p>)}</div>
      </div>)}
  </SubtitleDialog>;
}
