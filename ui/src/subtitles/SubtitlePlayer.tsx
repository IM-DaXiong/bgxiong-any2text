import { useState, type RefObject, type ReactNode } from 'react';
import { Btn, UiRangeSlider } from '../uiChrome';

interface Props {
  player: RefObject<HTMLMediaElement | null>;
  source: string;
  audio: boolean;
  peaks: number[];
  position: number;
  length: number;
  format: (ms: number) => string;
  ready: () => void;
  track: () => void;
  seek: (ms: number) => void;
  fail: (reason: string) => void;
  relocate: ReactNode;
}

export function SubtitlePlayer({ player, source, audio, peaks, position, length, format,
  ready, track, seek, fail, relocate }: Props) {
  const [playing, setPlaying] = useState(false);
  const [volume, setVolume] = useState(1);
  const [muted, setMuted] = useState(false);
  const [rate, setRate] = useState(1);
  const [detail, setDetail] = useState(true);
  const bars = detail ? peaks : peaks.filter((_, i) => i % 4 === 0)
    .map((_, i) => Math.max(...peaks.slice(i * 4, i * 4 + 4)));
  const progress = length ? Math.min(100, position / length * 100) : 0;
  const Media = audio ? 'audio' : 'video';
  const toggle = () => {
    const media = player.current;
    if (!media) return;
    if (media.paused) void media.play().catch(reason => {
      if (reason.name !== 'AbortError') fail('无法播放，请检查素材或重新定位。');
    });
    else media.pause();
  };

  return <>
    <div className="player-heading"><h2>定位与字幕</h2>{relocate}</div>
    {source && <div className="subtitle-player" role="group" aria-label="字幕播放器">
      <Media ref={node => { player.current = node; }} src={source} preload="metadata"
        onClick={toggle} onLoadedMetadata={() => { ready(); track(); }}
        onPlay={() => setPlaying(true)} onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)} onTimeUpdate={track} onSeeked={track}
        onVolumeChange={e => { setVolume(e.currentTarget.volume); setMuted(e.currentTarget.muted); }}
        onRateChange={e => setRate(e.currentTarget.playbackRate)}
        onError={() => { setPlaying(false); fail('当前编码无法直接播放，请重新定位素材。'); }} />
      <div className="waveform">
        <div aria-hidden="true" className="wave-bars">{bars.map((value,i) =>
          <i key={i} className={(i + 1) * 100 <= progress * bars.length ? 'played' : undefined} style={{height:`${Math.max(4,value * 100)}%`}} />)}</div>
        <div className="wave-progress" aria-hidden="true" style={{width:`${progress}%`}} />
        <UiRangeSlider aria-label="波形定位" aria-valuetext={format(position)} min={0} max={length}
          step={10} value={position} onChange={seek} style={{position:'absolute', inset:0, height:'100%', opacity:0}} />
      </div>
      <div className="player-controls">
        <Btn variant="accent" aria-label={playing ? '暂停' : '播放'} onClick={toggle}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <path d={playing ? 'M3 2h4v12H3zM9 2h4v12H9z' : 'M3 1l11 7-11 7z'} />
          </svg>
        </Btn>
        <time>{format(position)} <span>/ {format(length)}</span></time>
        <div className="player-options">
          <Btn variant="ghost" onClick={() => { if (player.current) player.current.playbackRate =
            ({ 0.75: 1, 1: 1.25, 1.25: 1.5, 1.5: 2 } as Record<number, number>)[rate] ?? .75;
          }} aria-label={`播放速度 ${rate} 倍`}>{rate}×</Btn>
          <Btn variant="ghost" aria-label={muted || !volume ? '取消静音' : '静音'} onClick={() => {
            const media = player.current;
            if (!media) return;
            media.muted = volume > 0 && !muted;
            if (!volume) media.volume = 1;
          }}>
            <svg width="18" height="18" viewBox="0 0 24 24" stroke="currentColor" fill="none" strokeWidth="2" aria-hidden="true">
              <path d="M3 9h4l5-4v14l-5-4H3z" />
              <path d={muted || !volume ? 'M16 9l6 6m0-6-6 6' : 'M16 8q4 4 0 8m3-11q7 7 0 14'} />
            </svg>
          </Btn>
          <div className="player-volume"><UiRangeSlider aria-label="音量" min={0} max={100} step={1}
            value={muted ? 0 : Math.round(volume * 100)} onChange={value => {
              if (player.current) { player.current.muted = false; player.current.volume = value / 100; }
            }} /></div>
          {!!peaks.length && <Btn variant={detail ? 'accent' : 'ghost'} aria-pressed={detail}
            onClick={() => setDetail(!detail)}>波形细节</Btn>}
          {!audio && <Btn variant="ghost" onClick={e => {
            const panel = e.currentTarget.closest('.subtitle-player');
            const action = document.fullscreenElement ? document.exitFullscreen() : panel?.requestFullscreen();
            void action?.catch(() => fail('无法切换全屏。'));
          }}>全屏</Btn>}
        </div>
      </div>
    </div>}
  </>;
}
