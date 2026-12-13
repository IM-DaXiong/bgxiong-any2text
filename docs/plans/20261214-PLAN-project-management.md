# Any2Text 项目管理 · 2026-12-14

用户要求列出全部项目、翻页和删除。基线 main 7013b3c，projects 已按 rowid 倒序返回全部，delete_job 只处理单任务。保留快速切换，弹窗按每页 10 项展示。按依赖顺序实施。

## 交互图
```text
顶部 [当前项目 ▾] [项目管理] → 弹窗 项目管理（共 N 项）
  项目名 / 时长 / ID 前缀     [当前项目或打开] [删除]
  [上一页]  1 / 3  [下一页]
      打开 → 既有保存离开流程
      删除 → 核对项目和影响 → 取消回列表 / 确定后刷新并收页
```

1. src-tauri/src/workspace.rs 新增按 UUID 删除，application.rs 复用任务锁，lib.rs 注册。事务检查所有任务终态、排队清理版本文件、删除关联记录。失败回滚，文件清理沿用启动重试。
2. ui/src/api/any2text.ts、main.tsx、ProjectManager.tsx、style.css 复用 NativeDialog、Btn 和主题。删除当前项切到剩余首项或空态，非当前保留编辑。失败原位提示。
3. 临时库验任务拦截、级联、隔离和原文件保全。构建前端，用模拟项目验证多页、取消、删除、空态。代码可回退，已确认删除的记录不可撤销。

## BGX333 自审（实施前）
- 必需修正：逐任务删除会部分成功，改为一次事务，复用 resultReady、failed、cancelled 判断，未知状态拒绝。确认前阻止删除当前未保存项目，打开复用 selectProject。
- 不能递归删除项目目录。media 可能是唯一可用副本，保留素材、副本和导出，仅清理数据库登记的版本文件。确认页明示边界。删除后同步过滤任务，避免依赖二次读取判定成功。
- 现有全量接口已满足展示，分页放前端。无旧项目删除合同需迁移，不加批删或远端操作。审核通过，进入 BGX666。

## 第一阶段验收
npm.cmd run build 通过，Vite 提示已有大块。cargo test --manifest-path src-tauri/Cargo.toml --lib application::tests 2/2 通过。python -X utf8 scripts/verify-project-ui.py 在 Edge 模拟 IPC 通过 21 项、跨页打开、取消、末页回退、当前项切换及删空。未操作真实库。

## 用户追加 · 目录转字幕 MCP 计划及 BGX333 复审
```text
智能体 → Any2Text --mcp → models / start → 单批队列 → BigBear → 校验 → SRT
                    ↑ status ← 每文件结果及输出路径
```
- main.rs、lib.rs 在 GUI 单实例之前分流 stdio。mcp.rs 显式配置读写根，在根内选输入和输出目录，首层音视频按名串行。单进程单批运行，返回批号，查进度与失败。默认中文、首音轨、同名保留扩展名，禁止覆盖。
- 自审：主程序 asr.transcribe 接收单一授权来源，不能直接增加任意路径写入。独立 MCP 由用户配置目录授权，不改既有主程序权限。复用 BigBear、workspace 校验和 export 渲染，避免 GUI 项目堆积。结果先校验再无覆盖落盘。进程退出无自动续跑。验证 stdio 握手、路径限制、真实音视频及重复输出。回退移除注册即可，已导出字幕保留。通过，进入 BGX666。

## MCP 定向验收
cargo build --manifest-path src-tauri/Cargo.toml --locked 通过。scripts/verify-mcp.py 通过本机 BigBear 和 Whisper-tiny 对合成英文 WAV、MP4 实测，每份两条字幕，重复跳过，输入和输出越界均拒绝。打包后复验目录身份复核。未改用户智能体配置。
