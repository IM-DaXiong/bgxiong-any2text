import { useCallback, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { api, type Correction, type TimingChange, type WaveformWindow } from '../api/any2text';
import { Btn } from '../uiChrome';
import { precise } from './BoundaryReviewPanel';
import { adjustJoinEdge, moveUnit, timelineUnits, trimUnit, type TimelineUnit } from './subtitleDraft';

const TICK_STEPS = [100, 200, 500, 1000, 2000, 5000, 10000, 30000, 60000, 120000, 300000, 600000, 1200000, 3600000];
const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, n));

export interface SubtitleTimelineProps {
  projectId: string;
  mediaSource: string;
  draft: Correction;
  sourceOrder?: Map<string, number>;
  activeId: string;
  durationMs: number;
  positionMs: number;
  playing: boolean;
  overviewPeaks: number[];
  pointerBusyRef: MutableRefObject<boolean>;
  onSelectEntry: (entryId: string) => void;
  onSeek: (ms: number, exact?: boolean) => void;
  onPause: () => void;
  onResume: () => void;
  onTogglePlay: () => void;
  onCommitTiming: (next: Correction, changes: TimingChange[], focusMs?: number, message?: string) => void;
  onStatusMessage?: (msg: string) => void;
}

type DragState =
  | {
      kind: 'overview-pan' | 'overview-left' | 'overview-right';
      pointerId: number;
      startX: number;
      origLeft: number;
      origSpan: number;
      width: number;
    }
  | {
      kind: 'scrub';
      pointerId: number;
      wasPlaying: boolean;
      width: number;
      rectLeft: number;
      left: number;
      span: number;
      lastSeekAt: number;
    }
  | {
      kind: 'block';
      pointerId: number;
      mode: 'move' | 'start' | 'end' | 'join';
      unit: TimelineUnit;
      rightUnit?: TimelineUnit;
      startX: number;
      started: boolean;
      width: number;
      frozenLeft: number;
      frozenSpan: number;
      origStart: number;
      origEnd: number;
      origRightStart?: number;
      origRightEnd?: number;
      previewStart: number;
      previewEnd: number;
      previewRightStart?: number;
      deltaMs: number;
      snapLabel: string;
      boundaryLabel: string;
    };

const savedSpans = new Map<string, number>();

export function SubtitleTimeline({
  projectId,
  mediaSource,
  draft,
  sourceOrder,
  activeId,
  durationMs,
  positionMs,
  playing,
  overviewPeaks,
  pointerBusyRef,
  onSelectEntry,
  onSeek,
  onPause,
  onResume,
  onTogglePlay,
  onCommitTiming,
  onStatusMessage,
}: SubtitleTimelineProps) {
  const total = Math.max(1, durationMs);
  const minSpan = Math.min(2000, total);
  const units = useMemo(() => timelineUnits(draft, sourceOrder), [draft, sourceOrder]);
  const activeUnit = useMemo(() => {
    const idx = draft.entries.findIndex(e => e.id === activeId);
    if (idx < 0) return units[0];
    return units.find(u => u.entryIndices.includes(idx)) ?? units[0];
  }, [draft.entries, activeId, units]);

  const [view, setView] = useState<{ left: number; span: number }>(() => {
    const remembered = savedSpans.get(projectId);
    const span = clamp(remembered ?? Math.min(30000, total), minSpan, total);
    const anchor = activeUnit ? (activeUnit.startMs + activeUnit.endMs) / 2 : 0;
    return { left: clamp(anchor - span / 2, 0, Math.max(0, total - span)), span };
  });
  const [followPlayhead, setFollowPlayhead] = useState(true);
  const [hoverMs, setHoverMs] = useState<number | null>(null);
  const [dragVisual, setDragVisual] = useState<{
    unitId: string;
    rightUnitId?: string;
    mode: 'move' | 'start' | 'end' | 'join';
    origStart: number;
    origEnd: number;
    previewStart: number;
    previewEnd: number;
    previewRightStart?: number;
    deltaMs: number;
    snapLabel: string;
    boundaryLabel: string;
  } | null>(null);
  const [waveWin, setWaveWin] = useState<WaveformWindow | null>(null);
  const [waveLoading, setWaveLoading] = useState(false);

  const overviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rulerCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const tracksRef = useRef<HTMLDivElement | null>(null);
  const overviewRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragState | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const waveReqId = useRef(0);
  const [containerWidth, setContainerWidth] = useState(600);

  // Reset waveform cache and restore remembered zoom when project/media changes
  useEffect(() => {
    waveReqId.current++;
    setWaveWin(null);
    setWaveLoading(false);
    const remembered = savedSpans.get(projectId);
    const span = clamp(remembered ?? Math.min(30000, total), minSpan, total);
    const anchor = activeUnit ? (activeUnit.startMs + activeUnit.endMs) / 2 : 0;
    setView({ left: clamp(anchor - span / 2, 0, Math.max(0, total - span)), span });
    setFollowPlayhead(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, mediaSource, total]);

  // Persist zoom span per project
  useEffect(() => {
    if (projectId) savedSpans.set(projectId, view.span);
  }, [projectId, view.span]);

  // Observe width changes (e.g. splitter resize or window resize) to redraw canvas
  useEffect(() => {
    const el = tracksRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(entries => {
      const w = entries[0]?.contentRect.width;
      if (w && Math.abs(w - containerWidth) >= 1) setContainerWidth(Math.round(w));
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [containerWidth]);

  // Auto-follow playhead during playback unless paused by manual pan/zoom
  useEffect(() => {
    if (!playing || !followPlayhead || dragRef.current) return;
    setView(v => {
      if (positionMs >= v.left && positionMs <= v.left + v.span) return v;
      return { left: clamp(positionMs - v.span * 0.25, 0, Math.max(0, total - v.span)), span: v.span };
    });
  }, [playing, followPlayhead, positionMs, total]);

  // Fetch real waveform window asynchronously (with debouncing & stale cancellation)
  useEffect(() => {
    if (!projectId || total <= 1) return;
    const req = ++waveReqId.current;
    const pad = Math.round(view.span * 0.25);
    const fetchStart = Math.max(0, Math.floor(view.left - pad));
    const fetchEnd = Math.min(total, Math.ceil(view.left + view.span + pad));
    const buckets = clamp(Math.round(containerWidth * 1.5), 120, 1600);
    // Skip refetch if current loaded window already covers visible range with sufficient resolution
    if (
      waveWin?.loaded &&
      waveWin.startMs <= view.left &&
      waveWin.endMs >= view.left + view.span &&
      (waveWin.endMs - waveWin.startMs) <= view.span * 2.2
    ) {
      return;
    }
    const timer = window.setTimeout(() => {
      setWaveLoading(true);
      void api
        .waveformWindow(projectId, fetchStart, fetchEnd, buckets)
        .then(res => {
          if (waveReqId.current !== req) return;
          setWaveWin(res);
          setWaveLoading(false);
        })
        .catch(() => {
          if (waveReqId.current !== req) return;
          setWaveWin({ startMs: fetchStart, endMs: fetchEnd, mins: [], maxs: [], loaded: false, reason: '细波形未加载' });
          setWaveLoading(false);
        });
    }, 80);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, mediaSource, Math.round(view.left / 50), Math.round(view.span / 50), containerWidth, total]);

  const focusActive = useCallback(
    (unit: TimelineUnit | undefined = activeUnit, seekToStart = false) => {
      if (!unit) return;
      const len = unit.endMs - unit.startMs;
      const desired = len > 26000 ? len + 4000 : Math.min(30000, total);
      const span = clamp(desired, minSpan, total);
      const left = clamp((unit.startMs + unit.endMs) / 2 - span / 2, 0, Math.max(0, total - span));
      setView({ left, span });
      setFollowPlayhead(true);
      if (seekToStart) onSeek(unit.startMs, true);
    },
    [activeUnit, minSpan, total, onSeek],
  );

  const zoomAt = useCallback(
    (factor: number, anchorRatio?: number) => {
      setView(v => {
        const nextSpan = clamp(Math.round(v.span * factor), minSpan, total);
        let ratio = anchorRatio;
        if (ratio === undefined) {
          const playInView = positionMs >= v.left && positionMs <= v.left + v.span;
          ratio = playInView ? (positionMs - v.left) / v.span : 0.5;
        }
        ratio = clamp(ratio, 0, 1);
        const anchorTime = v.left + ratio * v.span;
        const nextLeft = clamp(anchorTime - ratio * nextSpan, 0, Math.max(0, total - nextSpan));
        return { left: nextLeft, span: nextSpan };
      });
    },
    [minSpan, total, positionMs],
  );

  // Draw overview canvas
  useEffect(() => {
    const cv = overviewCanvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, cv.clientWidth);
    const h = Math.max(1, cv.clientHeight);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    const style = getComputedStyle(cv);
    const barColor = style.getPropertyValue('--text2').trim() || '#7385a3';
    const accentColor = style.getPropertyValue('--accent').trim() || '#e3a346';

    ctx.fillStyle = barColor;
    ctx.globalAlpha = 0.5;
    if (overviewPeaks.length > 0) {
      const step = w / overviewPeaks.length;
      for (let i = 0; i < overviewPeaks.length; i++) {
        const amp = Math.max(0.06, overviewPeaks[i]) * (h - 4);
        ctx.fillRect(i * step, (h - amp) / 2, Math.max(1, step - 0.5), amp);
      }
    } else {
      ctx.fillRect(0, h / 2 - 0.5, w, 1);
    }
    // Playhead marker on overview
    ctx.globalAlpha = 1;
    ctx.fillStyle = accentColor;
    const px = clamp((positionMs / total) * w, 0, w - 1);
    ctx.fillRect(px, 0, 1.5, h);
  }, [overviewPeaks, positionMs, total, containerWidth]);

  // Draw detail ruler + real waveform canvas
  useEffect(() => {
    const cv = rulerCanvasRef.current;
    if (!cv) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, cv.clientWidth);
    const h = Math.max(1, cv.clientHeight);
    if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
      cv.width = Math.round(w * dpr);
      cv.height = Math.round(h * dpr);
    }
    const ctx = cv.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const style = getComputedStyle(cv);
    const borderColor = style.getPropertyValue('--border').trim() || '#2a3040';
    const text2Color = style.getPropertyValue('--text2').trim() || '#9aa4b8';
    const accentColor = style.getPropertyValue('--accent').trim() || '#e3a346';

    const rulerH = 22;
    const waveTop = rulerH;
    const waveH = Math.max(1, h - rulerH);
    const midY = waveTop + waveH / 2;

    // Adaptive ticks
    const step = TICK_STEPS.find(v => (v * w) / view.span >= 96) || total;
    ctx.font = '11px ui-monospace, Consolas, monospace';
    const firstTick = Math.ceil(view.left / step) * step;
    for (let t = firstTick; t <= view.left + view.span; t += step) {
      const x = ((t - view.left) / view.span) * w;
      ctx.fillStyle = borderColor;
      ctx.fillRect(Math.round(x), 0, 1, h);
      ctx.fillStyle = text2Color;
      const label = precise(Math.max(0, Math.round(t)));
      ctx.fillText(step < 1000 ? label : label.slice(0, 8), x + 4, 14);
    }
    // Center line
    ctx.fillStyle = borderColor;
    ctx.fillRect(0, rulerH, w, 1);
    ctx.globalAlpha = 0.5;
    ctx.fillRect(0, Math.round(midY), w, 1);
    ctx.globalAlpha = 1;

    // Real waveform bars (never fake fine detail from coarse overview)
    if (waveWin?.loaded && waveWin.mins.length > 0) {
      const winSpan = Math.max(1, waveWin.endMs - waveWin.startMs);
      const count = waveWin.mins.length;
      for (let x = 0; x < w; x += 2) {
        const t = view.left + (x / w) * view.span;
        if (t < waveWin.startMs || t > waveWin.endMs) continue;
        const idx = clamp(Math.floor(((t - waveWin.startMs) / winSpan) * count), 0, count - 1);
        const lo = waveWin.mins[idx];
        const hi = waveWin.maxs[idx];
        const yTop = midY - hi * (waveH * 0.44);
        const yBot = midY - lo * (waveH * 0.44);
        const barH = Math.max(2, yBot - yTop);
        ctx.fillStyle = t <= positionMs ? accentColor : text2Color;
        ctx.globalAlpha = t <= positionMs ? 0.9 : 0.65;
        ctx.fillRect(x, yTop, 1.5, barH);
      }
      ctx.globalAlpha = 1;
    }
  }, [view, waveWin, positionMs, total, containerWidth]);

  const cancelDrag = useCallback(() => {
    const d = dragRef.current;
    if (!d) return;
    if (d.kind === 'overview-pan' || d.kind === 'overview-left' || d.kind === 'overview-right') {
      setView({ left: d.origLeft, span: d.origSpan });
    } else if (d.kind === 'scrub' && d.wasPlaying) {
      onResume();
    }
    dragRef.current = null;
    pointerBusyRef.current = false;
    setDragVisual(null);
  }, [onResume, pointerBusyRef]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && dragRef.current) {
        e.preventDefault();
        cancelDrag();
      }
    };
    const onBlur = () => cancelDrag();
    window.addEventListener('keydown', onKey);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('blur', onBlur);
    };
  }, [cancelDrag]);

  // Wheel zoom & Shift+wheel pan on tracks
  const onTracksWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (dragRef.current) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    if (e.shiftKey) {
      const delta = (e.deltaY > 0 ? 1 : -1) * viewRef.current.span * 0.15;
      setFollowPlayhead(false);
      setView(v => ({ left: clamp(v.left + delta, 0, Math.max(0, total - v.span)), span: v.span }));
    } else {
      zoomAt(e.deltaY > 0 ? 1.4 : 1 / 1.4, ratio);
    }
  };

  // Overview pointer handlers
  const onOverviewPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || pointerBusyRef.current || dragRef.current) return;
    const el = overviewRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const target = e.target as HTMLElement;
    const handle = target.dataset.overviewHandle;
    const inViewport = target.dataset.overviewViewport === '1' || !!handle;
    const ratio = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    let nextLeft = view.left;
    let kind: 'overview-pan' | 'overview-left' | 'overview-right' = 'overview-pan';
    if (handle === 'left') kind = 'overview-left';
    else if (handle === 'right') kind = 'overview-right';
    else if (!inViewport) {
      nextLeft = clamp(ratio * total - view.span / 2, 0, Math.max(0, total - view.span));
      setView({ left: nextLeft, span: view.span });
      setFollowPlayhead(false);
    }
    pointerBusyRef.current = true;
    el.setPointerCapture(e.pointerId);
    dragRef.current = {
      kind,
      pointerId: e.pointerId,
      startX: e.clientX,
      origLeft: nextLeft,
      origSpan: view.span,
      width: Math.max(1, rect.width),
    };
  };

  const onOverviewPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || (d.kind !== 'overview-pan' && d.kind !== 'overview-left' && d.kind !== 'overview-right')) return;
    const deltaMs = ((e.clientX - d.startX) / d.width) * total;
    setFollowPlayhead(false);
    if (d.kind === 'overview-pan') {
      setView({ left: clamp(d.origLeft + deltaMs, 0, Math.max(0, total - d.origSpan)), span: d.origSpan });
    } else if (d.kind === 'overview-left') {
      const right = d.origLeft + d.origSpan;
      const newLeft = clamp(d.origLeft + deltaMs, 0, right - minSpan);
      setView({ left: newLeft, span: right - newLeft });
    } else {
      const newRight = clamp(d.origLeft + d.origSpan + deltaMs, d.origLeft + minSpan, total);
      setView({ left: d.origLeft, span: newRight - d.origLeft });
    }
  };

  const onOverviewPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d || (d.kind !== 'overview-pan' && d.kind !== 'overview-left' && d.kind !== 'overview-right')) return;
    try { e.currentTarget.releasePointerCapture(d.pointerId); } catch {}
    dragRef.current = null;
    pointerBusyRef.current = false;
  };

  const onOverviewDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const targetMs = Math.round(ratio * total);
    setView(v => ({ left: clamp(targetMs - v.span / 2, 0, Math.max(0, total - v.span)), span: v.span }));
    setFollowPlayhead(true);
    onSeek(targetMs, true);
  };

  // Ruler / empty lane scrub & block drag pointer handlers
  const onTracksPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || pointerBusyRef.current || dragRef.current) return;
    const tracks = tracksRef.current;
    if (!tracks) return;
    const rect = tracks.getBoundingClientRect();
    const target = e.target as HTMLElement;
    const blockEl = target.closest<HTMLElement>('[data-timeline-unit]');
    const joinEl = target.closest<HTMLElement>('[data-timeline-join]');

    if (joinEl) {
      const leftId = joinEl.dataset.leftId!;
      const rightId = joinEl.dataset.rightId!;
      const leftUnit = units.find(u => u.id === leftId);
      const rightUnit = units.find(u => u.id === rightId);
      if (!leftUnit || !rightUnit) return;
      onSelectEntry(draft.entries[leftUnit.entryIndices[0]].id);
      pointerBusyRef.current = true;
      tracks.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind: 'block',
        pointerId: e.pointerId,
        mode: 'join',
        unit: leftUnit,
        rightUnit,
        startX: e.clientX,
        started: false,
        width: Math.max(1, rect.width),
        frozenLeft: view.left,
        frozenSpan: view.span,
        origStart: leftUnit.startMs,
        origEnd: leftUnit.endMs,
        origRightStart: rightUnit.startMs,
        origRightEnd: rightUnit.endMs,
        previewStart: leftUnit.startMs,
        previewEnd: leftUnit.endMs,
        previewRightStart: rightUnit.startMs,
        deltaMs: 0,
        snapLabel: '',
        boundaryLabel: '',
      };
      return;
    }

    if (blockEl) {
      const unitId = blockEl.dataset.timelineUnit!;
      const unit = units.find(u => u.id === unitId);
      if (!unit) return;
      onSelectEntry(draft.entries[unit.entryIndices[0]].id);
      const sideAttr = target.dataset.handleSide;
      const mode: 'move' | 'start' | 'end' = sideAttr === 'start' ? 'start' : sideAttr === 'end' ? 'end' : 'move';
      pointerBusyRef.current = true;
      tracks.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind: 'block',
        pointerId: e.pointerId,
        mode,
        unit,
        startX: e.clientX,
        started: false,
        width: Math.max(1, rect.width),
        frozenLeft: view.left,
        frozenSpan: view.span,
        origStart: unit.startMs,
        origEnd: unit.endMs,
        previewStart: unit.startMs,
        previewEnd: unit.endMs,
        deltaMs: 0,
        snapLabel: '',
        boundaryLabel: '',
      };
      return;
    }

    // Empty ruler or lane -> scrub playhead
    const wasPlaying = playing;
    onPause();
    const ratio = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
    const ms = Math.round(clamp(view.left + ratio * view.span, 0, total));
    onSeek(ms, true);
    pointerBusyRef.current = true;
    tracks.setPointerCapture(e.pointerId);
    dragRef.current = {
      kind: 'scrub',
      pointerId: e.pointerId,
      wasPlaying,
      width: Math.max(1, rect.width),
      rectLeft: rect.left,
      left: view.left,
      span: view.span,
      lastSeekAt: performance.now(),
    };
  };

  const onTracksPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const tracks = tracksRef.current;
    if (tracks) {
      const rect = tracks.getBoundingClientRect();
      const ratio = clamp((e.clientX - rect.left) / Math.max(1, rect.width), 0, 1);
      setHoverMs(Math.round(clamp(view.left + ratio * view.span, 0, total)));
    }
    const d = dragRef.current;
    if (!d) return;

    if (d.kind === 'scrub') {
      const ratio = clamp((e.clientX - d.rectLeft) / d.width, 0, 1);
      const ms = Math.round(clamp(d.left + ratio * d.span, 0, total));
      const now = performance.now();
      if (now - d.lastSeekAt >= 50) {
        d.lastSeekAt = now;
        onSeek(ms, false);
      }
      return;
    }

    if (d.kind === 'block') {
      if (!d.started) {
        if (Math.abs(e.clientX - d.startX) < 4) return;
        d.started = true;
        onPause();
      }
      const rawDelta = Math.round(((e.clientX - d.startX) / d.width) * d.frozenSpan);
      const snapMs = e.altKey ? 0 : Math.min(80, Math.round((6 / d.width) * d.frozenSpan));
      const unitIdx = units.findIndex(u => u.id === d.unit.id);
      const prev = units[unitIdx - 1];
      const nextU = units[unitIdx + 1];
      const prevOverlap = prev ? Math.max(0, prev.endMs - d.origStart) : 0;
      const nextOverlap = nextU ? Math.max(0, d.origEnd - nextU.startMs) : 0;
      const minStart = prev ? Math.max(prev.startMs, prev.endMs - prevOverlap) : 0;
      const maxEnd = nextU ? Math.min(nextU.endMs, nextU.startMs + nextOverlap) : total;

      let snapLabel = '';
      let boundaryLabel = '';
      const trySnap = (val: number, targets: { ms: number; label: string }[]) => {
        if (snapMs <= 0) return val;
        let best = val;
        let bestDist = snapMs + 1;
        for (const t of targets) {
          const dist = Math.abs(val - t.ms);
          if (dist < bestDist) {
            bestDist = dist;
            best = t.ms;
            snapLabel = t.label;
          }
        }
        return best;
      };

      if (d.mode === 'move') {
        const len = d.origEnd - d.origStart;
        let newStart = d.origStart + rawDelta;
        const snapTargets = [{ ms: positionMs, label: '吸附播放头' }];
        if (prev) snapTargets.push({ ms: prev.endMs, label: `吸附第 ${prev.entryIndices[0] + 1} 段尾` });
        if (nextU) snapTargets.push({ ms: nextU.startMs - len, label: `吸附第 ${nextU.entryIndices[0] + 1} 段首` });
        newStart = trySnap(newStart, snapTargets);
        if (newStart < minStart) {
          newStart = minStart;
          boundaryLabel = prev ? `已到第 ${prev.entryIndices[0] + 1} 段边界` : '已到素材起点';
        } else if (newStart + len > maxEnd) {
          newStart = maxEnd - len;
          boundaryLabel = nextU ? `已到第 ${nextU.entryIndices[0] + 1} 段边界` : '已到素材终点';
        }
        d.previewStart = newStart;
        d.previewEnd = newStart + len;
        d.deltaMs = newStart - d.origStart;
      } else if (d.mode === 'start') {
        let newStart = d.origStart + rawDelta;
        const snapTargets = [{ ms: positionMs, label: '吸附播放头' }];
        if (prev) snapTargets.push({ ms: prev.endMs, label: `吸附第 ${prev.entryIndices[0] + 1} 段尾` });
        newStart = trySnap(newStart, snapTargets);
        if (newStart < minStart) {
          newStart = minStart;
          boundaryLabel = prev ? `已到第 ${prev.entryIndices[0] + 1} 段边界` : '已到素材起点';
        } else if (newStart >= d.origEnd) {
          newStart = d.origEnd - 1;
        }
        d.previewStart = newStart;
        d.previewEnd = d.origEnd;
        d.deltaMs = newStart - d.origStart;
      } else if (d.mode === 'end') {
        let newEnd = d.origEnd + rawDelta;
        const snapTargets = [{ ms: positionMs, label: '吸附播放头' }];
        if (nextU) snapTargets.push({ ms: nextU.startMs, label: `吸附第 ${nextU.entryIndices[0] + 1} 段首` });
        newEnd = trySnap(newEnd, snapTargets);
        if (newEnd > maxEnd) {
          newEnd = maxEnd;
          boundaryLabel = nextU ? `已到第 ${nextU.entryIndices[0] + 1} 段边界` : '已到素材终点';
        } else if (newEnd <= d.origStart) {
          newEnd = d.origStart + 1;
        }
        d.previewStart = d.origStart;
        d.previewEnd = newEnd;
        d.deltaMs = newEnd - d.origEnd;
      } else if (d.mode === 'join' && d.rightUnit) {
        let edge = d.origEnd + rawDelta;
        edge = trySnap(edge, [{ ms: positionMs, label: '吸附播放头' }]);
        const lo = d.origStart + 1;
        const hi = (d.origRightEnd ?? total) - 1;
        edge = clamp(edge, lo, hi);
        d.previewStart = d.origStart;
        d.previewEnd = edge;
        d.previewRightStart = edge;
        d.deltaMs = edge - d.origEnd;
      }

      d.snapLabel = snapLabel;
      d.boundaryLabel = boundaryLabel;
      setDragVisual({
        unitId: d.unit.id,
        rightUnitId: d.rightUnit?.id,
        mode: d.mode,
        origStart: d.origStart,
        origEnd: d.origEnd,
        previewStart: d.previewStart,
        previewEnd: d.previewEnd,
        previewRightStart: d.previewRightStart,
        deltaMs: d.deltaMs,
        snapLabel,
        boundaryLabel,
      });
    }
  };

  const onTracksPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const d = dragRef.current;
    if (!d) return;
    try { e.currentTarget.releasePointerCapture(d.pointerId); } catch {}
    dragRef.current = null;
    pointerBusyRef.current = false;

    if (d.kind === 'scrub') {
      const ratio = clamp((e.clientX - d.rectLeft) / d.width, 0, 1);
      const ms = Math.round(clamp(d.left + ratio * d.span, 0, total));
      onSeek(ms, true);
      if (d.wasPlaying) onResume();
      return;
    }

    if (d.kind === 'block') {
      setDragVisual(null);
      if (!d.started || d.deltaMs === 0) return;
      let res;
      let focusMs = d.previewStart;
      if (d.mode === 'move') {
        res = moveUnit(draft, d.unit.id, d.deltaMs, total, 'move', sourceOrder);
      } else if (d.mode === 'start') {
        res = trimUnit(draft, d.unit.id, 'start', d.previewStart, total, sourceOrder);
      } else if (d.mode === 'end') {
        res = trimUnit(draft, d.unit.id, 'end', d.previewEnd, total, sourceOrder);
        focusMs = d.previewEnd;
      } else if (d.mode === 'join' && d.rightUnit && d.previewRightStart !== undefined) {
        res = adjustJoinEdge(draft, d.unit.id, d.rightUnit.id, d.previewRightStart, total, sourceOrder);
        focusMs = d.previewRightStart;
      }
      if (res?.next && res.changes?.length) {
        const sign = d.deltaMs > 0 ? '+' : '';
        onCommitTiming(res.next, res.changes, focusMs, `${sign}${d.deltaMs} ms`);
      } else if (res?.error) {
        onStatusMessage?.(res.error);
      }
    }
  };

  const onLaneKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.code === 'Space') {
      e.preventDefault();
      onTogglePlay();
      return;
    }
    if (!activeUnit || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    const step = (e.shiftKey ? 100 : 10) * (e.key === 'ArrowLeft' ? -1 : 1);
    const target = e.target as HTMLElement;
    const side = target.dataset.handleSide;
    const res =
      side === 'start'
        ? trimUnit(draft, activeUnit.id, 'start', activeUnit.startMs + step, total, sourceOrder)
        : side === 'end'
          ? trimUnit(draft, activeUnit.id, 'end', activeUnit.endMs + step, total, sourceOrder)
          : moveUnit(draft, activeUnit.id, step, total, 'move', sourceOrder);
    if (res.next && res.changes?.length) {
      const focusMs = side === 'end' ? activeUnit.endMs + step : activeUnit.startMs + step;
      onCommitTiming(res.next, res.changes, focusMs, `${step > 0 ? '+' : ''}${step} ms`);
    } else if (res.error) {
      onStatusMessage?.(res.error);
    }
  };

  const visibleUnits = useMemo(
    () => units.filter(u => u.endMs >= view.left && u.startMs <= view.left + view.span),
    [units, view.left, view.span],
  );

  const needleVisible = positionMs >= view.left && positionMs <= view.left + view.span;
  const needlePct = ((positionMs - view.left) / view.span) * 100;
  const overviewLeftPct = (view.left / total) * 100;
  const overviewWidthPct = Math.max(0.5, (view.span / total) * 100);

  return (
    <div className="subtitle-timeline" data-subtitle-timeline="1">
      <div className="timeline-toolbar row">
        <Btn variant="ghost" size="compact" onClick={() => focusActive(activeUnit, true)} disabled={!activeUnit}>
          聚焦当前段
        </Btn>
        <Btn variant="ghost" size="compact" onClick={() => { setView({ left: 0, span: total }); setFollowPlayhead(true); }}>
          全片
        </Btn>
        <Btn variant="ghost" size="compact" aria-label="缩小波形" onClick={() => zoomAt(1.6)}>−</Btn>
        <output className="timeline-scale" aria-label="可视时长">{(view.span / 1000).toFixed(1)} s</output>
        <Btn variant="ghost" size="compact" aria-label="放大波形" onClick={() => zoomAt(1 / 1.6)}>＋</Btn>
        {!followPlayhead && (
          <Btn variant="ghost" size="compact" onClick={() => {
            setFollowPlayhead(true);
            setView(v => ({ left: clamp(positionMs - v.span * 0.35, 0, Math.max(0, total - v.span)), span: v.span }));
          }}>回到播放头</Btn>
        )}
        {hoverMs !== null && <time className="timeline-hover">{precise(hoverMs)}</time>}
      </div>

      <div
        ref={overviewRef}
        className="timeline-overview"
        role="group"
        aria-label="全片总览"
        onPointerDown={onOverviewPointerDown}
        onPointerMove={onOverviewPointerMove}
        onPointerUp={onOverviewPointerUp}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        onDoubleClick={onOverviewDoubleClick}
      >
        <canvas ref={overviewCanvasRef} />
        <div
          className="timeline-viewport"
          data-overview-viewport="1"
          style={{ left: `${overviewLeftPct}%`, width: `${overviewWidthPct}%` }}
        >
          <span className="timeline-viewport-handle left" data-overview-handle="left" />
          <span className="timeline-viewport-handle right" data-overview-handle="right" />
        </div>
      </div>

      <div
        ref={tracksRef}
        className="timeline-tracks"
        onWheel={onTracksWheel}
        onPointerDown={onTracksPointerDown}
        onPointerMove={onTracksPointerMove}
        onPointerUp={onTracksPointerUp}
        onPointerCancel={cancelDrag}
        onLostPointerCapture={cancelDrag}
        onPointerLeave={() => setHoverMs(null)}
      >
        <div className="timeline-ruler" aria-label="时间尺与波形">
          <canvas ref={rulerCanvasRef} />
          {(!waveWin?.loaded) && (
            <span className="timeline-wave-status">
              {waveLoading ? '正在加载细波形…' : (waveWin?.reason || '细波形未加载')}
            </span>
          )}
        </div>

        <div
          className="timeline-lane"
          role="region"
          aria-label="字幕时间轨"
          tabIndex={0}
          onKeyDown={onLaneKeyDown}
        >
          {dragVisual && (
            <div
              className="timeline-block ghost"
              style={{
                left: `${((dragVisual.origStart - view.left) / view.span) * 100}%`,
                width: `${((dragVisual.origEnd - dragVisual.origStart) / view.span) * 100}%`,
              }}
            />
          )}

          {visibleUnits.map((unit, idx) => {
            const isDragged = dragVisual?.unitId === unit.id;
            const isRightDragged = dragVisual?.rightUnitId === unit.id;
            const startMs = isDragged
              ? dragVisual.previewStart
              : isRightDragged && dragVisual.previewRightStart !== undefined
                ? dragVisual.previewRightStart
                : unit.startMs;
            const endMs = isDragged ? dragVisual.previewEnd : unit.endMs;
            const leftPct = ((startMs - view.left) / view.span) * 100;
            const widthPct = ((endMs - startMs) / view.span) * 100;
            const pixelWidth = ((endMs - startMs) / view.span) * containerWidth;
            const isActive = activeUnit?.id === unit.id;
            const isPlaying = positionMs >= startMs && positionMs < endMs;
            const showHandles = pixelWidth >= 42;
            const nextUnit = visibleUnits[idx + 1];
            const showJoin =
              unit.kind === 'entry' &&
              nextUnit?.kind === 'entry' &&
              unit.endMs === nextUnit.startMs &&
              pixelWidth >= 24;

            return (
              <div key={unit.id}>
                <div
                  className={`timeline-block${isActive ? ' active' : ''}${isPlaying ? ' playing' : ''}${unit.kind === 'reviewGroup' ? ' review' : ''}`}
                  data-timeline-unit={unit.id}
                  style={{ left: `${leftPct}%`, width: `${Math.max(0.2, widthPct)}%` }}
                  onDoubleClick={e => {
                    e.stopPropagation();
                    onSelectEntry(draft.entries[unit.entryIndices[0]].id);
                    focusActive(unit, true);
                  }}
                >
                  {showHandles && (
                    <b
                      className="timeline-handle"
                      data-handle-side="start"
                      tabIndex={isActive ? 0 : -1}
                      aria-label={`调整第 ${unit.entryIndices[0] + 1} 段开始时间`}
                    />
                  )}
                  <span className="timeline-block-label">
                    {unit.kind === 'reviewGroup' ? `待复核 · ${unit.text}` : unit.text}
                  </span>
                  {showHandles && (
                    <b
                      className="timeline-handle"
                      data-handle-side="end"
                      tabIndex={isActive ? 0 : -1}
                      aria-label={`调整第 ${unit.entryIndices[0] + 1} 段结束时间`}
                    />
                  )}
                </div>
                {showJoin && (
                  <div
                    className="timeline-join-handle"
                    data-timeline-join="1"
                    data-left-id={unit.id}
                    data-right-id={nextUnit.id}
                    style={{ left: `${((endMs - view.left) / view.span) * 100}%` }}
                    title="拖动公共分界同时调整相邻两段"
                  />
                )}
              </div>
            );
          })}

          {dragVisual && (
            <div
              className="timeline-drag-badge"
              style={{ left: `${clamp(((dragVisual.previewStart - view.left) / view.span) * 100, 2, 72)}%` }}
            >
              {precise(dragVisual.previewStart)} – {precise(dragVisual.previewEnd)} ({((dragVisual.previewEnd - dragVisual.previewStart) / 1000).toFixed(3)} s · {dragVisual.deltaMs > 0 ? '+' : ''}{dragVisual.deltaMs} ms)
              {dragVisual.snapLabel ? ` · ${dragVisual.snapLabel}` : ''}
              {dragVisual.boundaryLabel ? ` · ${dragVisual.boundaryLabel}` : ''}
            </div>
          )}
        </div>

        {needleVisible && <i className="timeline-needle" style={{ left: `${needlePct}%` }} />}
      </div>
    </div>
  );
}
