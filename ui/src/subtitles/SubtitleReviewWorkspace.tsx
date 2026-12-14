import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { SegmentationPreview } from './SegmentationPreview';
import { SubtitleDialog } from './SubtitleDialog';
import { BatchShiftDialog } from './BatchShiftDialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Correction, Document, DocumentRevision, ReviewGroup, TimeRange, TimingChange } from '../api/any2text';
import {
  Btn,
  ResizeHandle,
  SingleLineTextField,
  UiChromeSelect,
  UiChromeTextarea,
  standaloneRichPlainHost,
  createOsFullscreenController,
  chordEquals,
  chordFromKeyboardEvent,
  isComposingEvent,
  type RichPlainEditorHandle,
} from '../uiChrome';
import { BoundaryReviewPanel, precise } from './BoundaryReviewPanel';
import {
  approveReviewBoundary,
  entryRange,
  merge,
  setReviewBoundaryAt,
  split,
  suggest,
  trimUnit,
} from './subtitleDraft';
import { getChord, shortcutProps, type useSubtitleBindings } from './useSubtitleShortcuts';

const PAGE_SIZE = 80;
const SPLIT_STORAGE_KEY = 'any2text.subtitleSplitRatio';
const MIN_LEFT_PX = 375;
const MIN_RIGHT_PX = 335;
const DIVIDER_PX = 14;

function loadSplitRatio(): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_STORAGE_KEY);
    const val = raw ? Number(raw) : NaN;
    if (Number.isFinite(val) && val >= 0.15 && val <= 0.85) return val;
  } catch { /* ignore storage errors */ }
  return 0.5;
}

function saveSplitRatio(ratio: number) {
  try {
    window.localStorage.setItem(SPLIT_STORAGE_KEY, String(Math.round(ratio * 1000) / 1000));
  } catch { /* ignore storage errors */ }
}

function parseTimestamp(raw: string): number | null {
  const match = /^(\d{2}):([0-5]\d):([0-5]\d)\.(\d{3})$/.exec(raw.trim());
  if (!match) return null;
  const [, h, m, s, ms] = match.map(Number);
  return ((h * 60 + m) * 60 + s) * 1000 + ms;
}

export function SubtitleReviewWorkspace({
  draft,
  doc,
  rawDoc,
  activeId,
  revealId,
  durationMs = 0,
  select,
  change,
  undo,
  redo,
  canUndo,
  canRedo = false,
  dirty,
  busy,
  revisions,
  checkout,
  save,
  automate,
  textPicker,
  modelAvailable,
  checked,
  organize,
  exportPage,
  media,
  play,
  stop,
  seekPlayback,
  positionMs,
  bindings,
  pointerBusyRef,
  timingNotice,
  reportError,
}: {
  draft: Correction;
  doc: Document;
  rawDoc?: Document;
  activeId: string;
  revealId: string;
  durationMs?: number;
  select(id: string, time?: number): void;
  change(draft: Correction, activeId?: string, coalesce?: boolean, timingChanges?: TimingChange[], message?: string): void;
  undo(): void;
  redo?(): void;
  canUndo: boolean;
  canRedo?: boolean;
  dirty: boolean;
  busy: boolean;
  revisions: DocumentRevision[];
  checkout(revision: string): void;
  save(): void;
  automate(full: boolean, model: boolean): void;
  textPicker?: ReactNode;
  modelAvailable: boolean;
  checked: boolean;
  organize(): void;
  exportPage(): void;
  media: ReactNode;
  play(range: TimeRange, loop: boolean, failed: (error: string) => void): void;
  stop(): void;
  seekPlayback(ms: number): void;
  positionMs: number;
  bindings: ReturnType<typeof useSubtitleBindings>;
  pointerBusyRef?: MutableRefObject<boolean>;
  timingNotice?: string;
  reportError(reason: unknown): void;
}) {
  const [showList, setShowList] = useState(false);
  const [automatic, setAutomatic] = useState(false);
  const [full, setFull] = useState(false);
  const [model, setModel] = useState(false);
  const [unchanged, setUnchanged] = useState<Correction>();
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [review, setReview] = useState<ReviewGroup[]>();
  const [preview, setPreview] = useState<Correction>();
  const [batchOpen, setBatchOpen] = useState(false);
  const [selectionRange, setSelectionRange] = useState<[number, number] | null>(null);
  const [hiddenMergeConfirm, setHiddenMergeConfirm] = useState<{ leftIndex: number; hiddenText: string; direction: 'prev' | 'next' } | null>(null);
  const [localMsg, setLocalMsg] = useState('');
  const [startInput, setStartInput] = useState('');
  const [endInput, setEndInput] = useState('');
  const [editingField, setEditingField] = useState<'start' | 'end' | null>(null);
  const skipTimeBlur = useRef(false);

  // Resizable 2-column split state
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const localPointerBusy = useRef(false);
  const busyPointer = pointerBusyRef ?? localPointerBusy;
  const [splitRatio, setSplitRatio] = useState<number>(loadSplitRatio);
  const [resizing, setResizing] = useState(false);
  const resizeState = useRef<{ pointerId: number; startX: number; startLeftPx: number; origRatio: number; totalPx: number } | null>(null);
  const [lhsPx, setLhsPx] = useState<number | null>(null);

  const computeClampedLeft = useCallback((ratio: number) => {
    const el = workspaceRef.current;
    if (!el) return null;
    const avail = el.clientWidth - DIVIDER_PX;
    if (avail <= MIN_LEFT_PX + MIN_RIGHT_PX) return Math.max(0, avail * 0.5);
    return Math.min(avail - MIN_RIGHT_PX, Math.max(MIN_LEFT_PX, avail * ratio));
  }, []);

  useEffect(() => {
    const sync = () => setLhsPx(computeClampedLeft(splitRatio));
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, [splitRatio, computeClampedLeft]);

  const abortResize = useCallback(() => {
    if (!resizeState.current) return;
    const orig = resizeState.current.origRatio;
    resizeState.current = null;
    busyPointer.current = false;
    setResizing(false);
    setSplitRatio(orig);
  }, [busyPointer]);

  useEffect(() => {
    if (!resizing) return;
    const onMove = (e: PointerEvent) => {
      const st = resizeState.current;
      if (!st || e.pointerId !== st.pointerId) return;
      const nextPx = Math.min(st.totalPx - MIN_RIGHT_PX, Math.max(MIN_LEFT_PX, st.startLeftPx + (e.clientX - st.startX)));
      const nextRatio = Math.min(0.85, Math.max(0.15, nextPx / Math.max(1, st.totalPx)));
      setSplitRatio(nextRatio);
      setLhsPx(nextPx);
    };
    const onUp = (e: PointerEvent) => {
      const st = resizeState.current;
      if (!st || e.pointerId !== st.pointerId) return;
      const nextPx = Math.min(st.totalPx - MIN_RIGHT_PX, Math.max(MIN_LEFT_PX, st.startLeftPx + (e.clientX - st.startX)));
      const nextRatio = Math.min(0.85, Math.max(0.15, nextPx / Math.max(1, st.totalPx)));
      resizeState.current = null;
      busyPointer.current = false;
      setResizing(false);
      setSplitRatio(nextRatio);
      setLhsPx(nextPx);
      saveSplitRatio(nextRatio);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        abortResize();
      }
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', abortResize);
    window.addEventListener('blur', abortResize);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', abortResize);
      window.removeEventListener('blur', abortResize);
      window.removeEventListener('keydown', onKey);
    };
  }, [resizing, abortResize, busyPointer]);

  const onSplitterPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busyPointer.current || resizeState.current) return;
    const el = workspaceRef.current;
    if (!el) return;
    const totalPx = Math.max(1, el.clientWidth - DIVIDER_PX);
    const currentLeft = lhsPx ?? computeClampedLeft(splitRatio) ?? totalPx * 0.5;
    busyPointer.current = true;
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch {}
    resizeState.current = {
      pointerId: e.pointerId,
      startX: e.clientX,
      startLeftPx: currentLeft,
      origRatio: splitRatio,
      totalPx,
    };
    setResizing(true);
  };

  const onSplitterDoubleClick = () => {
    setSplitRatio(0.5);
    setLhsPx(computeClampedLeft(0.5));
    saveSplitRatio(0.5);
  };

  const onSplitterKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    const next = Math.min(0.85, Math.max(0.15, splitRatio + (e.key === 'ArrowLeft' ? -0.02 : 0.02)));
    setSplitRatio(next);
    setLhsPx(computeClampedLeft(next));
    saveSplitRatio(next);
  };

  const editor = useRef<RichPlainEditorHandle>(null);
  const composing = useRef(false);
  const selection = useRef<{ id: string; draft: Correction; start: number; end: number }>(null);
  const nextFocus = useRef<{ id: string; offset?: number }>(null);
  const handledReveal = useRef('');
  const rowElements = useRef(new Map<string, HTMLButtonElement>());
  const fullscreen = useMemo(() => createOsFullscreenController(getCurrentWindow, () => /Windows/i.test(navigator.userAgent)), []);
  const active = draft.entries.find(item => item.id === activeId) ?? draft.entries[0];
  const index = active ? draft.entries.indexOf(active) : -1;
  const effectiveDuration = useMemo(() => {
    if (durationMs > 0) return durationMs;
    let maxEnd = 0;
    for (const e of draft.entries) if (e.endMs && e.endMs > maxEnd) maxEnd = e.endMs;
    for (const g of draft.reviewGroups) if (g.endMs > maxEnd) maxEnd = g.endMs;
    return Math.max(1, maxEnd);
  }, [durationMs, draft.entries, draft.reviewGroups]);

  // Sync timestamp inputs when active entry or its times change
  useEffect(() => {
    if (!active || active.startMs === undefined || active.endMs === undefined) {
      if (editingField === null) {
        setStartInput('');
        setEndInput('');
      }
      return;
    }
    if (editingField !== 'start') setStartInput(precise(active.startMs));
    if (editingField !== 'end') setEndInput(precise(active.endMs));
  }, [active?.id, active?.startMs, active?.endMs, editingField]);

  const visible = useMemo(
    () => draft.entries.filter(entry => entry.text.toLocaleLowerCase().includes(query.toLocaleLowerCase())),
    [draft.entries, query],
  );
  const visibleIds = useMemo(() => new Set(visible.map(e => e.id)), [visible]);
  const filteredIndex = visible.findIndex(item => item.id === active?.id);
  const currentPage = Math.min(page, Math.max(0, Math.ceil(visible.length / PAGE_SIZE) - 1));
  const rows = visible.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);

  useEffect(() => {
    if (!revealId || revealId === handledReveal.current) return;
    handledReveal.current = revealId;
    const filtered = visible.findIndex(entry => entry.id === revealId);
    if (filtered >= 0) setPage(Math.floor(filtered / PAGE_SIZE));
    else {
      setQuery('');
      setPage(Math.max(0, Math.floor(draft.entries.findIndex(entry => entry.id === revealId) / PAGE_SIZE)));
    }
  }, [revealId, visible, draft.entries]);

  const sourceOrder = useMemo(() => new Map(rawDoc?.entries.map((entry, i) => [entry.id, i])), [rawDoc]);
  const rememberSelection = () => {
    if (active && editor.current) selection.current = { id: active.id, draft, ...editor.current.getSelection() };
  };
  const locate = (position: number, focusRow = false) => {
    const entry = visible[position];
    if (!entry) return false;
    if (focusRow) nextFocus.current = { id: entry.id };
    setPage(Math.floor(position / PAGE_SIZE));
    select(entry.id, entryRange(draft, entry)?.startMs);
    if (focusRow) {
      requestAnimationFrame(() => {
        const row = rowElements.current.get(entry.id);
        row?.focus({ preventScroll: true });
        row?.scrollIntoView({ block: 'nearest' });
      });
    }
    return true;
  };

  useEffect(() => {
    const target = nextFocus.current;
    if (!target || target.id !== active?.id || target.offset === undefined) return;
    nextFocus.current = null;
    editor.current?.focus();
    editor.current?.setSelection(target.offset, target.offset);
    const position = visible.findIndex(entry => entry.id === target.id);
    if (position >= 0) setPage(Math.floor(position / PAGE_SIZE));
  }, [draft, active?.id, visible]);

  useEffect(() => {
    const position = visible.findIndex(entry => entry.id === active?.id);
    if (position >= 0 && nextFocus.current?.offset === undefined && position < visible.length) {
      const row = rowElements.current.get(active!.id);
      if (row) row.scrollIntoView({ block: 'nearest' });
    }
  }, [active?.id, visible]);

  const getSelection = () => {
    if (!active || !editor.current) return;
    if (editor.current.getRootElement()?.contains(document.activeElement)) return editor.current.getSelection();
    const snapshot = selection.current;
    if (snapshot?.id === active.id && snapshot.draft === draft) return snapshot;
  };
  const openReview = (all: boolean) => {
    const groups = draft.reviewGroups.filter(group => all || group.id === active?.reviewGroupId);
    if (!groups.length) return false;
    stop();
    setReview(groups);
    return true;
  };
  const closeReview = () => { stop(); setReview(undefined); };

  const editAtSelection = (lineBreak: boolean) => {
    const range = getSelection();
    if (!active || !range || !editor.current || composing.current || busy) return false;
    if (lineBreak) {
      editor.current.focus();
      editor.current.replaceSelection('\n', range);
      return true;
    }
    if (range.start !== range.end) {
      setLocalMsg('请把文字光标放在需要拆开的两个字之间');
      return false;
    }
    const next = split(draft, active.id, range.start);
    if (!next) {
      setLocalMsg('当前光标位置无法拆段');
      return false;
    }
    const id = next.entries[index + 1].id;
    nextFocus.current = { id, offset: 0 };
    setLocalMsg('分界为建议时间，可在波形处设分界并确认');
    change(next, id);
    return true;
  };

  const executeMergeAt = (left: number) => {
    if (busy) return false;
    const next = merge(draft, left, sourceOrder);
    if (!next) return false;
    const id = next.entries[left].id;
    nextFocus.current = { id, offset: draft.entries[left].text.length };
    setLocalMsg('已合并');
    change(next, id);
    return true;
  };

  const mergeAt = (left: number, direction: 'prev' | 'next') => {
    if (busy || left < 0 || left + 1 >= draft.entries.length) return false;
    const neighbor = direction === 'prev' ? draft.entries[left] : draft.entries[left + 1];
    if (query.trim() && neighbor && !visibleIds.has(neighbor.id)) {
      setHiddenMergeConfirm({ leftIndex: left, hiddenText: neighbor.text, direction });
      return true;
    }
    return executeMergeAt(left);
  };

  const applyTrim = (side: 'start' | 'end', targetMs: number) => {
    if (!active || active.reviewGroupId || busy) return;
    const res = trimUnit(draft, active.id, side, targetMs, effectiveDuration, sourceOrder);
    if (res.error) {
      setLocalMsg(res.error);
      if (active.startMs !== undefined && active.endMs !== undefined) {
        setStartInput(precise(active.startMs));
        setEndInput(precise(active.endMs));
      }
      return;
    }
    if (res.next && res.changes?.length) {
      const delta = side === 'start' ? targetMs - active.startMs! : targetMs - active.endMs!;
      const msg = `${side === 'start' ? '开始' : '结束'} ${delta > 0 ? '+' : ''}${delta} ms`;
      setLocalMsg(msg);
      change(res.next, active.id, false, res.changes, msg);
      seekPlayback(targetMs);
    }
  };

  const commitTimestampInput = (side: 'start' | 'end', raw: string) => {
    if (skipTimeBlur.current) {
      skipTimeBlur.current = false;
      setEditingField(null);
      return;
    }
    setEditingField(null);
    const ms = parseTimestamp(raw);
    if (ms === null) {
      setLocalMsg('时间格式为 HH:MM:SS.mmm');
      if (active?.startMs !== undefined && active?.endMs !== undefined) {
        setStartInput(precise(active.startMs));
        setEndInput(precise(active.endMs));
      }
      return;
    }
    applyTrim(side, ms);
  };

  const onTimeInputKeyDown = (side: 'start' | 'end', e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      e.currentTarget.blur();
      return;
    }
    if (e.key === 'Escape') {
      e.preventDefault();
      skipTimeBlur.current = true;
      setEditingField(null);
      if (active?.startMs !== undefined && active?.endMs !== undefined) {
        setStartInput(precise(active.startMs));
        setEndInput(precise(active.endMs));
      }
      e.currentTarget.blur();
      return;
    }
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault();
      const base = parseTimestamp(e.currentTarget.value) ?? (side === 'start' ? active?.startMs : active?.endMs) ?? 0;
      const step = (e.shiftKey ? 100 : 10) * (e.key === 'ArrowUp' ? 1 : -1);
      applyTrim(side, Math.max(0, Math.min(effectiveDuration, base + step)));
    }
  };

  const auditionCurrent = (loop: boolean) => {
    const r = entryRange(draft, active);
    if (!r) return;
    setLocalMsg('');
    const range: TimeRange = {
      startMs: Math.max(0, r.startMs - 500),
      endMs: Math.min(effectiveDuration, r.endMs + 500),
    };
    play(range, loop, err => setLocalMsg(err));
  };

  // Review group inline boundary helpers (for split -> set boundary at playhead -> approve)
  const activeReviewGroup = active?.reviewGroupId
    ? draft.reviewGroups.find(g => g.id === active.reviewGroupId)
    : undefined;
  const activeReviewMemberIdx = activeReviewGroup && active
    ? activeReviewGroup.memberIds.indexOf(active.id)
    : -1;
  // The boundary immediately before `active` (index > 0), or boundary 0 if `active` is first member
  const activeBoundaryIdx = activeReviewGroup
    ? (activeReviewMemberIdx > 0 ? activeReviewMemberIdx - 1 : 0)
    : -1;

  const actions = {
    previousSegment: () => locate(filteredIndex - 1),
    nextSegment: () => locate(filteredIndex < 0 ? visible.length : filteredIndex + 1),
    insertLineBreak: () => editAtSelection(true),
    splitAtCursor: () => editAtSelection(false),
    mergePrevious: () => mergeAt(index - 1, 'prev'),
    mergeNext: () => mergeAt(index, 'next'),
    suggestBreaks: () => {
      if (busy) return false;
      const next = suggest(draft, sourceOrder);
      if (next === draft) { setUnchanged(draft); return true; }
      stop();
      setPreview(next);
      return true;
    },
    undoEdit: () => { if (!canUndo || busy) return false; undo(); return true; },
    reviewCurrent: () => openReview(false),
    reviewAll: () => openReview(true),
  };

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        review ||
        preview ||
        automatic ||
        batchOpen ||
        hiddenMergeConfirm ||
        document.querySelector('[data-app-modal-overlay]') ||
        composing.current ||
        event.defaultPrevented ||
        event.repeat ||
        isComposingEvent(event)
      ) return;
      const target = event.target instanceof Element ? event.target : null;
      if (event.code === 'F11') {
        event.preventDefault();
        void fullscreen('toggle').catch(reportError);
        return;
      }
      if (event.code === 'Escape' && !target?.closest('input, select, [contenteditable]')) {
        void fullscreen('exit').catch(reportError);
        return;
      }
      if (target?.closest('input, select, textarea, audio, video')) return;
      // Ctrl+Y or Ctrl+Shift+Z for Redo when not in native input
      if ((event.ctrlKey || event.metaKey) && !event.altKey && (event.code === 'KeyY' || (event.shiftKey && event.code === 'KeyZ'))) {
        if (canRedo && redo && !busy) {
          event.preventDefault();
          redo();
          return;
        }
      }
      const plain = !event.ctrlKey && !event.altKey && !event.shiftKey && !event.metaKey;
      let handled = false;
      const focusedRow = target?.closest('[data-subtitle-row]');
      if (focusedRow && plain) {
        if (event.code === 'ArrowUp') handled = locate(filteredIndex - 1, true);
        if (event.code === 'ArrowDown') handled = locate(filteredIndex + 1, true);
        if (event.code === 'Enter') handled = locate(visible.findIndex(entry => entry.id === focusedRow.getAttribute('data-subtitle-row')), true);
      }
      const chord = chordFromKeyboardEvent(event);
      if (!handled && chord) {
        for (const [id, run] of Object.entries(actions)) {
          const binding = getChord(bindings, id);
          if (binding && chordEquals(binding, chord)) { handled = run(); break; }
        }
      }
      if (handled) event.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  const button = (id: keyof typeof actions, label: string, disabled = false) => (
    <Btn
      variant="ghost"
      {...shortcutProps(bindings, id)}
      disabled={disabled}
      onPointerDown={rememberSelection}
      onClick={() => actions[id]()}
    >
      {label}
    </Btn>
  );

  const rowIndex = useMemo(() => {
    const lookup = new Map<string, number>();
    draft.entries.forEach((e, i) => {
      lookup.set(e.id, i);
      for (const source of e.sourceIds) if (!lookup.has(source)) lookup.set(source, i);
    });
    return lookup;
  }, [draft.entries]);

  const pending = draft.reviewGroups.length;
  const emphasis = pending ? 'review' : dirty ? 'save' : !checked && doc.revision === doc.original && unchanged !== draft ? 'auto' : 'export';
  const variant = (id: string) => (emphasis === id ? ('accent' as const) : ('ghost' as const));
  const activeRange = entryRange(draft, active);
  const statusBanner = localMsg || timingNotice;

  const workspaceStyle = lhsPx !== null
    ? ({ '--subtitle-lhs': `${Math.round(lhsPx)}px` } as React.CSSProperties)
    : undefined;

  return (
    <div
      ref={workspaceRef}
      className="subtitle-workspace"
      style={workspaceStyle}
      data-list={showList}
      onCompositionStart={() => { composing.current = true; }}
      onCompositionEnd={() => { composing.current = false; }}
    >
      <div className="subtitle-tabs" role="group" aria-label="字幕视图">
        <Btn variant={showList ? 'accent' : 'ghost'} aria-pressed={showList} onClick={() => setShowList(true)}>字幕列表</Btn>
        <Btn variant={!showList ? 'accent' : 'ghost'} aria-pressed={!showList} onClick={() => setShowList(false)}>校订字幕</Btn>
      </div>

      <section className="panel subtitle-pane subtitle-list-pane">
        {media}
        <div className="subtitle-search">
          <SingleLineTextField
            label="搜索字幕"
            type="search"
            hideLabel
            value={query}
            onValue={value => { setQuery(value); setPage(0); }}
            placeholder="搜索字幕"
          />
          <div className="row">
            {query.trim() && filteredIndex < 0 && (
              <Btn variant="ghost" size="compact" onClick={() => setQuery('')}>返回完整列表</Btn>
            )}
            {button('previousSegment', '上一段', filteredIndex <= 0)}
            {button('nextSegment', '下一段', filteredIndex < 0 || filteredIndex + 1 >= visible.length)}
          </div>
        </div>
        <div className="subtitle-rows" role="group" aria-label="字幕列表">
          {!visible.length && <p>{draft.entries.length ? '没有匹配的字幕。' : '当前没有可显示的字幕。'}</p>}
          {rows.map(entry => {
            const docIdx = draft.entries.indexOf(entry);
            const inRange = selectionRange !== null
              && docIdx >= Math.min(selectionRange[0], selectionRange[1])
              && docIdx <= Math.max(selectionRange[0], selectionRange[1]);
            const isPlayingRow = entry.startMs !== undefined && entry.endMs !== undefined
              && positionMs >= entry.startMs && positionMs < entry.endMs;
            return (
              <div
                key={entry.id}
                data-subtitle-row={entry.id}
                className={`${inRange ? 'subtitle-row-selected ' : ''}${isPlayingRow ? 'subtitle-row-playing' : ''}`.trim() || undefined}
              >
                <Btn
                  ref={node => { if (node) rowElements.current.set(entry.id, node); else rowElements.current.delete(entry.id); }}
                  variant={entry.id === active?.id ? 'accent' : 'ghost'}
                  aria-pressed={entry.id === active?.id}
                  tabIndex={
                    entry.id === active?.id ||
                    ((filteredIndex < 0 || Math.floor(filteredIndex / PAGE_SIZE) !== currentPage) && entry === rows[0])
                      ? 0
                      : -1
                  }
                  style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0,1fr)', textAlign: 'start', gap: 10, width: '100%', whiteSpace: 'normal' }}
                  onClick={e => {
                    if (e.shiftKey && index >= 0 && docIdx >= 0) {
                      setSelectionRange([Math.min(index, docIdx), Math.max(index, docIdx)]);
                    } else {
                      setSelectionRange(null);
                    }
                    select(entry.id, entryRange(draft, entry)?.startMs);
                    setShowList(false);
                  }}
                >
                  <time>{entry.startMs !== undefined ? precise(entry.startMs) : '待复核'}</time>
                  <span>{entry.text}</span>
                </Btn>
              </div>
            );
          })}
        </div>
        {visible.length > PAGE_SIZE && (
          <div className="row">
            <Btn variant="ghost" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>上一页</Btn>
            <span>{currentPage + 1} / {Math.ceil(visible.length / PAGE_SIZE)}</span>
            <Btn variant="ghost" disabled={(currentPage + 1) * PAGE_SIZE >= visible.length} onClick={() => setPage(currentPage + 1)}>下一页</Btn>
          </div>
        )}
      </section>

      <div className="subtitle-splitter-slot">
        <ResizeHandle
          direction="horizontal"
          active={resizing}
          hitSize={DIVIDER_PX}
          tabIndex={0}
          ariaLabel="调整左右栏宽度"
          ariaValueMin={15}
          ariaValueMax={85}
          ariaValueNow={Math.round(splitRatio * 100)}
          onPointerDown={onSplitterPointerDown}
          onDoubleClick={onSplitterDoubleClick}
          onKeyDown={onSplitterKeyDown}
        />
      </div>

      <section className="panel subtitle-pane subtitle-edit-pane">
        <div className="subtitle-heading">
          {revisions.length > 1 ? (
            <UiChromeSelect
              label="文稿版本"
              hideLabel
              value={doc.revision}
              disabled={busy}
              onChange={event => checkout(event.target.value)}
            >
              {revisions.map((row, i) => (
                <option key={row.id} value={row.id}>
                  {row.kind === 'original' ? '识别原文' : '校订'} · 版本 {revisions.length - i}
                </option>
              ))}
            </UiChromeSelect>
          ) : (
            <strong>{doc.revision === doc.original ? '识别原文' : '校订稿'}</strong>
          )}
          <span role="status">{dirty ? '未保存' : doc.revision === doc.original ? '识别完成' : '已保存'}</span>
        </div>

        <div className="subtitle-edit-scroll stack">
          <div className="row spread">
            <div className="row">
              <strong>第 {index + 1} 段</strong>
              {activeRange && (
                <time className="muted">{((activeRange.endMs - activeRange.startMs) / 1000).toFixed(3)} s</time>
              )}
            </div>
            <div className="row">
              {activeRange && (
                <>
                  <Btn variant="ghost" size="compact" disabled={busy} onClick={() => auditionCurrent(false)}>试听</Btn>
                  <Btn variant="ghost" size="compact" disabled={busy} onClick={() => auditionCurrent(true)}>循环试听</Btn>
                </>
              )}
              <Btn variant="ghost" size="compact" disabled={!active || busy} onClick={() => { stop(); setBatchOpen(true); }}>
                平移字幕
              </Btn>
            </div>
          </div>

          {active && !active.reviewGroupId && active.startMs !== undefined && active.endMs !== undefined && (
            <div className="subtitle-timing-bar">
              <label className="timing-field">
                <span>开始</span>
                <input
                  aria-label="开始时间"
                  value={startInput}
                  disabled={busy}
                  onFocus={() => setEditingField('start')}
                  onChange={e => setStartInput(e.target.value)}
                  onBlur={e => commitTimestampInput('start', e.target.value)}
                  onKeyDown={e => onTimeInputKeyDown('start', e)}
                />
                <Btn variant="ghost" size="compact" disabled={busy} onClick={() => applyTrim('start', positionMs)}>取播放头</Btn>
              </label>
              <label className="timing-field">
                <span>结束</span>
                <input
                  aria-label="结束时间"
                  value={endInput}
                  disabled={busy}
                  onFocus={() => setEditingField('end')}
                  onChange={e => setEndInput(e.target.value)}
                  onBlur={e => commitTimestampInput('end', e.target.value)}
                  onKeyDown={e => onTimeInputKeyDown('end', e)}
                />
                <Btn variant="ghost" size="compact" disabled={busy} onClick={() => applyTrim('end', positionMs)}>取播放头</Btn>
              </label>
            </div>
          )}

          {activeReviewGroup && (
            <div className="subtitle-review-inline row spread">
              <span>
                待复核分界 · {precise(activeReviewGroup.startMs)} – {precise(activeReviewGroup.endMs)}
              </span>
              <div className="row">
                <Btn
                  variant="ghost"
                  size="compact"
                  disabled={busy}
                  onClick={() => {
                    stop();
                    const res = setReviewBoundaryAt(draft, activeReviewGroup.id, activeBoundaryIdx, positionMs);
                    if (res.error) setLocalMsg(res.error);
                    else if (res.next) {
                      setLocalMsg(`当前分界 ${precise(positionMs)}，等待确认`);
                      change(res.next, active?.id);
                    }
                  }}
                >
                  在播放头设分界
                </Btn>
                <Btn
                  variant="ghost"
                  size="compact"
                  disabled={busy}
                  onClick={() => {
                    stop();
                    const res = approveReviewBoundary(draft, activeReviewGroup.id, activeBoundaryIdx);
                    if (res.error) setLocalMsg(res.error);
                    else if (res.next) {
                      setLocalMsg(res.confirmedGroup ? '已确认分界' : '已认可该分界，请继续复核组内其余分界');
                      change(res.next, active?.id);
                    }
                  }}
                >
                  确认此分界
                </Btn>
                {button('reviewCurrent', '复核当前段', busy)}
              </div>
            </div>
          )}

          <div className="row subtitle-tools" role="group" aria-label="当前段编辑">
            {button('insertLineBreak', '插入换行', !active || busy)}
            {button('splitAtCursor', '在光标处拆段', !active || busy)}
            {button('mergePrevious', '合并上段', index < 1 || busy)}
            {button('mergeNext', '合并下段', index < 0 || index + 1 >= draft.entries.length || busy)}
            {button('undoEdit', '撤销', !canUndo || busy)}
            {redo && (
              <Btn variant="ghost" disabled={!canRedo || busy} onClick={redo}>重做</Btn>
            )}
          </div>

          {statusBanner && <span className="timing-status" role="status">{statusBanner}</span>}

          {active && (
            <>
              <UiChromeTextarea
                contentHeight
                key={active.id}
                ref={editor}
                richHost={standaloneRichPlainHost}
                textareaExtraClassName="subtitle-text"
                shellClassName="subtitle-editor-shell"
                textareaProps={{
                  value: active.text,
                  'aria-label': '当前字幕',
                  onBlur: rememberSelection,
                  onChange: text =>
                    change(
                      { ...draft, entries: draft.entries.map(entry => (entry.id === active.id ? { ...entry, text } : entry)) },
                      active.id,
                      true,
                    ),
                }}
              />
              <details>
                <summary>识别原文</summary>
                {active.sourceIds.map(id => (
                  <p className="subtitle-text" key={id}>{rawDoc?.entries.find(item => item.id === id)?.text}</p>
                ))}
              </details>
            </>
          )}

          {doc.report && !dirty && (
            <details>
              <summary>{doc.report.full ? '全自动' : '智能'}校订记录 · 已对齐 {doc.report.aligned} 组</summary>
              <div className="stack">
                {(
                  [
                    ['保留原文', doc.report.protected],
                    ['保留原时间', doc.report.retained],
                    ['文字调整', doc.report.changed],
                  ] as const
                ).map(([label, ids]) => (
                  <div key={label} className="row">
                    <strong>{label} {ids.length} 段</strong>
                    {ids.map(id => {
                      const row = rowIndex.get(id) ?? -1;
                      return row < 0 ? null : (
                        <Btn
                          key={id}
                          variant="ghost"
                          onClick={() => {
                            setQuery('');
                            setPage(Math.floor(row / PAGE_SIZE));
                            select(draft.entries[row].id, entryRange(draft, draft.entries[row])?.startMs);
                          }}
                        >
                          第 {row + 1} 段
                        </Btn>
                      );
                    })}
                  </div>
                ))}
                <Btn variant="ghost" disabled={busy} onClick={() => checkout(doc.report!.source)}>返回校订前版本</Btn>
              </div>
            </details>
          )}
          {unchanged === draft && <span role="status">分段无需调整</span>}
        </div>

        <div className="row subtitle-footer" role="group" aria-label="整份字幕">
          <Btn
            variant={variant('auto')}
            disabled={!active || busy || dirty}
            onClick={() => { stop(); setModel(modelAvailable); setAutomatic(true); }}
          >
            一键自动校订
          </Btn>
          {button('suggestBreaks', '预览自动分段', !active || busy)}
          {!!pending && (
            <Btn variant={variant('review')} {...shortcutProps(bindings, 'reviewAll')} disabled={busy} onClick={() => openReview(true)}>
              复核时间（{pending} 组）
            </Btn>
          )}
          <Btn variant={variant('save')} disabled={busy || !dirty} onClick={save}>保存校订</Btn>
          <Btn variant="ghost" disabled={busy || dirty || !!pending || !active} onClick={organize}>整理成稿</Btn>
          <Btn variant={variant('export')} disabled={busy || !active} onClick={exportPage}>导出</Btn>
        </div>
      </section>

      {review && (
        <BoundaryReviewPanel
          draft={draft}
          initialGroups={review}
          close={closeReview}
          apply={next => change(next)}
          play={play}
          stop={stop}
          seekPlayback={seekPlayback}
          positionMs={positionMs}
          bindings={bindings}
        />
      )}

      {preview && (
        <SegmentationPreview
          draft={draft}
          next={preview}
          close={() => setPreview(undefined)}
          apply={() => { change(preview); setPreview(undefined); }}
        />
      )}

      {batchOpen && (
        <BatchShiftDialog
          draft={draft}
          activeIndex={Math.max(0, index)}
          selectionRange={selectionRange}
          visibleIds={query.trim() ? visibleIds : undefined}
          durationMs={effectiveDuration}
          positionMs={positionMs}
          sourceOrder={sourceOrder}
          close={() => setBatchOpen(false)}
          apply={(next, changes, summary) => {
            setLocalMsg(summary);
            change(next, active?.id, false, changes, summary);
          }}
          play={play}
          stop={stop}
          onJumpToIndex={targetIdx => {
            const target = draft.entries[targetIdx];
            if (!target) return;
            setQuery('');
            setPage(Math.floor(targetIdx / PAGE_SIZE));
            select(target.id, entryRange(draft, target)?.startMs);
          }}
        />
      )}

      {hiddenMergeConfirm && (
        <SubtitleDialog
          compact
          title="确认合并隐藏相邻字幕"
          close={() => setHiddenMergeConfirm(null)}
          footer={
            <>
              <Btn variant="ghost" onClick={() => setHiddenMergeConfirm(null)}>取消</Btn>
              <Btn
                variant="accent"
                onClick={() => {
                  const { leftIndex } = hiddenMergeConfirm;
                  setHiddenMergeConfirm(null);
                  executeMergeAt(leftIndex);
                }}
              >
                确认合并
              </Btn>
            </>
          }
        >
          <div className="stack">
            <p>当前搜索筛选隐藏了相邻字幕，是否将其与当前段合并？</p>
            <p className="subtitle-text panel">{hiddenMergeConfirm.hiddenText}</p>
          </div>
        </SubtitleDialog>
      )}

      {automatic && (
        <SubtitleDialog
          compact
          title="一键自动校订"
          close={() => setAutomatic(false)}
          footer={
            <>
              <Btn variant="ghost" onClick={() => setAutomatic(false)}>取消</Btn>
              <Btn
                disabled={busy || (model && !modelAvailable)}
                onClick={() => { setAutomatic(false); automate(full, model); }}
              >
                开始校订
              </Btn>
            </>
          }
        >
          <div className="stack">
            <UiChromeSelect label="校订范围" value={model ? 'text' : 'timing'} onChange={e => setModel(e.target.value === 'text')}>
              <option value="timing">本地分段与时间校订</option>
              {modelAvailable && <option value="text">文字、标点、分段与时间{!textPicker && '（默认文本模型）'}</option>}
            </UiChromeSelect>
            {model && textPicker}
            <Btn variant={!full ? 'accent' : 'ghost'} aria-pressed={!full} onClick={() => setFull(false)}>
              智能校订 · 疑难分界留待复核
            </Btn>
            <Btn variant={full ? 'accent' : 'ghost'} aria-pressed={full} onClick={() => setFull(true)}>
              全自动校订 · 无法对齐时保留原分段
            </Btn>
          </div>
        </SubtitleDialog>
      )}
    </div>
  );
}
