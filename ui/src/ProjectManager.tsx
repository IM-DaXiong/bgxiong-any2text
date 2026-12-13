import { useState } from 'react';
import type { Project } from './api/any2text';
import { Btn, NativeDialog } from './uiChrome';

const size = 10;

export function ProjectManager({ projects, current, dirty, busy, close, open, remove, duration }: {
  projects: Project[];
  current: string;
  dirty: boolean;
  busy: boolean;
  close: () => void;
  open: (id: string) => void;
  remove: (id: string) => Promise<void>;
  duration: (ms: number) => string;
}) {
  const [index, setIndex] = useState(() => Math.max(0, Math.floor(projects.findIndex(p => p.id === current) / size)));
  const [target, setTarget] = useState<Project>();
  const [error, setError] = useState('');
  const pages = Math.ceil(projects.length / size);
  const page = Math.max(0, Math.min(index, pages - 1));
  const cancel = () => {
    if (busy) return;
    setError('');
    if (target) setTarget(undefined);
    else close();
  };
  const confirm = async () => {
    if (!target || busy) return;
    setError('');
    try {
      await remove(target.id);
      setTarget(undefined);
    } catch (reason) { setError(String(reason)); }
  };
  if (target) return <NativeDialog title="删除项目" onClose={cancel} className="small-dialog">
    <p className="project-name">确定删除「{target.name}」（{target.id.slice(0, 8)}）？</p>
    <p>本地任务、字幕版本和候选稿将永久删除。原素材、媒体副本和导出文件会保留。</p>
    {error && <p role="alert" className="alert">{error}</p>}
    <div className="row">
      <Btn disabled={busy} onClick={cancel}>取消</Btn>
      <Btn autoFocus variant="danger" disabled={busy} onClick={() => void confirm()}>{busy ? '删除中…' : '确定删除'}</Btn>
    </div>
  </NativeDialog>;

  return <NativeDialog title="项目管理" className="small-dialog project-manager" onClose={cancel}>
    <div className="project-list" key={page}>
      {!projects.length && <p>暂无项目</p>}
      {projects.slice(page * size, (page + 1) * size).map(item => <div className="project-row" key={item.id}>
        <div className="project-name">{item.name}
          <div className="muted">{duration(item.input.durationMs)} · {item.id.slice(0, 8)}</div>
          {dirty && item.id === current && <span>有未保存的编辑</span>}
        </div>
        <Btn disabled={busy || item.id === current} onClick={() => open(item.id)}>{item.id === current ? '当前项目' : '打开'}</Btn>
        <Btn variant="danger" disabled={busy || (dirty && item.id === current)} onClick={() => setTarget(item)}>删除</Btn>
      </div>)}
    </div>
    <div className="row">
      {pages > 1 && <Btn disabled={!page} onClick={() => setIndex(page - 1)}>上一页</Btn>}
      <span aria-live="polite">共 {projects.length} 项{pages > 1 && ` · ${page + 1} / ${pages}`}</span>
      {pages > 1 && <Btn disabled={page + 1 >= pages} onClick={() => setIndex(page + 1)}>下一页</Btn>}
      <Btn autoFocus disabled={busy} onClick={cancel}>关闭</Btn>
    </div>
  </NativeDialog>;
}
