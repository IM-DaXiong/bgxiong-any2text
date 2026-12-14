import { useMemo, useState } from 'react';
import type { Correction, TimeRange, TimingChange } from '../api/any2text';
import { Btn, UiChromeSelect } from '../uiChrome';
import { precise } from './BoundaryReviewPanel';
import { SubtitleDialog } from './SubtitleDialog';
import { entryRange, planBatchShift } from './subtitleDraft';

type Scope = 'current' | 'range' | 'fromCurrent' | 'all';

export function BatchShiftDialog({
  draft,
  activeIndex,
  selectionRange,
  visibleIds,
  durationMs,
  positionMs,
  sourceOrder,
  close,
  apply,
  play,
  stop,
  onJumpToIndex,
}: {
  draft: Correction;
  activeIndex: number;
  selectionRange?: [number, number] | null;
  visibleIds?: Set<string>;
  durationMs: number;
  positionMs: number;
  sourceOrder?: Map<string, number>;
  close(): void;
  apply(next: Correction, changes: TimingChange[], summary: string): void;
  play?(range: TimeRange, loop: boolean, failed: (error: string) => void): void;
  stop?(): void;
  onJumpToIndex?(index: number): void;
}) {
  const [scope, setScope] = useState<Scope>(selectionRange ? 'range' : 'current');
  const [expandedRange, setExpandedRange] = useState<[number, number] | null>(null);
  const [offsetText, setOffsetText] = useState('-500');
  const [aligned, setAligned] = useState(false);
  const [playError, setPlayError] = useState('');

  const [rawStart, rawEnd] = useMemo<[number, number]>(() => {
    if (expandedRange) return expandedRange;
    const last = Math.max(0, draft.entries.length - 1);
    const cur = Math.max(0, Math.min(last, activeIndex));
    if (scope === 'all') return [0, last];
    if (scope === 'fromCurrent') return [cur, last];
    if (scope === 'range' && selectionRange) {
      return [Math.min(selectionRange[0], selectionRange[1]), Math.max(selectionRange[0], selectionRange[1])];
    }
    return [cur, cur];
  }, [scope, activeIndex, selectionRange, expandedRange, draft.entries.length]);

  const deltaMs = useMemo(() => {
    const trimmed = offsetText.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return NaN;
    return Number(trimmed);
  }, [offsetText]);

  const plan = useMemo(
    () => planBatchShift(draft, rawStart, rawEnd, deltaMs, durationMs, aligned ? 'alignToPlayhead' : 'batchShift', sourceOrder),
    [draft, rawStart, rawEnd, deltaMs, durationMs, aligned, sourceOrder],
  );

  const hiddenCount = useMemo(() => {
    if (!visibleIds) return 0;
    let hidden = 0;
    for (let i = plan.expandedStartIndex; i <= plan.expandedEndIndex; i++) {
      const entry = draft.entries[i];
      if (entry && !visibleIds.has(entry.id)) hidden++;
    }
    return hidden;
  }, [draft.entries, visibleIds, plan.expandedStartIndex, plan.expandedEndIndex]);

  const activeEntry = draft.entries[activeIndex];
  const activeStartMs = activeEntry ? entryRange(draft, activeEntry)?.startMs : undefined;

  const canConfirm = !plan.error && !!plan.next && !!plan.changes?.length;

  const audition = () => {
    if (!play || !plan.firstAfter) return;
    setPlayError('');
    const target = activeEntry && activeStartMs !== undefined && Number.isInteger(deltaMs)
      ? { startMs: Math.max(0, activeStartMs + deltaMs - 500), endMs: Math.min(durationMs, (entryRange(draft, activeEntry)?.endMs ?? activeStartMs + 1000) + deltaMs + 500) }
      : { startMs: Math.max(0, plan.firstAfter.startMs - 500), endMs: Math.min(durationMs, plan.firstAfter.endMs + 500) };
    play(target, false, setPlayError);
  };

  return (
    <SubtitleDialog
      compact
      title="平移字幕"
      close={() => { stop?.(); close(); }}
      footer={
        <>
          <Btn variant="ghost" onClick={() => { stop?.(); close(); }}>取消</Btn>
          {play && (
            <Btn variant="ghost" disabled={!canConfirm} onClick={audition}>试听预览</Btn>
          )}
          <Btn
            variant="accent"
            disabled={!canConfirm}
            onClick={() => {
              if (!plan.next || !plan.changes?.length) return;
              stop?.();
              const sign = deltaMs > 0 ? '+' : '';
              apply(
                plan.next,
                plan.changes,
                `已平移第 ${plan.expandedStartIndex + 1}–${plan.expandedEndIndex + 1} 段（${sign}${deltaMs} ms）`,
              );
              close();
            }}
          >
            确认平移
          </Btn>
        </>
      }
    >
      <div className="stack">
        <UiChromeSelect
          label="平移范围"
          value={scope}
          onChange={e => {
            setScope(e.target.value as Scope);
            setExpandedRange(null);
          }}
        >
          <option value="current">当前段</option>
          {selectionRange && (
            <option value="range">
              连续选区（第 {Math.min(selectionRange[0], selectionRange[1]) + 1}–{Math.max(selectionRange[0], selectionRange[1]) + 1} 段）
            </option>
          )}
          <option value="fromCurrent">当前及以后</option>
          <option value="all">全部字幕</option>
        </UiChromeSelect>

        <div className="row spread muted" style={{ fontSize: 13 }}>
          <span>
            范围：第 {rawStart + 1}–{rawEnd + 1} 段 · 共 {plan.count} 条
            {hiddenCount > 0 ? `（含 ${hiddenCount} 条筛选隐藏项）` : ''}
          </span>
        </div>

        <label>
          偏移量（毫秒，负值提前，正值延后）
          <div className="row">
            <input
              type="text"
              inputMode="numeric"
              aria-label="偏移量（毫秒）"
              value={offsetText}
              onChange={e => { setOffsetText(e.target.value); setAligned(false); }}
              style={{ flex: 1 }}
            />
            <Btn
              variant="ghost"
              disabled={activeStartMs === undefined}
              onClick={() => {
                if (activeStartMs === undefined) return;
                setOffsetText(String(Math.round(positionMs - activeStartMs)));
                setAligned(true);
              }}
            >
              开始对齐播放头
            </Btn>
          </div>
        </label>

        {plan.splitsReviewGroup && (
          <div className="alert stack" role="alert">
            <span>{plan.error}</span>
            <Btn
              variant="ghost"
              size="compact"
              onClick={() => setExpandedRange([plan.expandedStartIndex, plan.expandedEndIndex])}
            >
              扩展到整组（第 {plan.expandedStartIndex + 1}–{plan.expandedEndIndex + 1} 段）
            </Btn>
          </div>
        )}

        {!plan.splitsReviewGroup && plan.error && (
          <div className="alert stack" role="alert">
            <span>{plan.error}</span>
            {plan.conflictIndex !== undefined && onJumpToIndex && (
              <Btn
                variant="ghost"
                size="compact"
                onClick={() => {
                  onJumpToIndex(plan.conflictIndex!);
                  close();
                }}
              >
                定位到第 {plan.conflictIndex + 1} 段
              </Btn>
            )}
          </div>
        )}

        {canConfirm && plan.firstBefore && plan.firstAfter && plan.lastBefore && plan.lastAfter && (
          <div className="notice stack" role="status">
            <span>
              预览：{plan.count} 条 · {deltaMs > 0 ? `+${deltaMs}` : deltaMs} ms
            </span>
            <span>
              首条：{precise(plan.firstBefore.startMs)} → {precise(plan.firstAfter.startMs)}
            </span>
            <span>
              末条：{precise(plan.lastBefore.endMs)} → {precise(plan.lastAfter.endMs)}
            </span>
          </div>
        )}

        {playError && <p className="alert" role="alert">{playError}</p>}
      </div>
    </SubtitleDialog>
  );
}
