import { useState, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import type { Correction, TimingChange } from '../api/any2text';
import { Btn, UiRangeSlider } from '../uiChrome';
import { precise } from './BoundaryReviewPanel';
import { SubtitleTimeline } from './SubtitleTimeline';

interface Props {
  projectId: string;
  player: RefObject<HTMLMediaElement | null>;
  source: string;
  audio: boolean;
  peaks: number[];
  position: number;
  length: number;
  format: (ms: number) => string;
  draft: Correction;
  sourceOrder?: Map<string, number>;
  activeId: string;
  pointerBusyRef: MutableRefObject<boolean>;
  ready: () => void;
  track: () => void;
  seek: (ms: number) => void;
  selectEntry: (id: string) => void;
  commitTiming: (next: Correction, changes: TimingChange[], focusMs?: number, message?: string) => void;
  statusMessage?: (msg: string) => void;
  fail: (reason: string) => void;
  relocate: ReactNode;
}

export function SubtitlePlayer({
  projectId,
  player,
  source,
  audio,
  peaks,
  position,
  length,
  format,
  draft,
  sourceOrder,
  activeId,
  pointerBusyRef,
  ready,
  track,
  seek,
  selectEntry,
  commitTiming,
  statusMessage,
  fail,
  relocate,
}: Props) {
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [videoCollapsed, setVideoCollapsed] = useState(false);
  const Media = audio ? 'audio' : 'video';

  const pauseMedia = () => {
    const media = player.current;
    if (media && !media.paused) media.pause();
  };
  const resumeMedia = () => {
    const media = player.current;
    if (media && media.paused) {
      void media.play().catch(reason => {
        if (reason.name !== 'AbortError') fail('无法播放，请检查素材或重新定位。');
      });
    }
  };
  const toggle = () => {
    const media = player.current;
    if (!media) return;
    if (media.paused) resumeMedia();
    else media.pause();
  };

  return (
    <>
      <div className="player-heading">
        <h2>定位与字幕</h2>
        <div className="row">
          {source && !audio && (
            <Btn variant="ghost" size="compact" onClick={() => setVideoCollapsed(v => !v)}>
              {videoCollapsed ? '展开画面' : '收起画面'}
            </Btn>
          )}
          {relocate}
        </div>
      </div>
      <div className="subtitle-player" role="group" aria-label="字幕播放器">
        {source && (
          <Media
            ref={node => { player.current = node; }}
            src={source}
            preload="metadata"
            style={!audio && videoCollapsed ? { display: 'none' } : undefined}
            onClick={toggle}
            onLoadedMetadata={() => { ready(); track(); }}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onEnded={() => setPlaying(false)}
            onTimeUpdate={track}
            onSeeked={track}
            onVolumeChange={e => { setVolume(e.currentTarget.volume); setMuted(e.currentTarget.muted); }}
            onRateChange={e => setRate(e.currentTarget.playbackRate)}
            onError={() => { setPlaying(false); fail('当前编码无法直接播放，请重新定位素材。'); }}
          />
        )}
        <SubtitleTimeline
          projectId={projectId}
          mediaSource={source}
          draft={draft}
          sourceOrder={sourceOrder}
          activeId={activeId}
          durationMs={length}
          positionMs={position}
          playing={playing}
          overviewPeaks={peaks}
          pointerBusyRef={pointerBusyRef}
          onSelectEntry={selectEntry}
          onSeek={ms => seek(ms)}
          onPause={pauseMedia}
          onResume={resumeMedia}
          onTogglePlay={toggle}
          onCommitTiming={commitTiming}
          onStatusMessage={statusMessage}
        />
        <div className="player-controls">
          <Btn variant="accent" aria-label={playing ? '暂停' : '播放'} disabled={!source} onClick={toggle}>
            <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <path d={playing ? 'M3 2h4v12H3zM9 2h4v12H9z' : 'M3 1l11 7-11 7z'} />
            </svg>
          </Btn>
          <time>{precise(Math.max(0, Math.round(position)))} <span>/ {format(length)}</span></time>
          <div className="player-options">
            <Btn
              variant="ghost"
              disabled={!source}
              onClick={() => {
                if (player.current) {
                  player.current.playbackRate =
                    ({ 0.75: 1, 1: 1.25, 1.25: 1.5, 1.5: 2 } as Record<number, number>)[rate] ?? 0.75;
                }
              }}
              aria-label={`播放速度 ${rate} 倍`}
            >
              {rate}×
            </Btn>
            <Btn
              variant="ghost"
              disabled={!source}
              aria-label={muted || !volume ? '取消静音' : '静音'}
              onClick={() => {
                const media = player.current;
                if (!media) return;
                media.muted = volume > 0 && !muted;
                if (!volume) media.volume = 1;
              }}
            >
              <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="2" aria-hidden="true">
                <path d="M3 9h4l5-4v14l-5-4H3z" />
                <path d={muted || !volume ? 'M16 9l6 6m0-6-6 6' : 'M16 8q4 4 0 8m3-11q7 7 0 14'} />
              </svg>
            </Btn>
            <div className="player-volume">
              <UiRangeSlider
                aria-label="音量"
                min={0}
                max={100}
                step={1}
                value={muted ? 0 : Math.round(volume * 100)}
                onChange={value => {
                  if (player.current) {
                    player.current.muted = false;
                    player.current.volume = value / 100;
                  }
                }}
              />
            </div>
            {source && !audio && (
              <Btn
                variant="ghost"
                onClick={e => {
                  const panel = e.currentTarget.closest('.subtitle-player');
                  const action = document.fullscreenElement ? document.exitFullscreen() : panel?.requestFullscreen();
                  void action?.catch(() => fail('无法切换全屏。'));
                }}
              >
                全屏
              </Btn>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
