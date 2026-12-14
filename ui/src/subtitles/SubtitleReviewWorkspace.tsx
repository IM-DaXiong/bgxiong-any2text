import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SegmentationPreview } from './SegmentationPreview';
import { SubtitleDialog } from './SubtitleDialog';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { Correction, Document, DocumentRevision, ReviewGroup, TimeRange } from '../api/any2text';
import { Btn, SingleLineTextField, UiChromeSelect, UiChromeTextarea, standaloneRichPlainHost,
  createOsFullscreenController, chordEquals, chordFromKeyboardEvent, isComposingEvent, type RichPlainEditorHandle } from '../uiChrome';
import { BoundaryReviewPanel, precise } from './BoundaryReviewPanel';
import { entryRange, merge, split, suggest } from './subtitleDraft';
import { getChord, shortcutProps, type useSubtitleBindings } from './useSubtitleShortcuts';

const PAGE_SIZE = 80;

export function SubtitleReviewWorkspace({ draft, doc, rawDoc, activeId, revealId, select, change, undo, canUndo, dirty, busy,
  revisions, checkout, save, automate, textPicker, modelAvailable, checked, organize, exportPage, media, play, stop, seekPlayback, positionMs, bindings, reportError }: {
  draft: Correction; doc: Document; rawDoc?: Document; activeId: string; revealId: string;
  select(id: string, time?: number): void;
  change(draft: Correction, activeId?: string, coalesce?: boolean): void;
  undo(): void; canUndo: boolean; dirty: boolean; busy: boolean;
  revisions: DocumentRevision[]; checkout(revision: string): void; save(): void; automate(full: boolean, model: boolean): void; textPicker?: ReactNode; modelAvailable: boolean; checked: boolean;
  organize(): void; exportPage(): void; media: ReactNode;
  play(range: TimeRange, loop: boolean, failed: (error: string) => void): void; stop(): void;
  seekPlayback(ms: number): void; positionMs: number;
  bindings: ReturnType<typeof useSubtitleBindings>;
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
  const editor = useRef<RichPlainEditorHandle>(null);
  const composing = useRef(false);
  const selection = useRef<{ id: string; draft: Correction; start: number; end: number }>(null);
  const nextFocus = useRef<{ id: string; offset?: number }>(null);
  const handledReveal = useRef('');
  const rowElements = useRef(new Map<string, HTMLButtonElement>());
  const fullscreen = useMemo(() => createOsFullscreenController(getCurrentWindow, () => /Windows/i.test(navigator.userAgent)), []);
  const active = draft.entries.find(item => item.id === activeId) ?? draft.entries[0];
  const index = active ? draft.entries.indexOf(active) : -1;
  const visible = useMemo(() => draft.entries.filter(entry => entry.text.toLocaleLowerCase().includes(query.toLocaleLowerCase())), [draft.entries, query]);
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
    if (focusRow) requestAnimationFrame(() => {
      const row = rowElements.current.get(entry.id);
      row?.focus({ preventScroll: true });
      row?.scrollIntoView({ block: 'nearest' });
    });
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
    stop(); setReview(groups); return true;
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
    if (range.start !== range.end) return false;
    const next = split(draft, active.id, range.start);
    if (!next) return false;
    const id = next.entries[index + 1].id;
    nextFocus.current = { id, offset: 0 };
    change(next, id);
    return true;
  };
  const mergeAt = (left: number) => {
    if (busy) return false;
    const next = merge(draft, left, sourceOrder);
    if (!next) return false;
    const id = next.entries[left].id;
    nextFocus.current = { id, offset: draft.entries[left].text.length };
    change(next, id);
    return true;
  };
  const actions = {
    previousSegment: () => locate(filteredIndex - 1),
    nextSegment: () => locate(filteredIndex < 0 ? visible.length : filteredIndex + 1),
    insertLineBreak: () => editAtSelection(true),
    splitAtCursor: () => editAtSelection(false),
    mergePrevious: () => mergeAt(index - 1),
    mergeNext: () => mergeAt(index),
    suggestBreaks: () => {
      if (busy) return false;
      const next = suggest(draft, sourceOrder);
      if (next === draft) { setUnchanged(draft); return true; }
      stop(); setPreview(next); return true;
    },
    undoEdit: () => { if (!canUndo || busy) return false; undo(); return true; },
    reviewCurrent: () => openReview(false),
    reviewAll: () => openReview(true),
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (review || preview || automatic || document.querySelector('[data-app-modal-overlay]') || composing.current
        || event.defaultPrevented || event.repeat || isComposingEvent(event)) return;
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
  const button = (id: keyof typeof actions, label: string, disabled = false) =>
    <Btn variant="ghost" {...shortcutProps(bindings, id)} disabled={disabled}
      onPointerDown={rememberSelection} onClick={() => actions[id]()}>{label}</Btn>;

  const rowIndex = useMemo(() => {
    const lookup = new Map<string,number>();
    draft.entries.forEach((e,i) => {
      lookup.set(e.id,i);
      for (const source of e.sourceIds) if (!lookup.has(source)) lookup.set(source,i);
    });
    return lookup;
  },[draft.entries]);
  const pending = draft.reviewGroups.length;
  const emphasis = pending ? 'review' : dirty ? 'save' : !checked && doc.revision === doc.original && unchanged !== draft ? 'auto' : 'export';
  const variant = (id: string) => emphasis === id ? 'accent' as const : 'ghost' as const;
  return <div className="subtitle-workspace" data-list={showList} onCompositionStart={() => { composing.current = true; }}
    onCompositionEnd={() => { composing.current = false; }}>
    <div className="subtitle-tabs" role="group" aria-label="字幕视图">
      <Btn variant={showList?'accent':'ghost'} aria-pressed={showList} onClick={() => setShowList(true)}>字幕列表</Btn>
      <Btn variant={!showList?'accent':'ghost'} aria-pressed={!showList} onClick={() => setShowList(false)}>校订字幕</Btn>
    </div>
    <section className="panel subtitle-pane subtitle-list-pane">
      {media}
      <div className="subtitle-search">
        <SingleLineTextField label="搜索字幕" type="search" hideLabel value={query}
          onValue={value => { setQuery(value); setPage(0); }} placeholder="搜索字幕" />
        <div className="row">
          {button('previousSegment', '上一段', filteredIndex <= 0)}
          {button('nextSegment', '下一段', filteredIndex < 0 || filteredIndex + 1 >= visible.length)}
        </div>
      </div>
      <div className="subtitle-rows" role="group" aria-label="字幕列表">
        {!visible.length && <p>{draft.entries.length ? '没有匹配的字幕。' : '当前没有可显示的字幕。'}</p>}
        {rows.map(entry => <div key={entry.id} data-subtitle-row={entry.id}>
          <Btn ref={node => { if (node) rowElements.current.set(entry.id, node); else rowElements.current.delete(entry.id); }}
            variant={entry.id === active?.id ? 'accent' : 'ghost'} aria-pressed={entry.id === active?.id}
            tabIndex={entry.id === active?.id || (filteredIndex < 0 || Math.floor(filteredIndex / PAGE_SIZE) !== currentPage) && entry === rows[0] ? 0 : -1}
            style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0,1fr)', textAlign: 'start', gap: 10, width: '100%', whiteSpace: 'normal' }}
            onClick={() => { select(entry.id, entryRange(draft, entry)?.startMs); setShowList(false); }}>
            <time>{entry.startMs !== undefined ? precise(entry.startMs) : '待复核'}</time><span>{entry.text}</span>
          </Btn>
        </div>)}
      </div>
      {visible.length > PAGE_SIZE && <div className="row">
        <Btn variant="ghost" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>上一页</Btn>
        <span>{currentPage + 1} / {Math.ceil(visible.length / PAGE_SIZE)}</span>
        <Btn variant="ghost" disabled={(currentPage + 1) * PAGE_SIZE >= visible.length} onClick={() => setPage(currentPage + 1)}>下一页</Btn>
      </div>}
    </section>
    <section className="panel subtitle-pane subtitle-edit-pane">
      <div className="subtitle-heading">
        {revisions.length > 1 ? <UiChromeSelect label="文稿版本" hideLabel value={doc.revision}
          disabled={busy} onChange={event => checkout(event.target.value)}>
          {revisions.map((row, i) => <option key={row.id} value={row.id}>{row.kind === 'original' ? '识别原文' : '校订'} · 版本 {revisions.length - i}</option>)}
        </UiChromeSelect> : <strong>{doc.revision === doc.original ? '识别原文' : '校订稿'}</strong>}
        <span role="status">{dirty ? '未保存' : doc.revision === doc.original ? '识别完成' : '已保存'}</span>
      </div>
      <div className="subtitle-edit-scroll stack">
      <div className="row spread"><strong>第 {index+1} 段</strong>
        {active?.reviewGroupId ? button('reviewCurrent','复核当前段',busy) :
          active && <time>{precise(active.startMs!)} – {precise(active.endMs!)}</time>}
      </div>
      <div className="row subtitle-tools" role="group" aria-label="当前段编辑">
        {button('insertLineBreak','插入换行',!active || busy)}
        {button('splitAtCursor','在光标处拆段',!active || busy)}
        {button('mergePrevious','合并上段',index < 1 || busy)}
        {button('mergeNext','合并下段',index < 0 || index+1 >= draft.entries.length || busy)}
        {button('undoEdit','撤销',!canUndo || busy)}
      </div>
      {active && <>
        <UiChromeTextarea contentHeight key={active.id} ref={editor} richHost={standaloneRichPlainHost}
          textareaExtraClassName="subtitle-text" shellClassName="subtitle-editor-shell"
          textareaProps={{ value: active.text, 'aria-label': '当前字幕', onBlur: rememberSelection,
            onChange: text => change({ ...draft, entries: draft.entries.map(entry => entry.id === active.id ? { ...entry, text } : entry) }, active.id, true) }} />
        <details><summary>识别原文</summary>{active.sourceIds.map(id =>
          <p className="subtitle-text" key={id}>{rawDoc?.entries.find(item => item.id === id)?.text}</p>)}</details>
      </>}
      {doc.report && !dirty && <details>
        <summary>{doc.report.full?'全自动':'智能'}校订记录 · 已对齐 {doc.report.aligned} 组</summary>
        <div className="stack">
          {([['保留原文',doc.report.protected],['保留原时间',doc.report.retained],['文字调整',doc.report.changed]] as const)
            .map(([label,ids]) => <div key={label} className="row">
              <strong>{label} {ids.length} 段</strong>
              {ids.map(id => {
                const row = rowIndex.get(id) ?? -1;
                return row < 0 ? null : <Btn key={id} variant="ghost" onClick={() => {
                  setQuery(''); setPage(Math.floor(row/PAGE_SIZE)); select(draft.entries[row].id,entryRange(draft,draft.entries[row])?.startMs);
                }}>第 {row+1} 段</Btn>;
              })}
            </div>)}
          <Btn variant="ghost" disabled={busy} onClick={() => checkout(doc.report!.source)}>返回校订前版本</Btn>
        </div>
      </details>}
      {unchanged === draft && <span role="status">分段无需调整</span>}
      </div>
      <div className="row subtitle-footer" role="group" aria-label="整份字幕">
        <Btn variant={variant('auto')} disabled={!active || busy || dirty} onClick={() => {
          stop(); setModel(modelAvailable); setAutomatic(true);
        }}>一键自动校订</Btn>
        {button('suggestBreaks','预览自动分段',!active || busy)}
        {!!pending && <Btn variant={variant('review')} {...shortcutProps(bindings,'reviewAll')}
          disabled={busy} onClick={() => openReview(true)}>复核时间（{pending} 组）</Btn>}
        <Btn variant={variant('save')} disabled={busy || !dirty} onClick={save}>保存校订</Btn>
        <Btn variant="ghost" disabled={busy || dirty || !!pending || !active} onClick={organize}>整理成稿</Btn>
        <Btn variant={variant('export')} disabled={busy || !active} onClick={exportPage}>导出</Btn>
      </div>
    </section>
    {review && <BoundaryReviewPanel draft={draft} initialGroups={review} close={closeReview}
      apply={next => change(next)} play={play} stop={stop} seekPlayback={seekPlayback} positionMs={positionMs} bindings={bindings} />}
    {preview && <SegmentationPreview draft={draft} next={preview} close={() => setPreview(undefined)}
      apply={() => { change(preview); setPreview(undefined); }} />}
    {automatic && <SubtitleDialog compact title="一键自动校订" close={() => setAutomatic(false)}
      footer={<><Btn variant="ghost" onClick={() => setAutomatic(false)}>取消</Btn>
        <Btn disabled={busy || (model && !modelAvailable)} onClick={() => {
          setAutomatic(false); automate(full,model);
        }}>开始校订</Btn></>}>
      <div className="stack">
        <UiChromeSelect label="校订范围" value={model?'text':'timing'} onChange={e => setModel(e.target.value==='text')}>
          <option value="timing">本地分段与时间校订</option>
          {modelAvailable && <option value="text">文字、标点、分段与时间{!textPicker && '（默认文本模型）'}</option>}
        </UiChromeSelect>
        {model && textPicker}
        <Btn variant={!full?'accent':'ghost'} aria-pressed={!full} onClick={() => setFull(false)}>智能校订 · 疑难分界留待复核</Btn>
        <Btn variant={full?'accent':'ghost'} aria-pressed={full} onClick={() => setFull(true)}>全自动校订 · 无法对齐时保留原分段</Btn>
      </div>
    </SubtitleDialog>}
  </div>;
}
