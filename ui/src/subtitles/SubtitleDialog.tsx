import { useLayoutEffect, useRef, useState, type PointerEvent, type ReactNode } from 'react';
import { Btn, NativeDialog } from '../uiChrome';

const clamp = (n: number, max: number, min = 8) => Math.max(min, Math.min(max, n));
const edges = ['n','e','s','w','ne','nw','se','sw'];
export function SubtitleDialog({title, close, children, footer, compact = false, locked = false}: {
  title: string; close(): void; children: ReactNode; footer: ReactNode; compact?: boolean; locked?: boolean;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const outside = useRef(false);
  const [bounds, setBounds] = useState<React.CSSProperties>({});
  useLayoutEffect(() => {
    const reset = () => setBounds({});
    window.addEventListener('resize', reset);
    const node = panel.current!;
    const focus = requestAnimationFrame(() => node.querySelector<HTMLButtonElement>('.subtitle-footer button:not(:disabled):last-child')?.focus());
    return () => { cancelAnimationFrame(focus); window.removeEventListener('resize', reset); };
  }, []);
  function drag(e: PointerEvent<HTMLDivElement>, direction: string) {
    if (e.button || (e.target as Element).closest('button')) return;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    const {left, top, right, bottom, width, height} = panel.current!.getBoundingClientRect();
    const minW = Math.min(560, width), minH = Math.min(360, height);
    handle.onpointermove = event => {
      if (event.pointerId !== e.pointerId) return;
      const x = event.clientX - e.clientX, y = event.clientY - e.clientY;
      const w = innerWidth - 8, h = innerHeight - 8;
      if (!direction) return setBounds({left: clamp(left+x,w-width), top: clamp(top+y,h-height), width, height});
      const l = direction.includes('w') ? clamp(left+x,right-minW) : left;
      const t = direction.includes('n') ? clamp(top+y,bottom-minH) : top;
      const r = direction.includes('e') ? clamp(right+x,w,left+minW) : right;
      const b = direction.includes('s') ? clamp(bottom+y,h,top+minH) : bottom;
      setBounds({left:l, top:t, width:r-l, height:b-t});
    };
    handle.onlostpointercapture = () => { handle.onpointermove = null; };
  }
  return <NativeDialog className="subtitle-stage" title={title} onClose={close}>
    <div className="subtitle-mask" onPointerDown={e => { outside.current = !e.button && e.target === e.currentTarget; }}
      onPointerUp={e => { if (outside.current && e.target === e.currentTarget) close(); outside.current = false; }}>
      <div className={'subtitle-dialog' + (compact ? ' compact' : '')} ref={panel} style={bounds}>
        <div className="row spread subtitle-title" onPointerDown={e => drag(e,'')}>
          <h2>{title}</h2>{!locked && <Btn variant="ghost" aria-label="关闭" onClick={close}>×</Btn>}
        </div>
        <div className="subtitle-body">{children}</div>
        <div className="row subtitle-footer">{footer}</div>
        {!compact && edges.map(d => <div key={d} className="subtitle-edge" data-dir={d}
          style={{cursor:d+'-resize'}} onPointerDown={e => drag(e,d)} />)}
      </div>
    </div>
  </NativeDialog>;
}
