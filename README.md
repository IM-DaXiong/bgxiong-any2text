> **BAS-3 修订 / 用户 t372–t374 / 2026-11-23**：以仓库根为基准，唯一交付根 `../bgxiong-00-release` 下必须直接平级 `dev-项目名`、`release-项目名`、`cdn-项目名`、`deploy-项目名`，不再有编号分类/主机名/client/ai-story导航外壳。进入项目目录就选/拖成品；包内模块/平台结构照旧，CDN实际对象键不变。按本仓 RELEASE_OUTPUTS.md；同项目/用途/类型/平台/渠道只保留有版本/构建证据的最新完整成品，核验后删旧版，不按复制mtime判断；运行安装目录、源码、配置、缓存不迁移。

> 团队构建/发布/开发测试成品归集规范（2026-11-23）：见 [RELEASE_OUTPUTS.md](RELEASE_OUTPUTS.md)。唯一交付根为 `../bgxiong-00-release`；这是团队开发交付约束，不改变外部用户安装/运行布局。

# 比格熊-any2text

比格熊官网 [www.bgxiong.com](https://www.bgxiong.com)｜微信公众号：天途影像｜[比格熊开发治理 Skill](https://www.bgxiong.com/goods/9p65SRB2Sl)

随比格熊一起发布的创作辅助客户端。通过可替换服务接口调用比格熊识别与文本整理，不维护第二套 ASR。首版目标覆盖 1～2 小时媒体；取回的原文、校订和稿件由客户端保存，停用或更换提供方后仍可编辑导出。

当前已实现 T00～T06。资源机的短样本、十分钟吞吐、两小时冷重启、真实桌面导出和联合安装记录见开发计划 §5.1。计划与设计基线为 v0.4，原型使用演示数据。

- [开发计划](docs/plans/20261112-PLAN-any2text.md)：需求、服务合同、代码证据、T00～T06 阶段与审核记录。
- [UI 交互规范](docs/design/20261112-UI-any2text.md)：五个页面、连接/断开、取回、校订、候选和导出行为。
- [可点击 UI 原型](docs/design/any2text-ui.html)：浏览器直接打开或刷新，无需构建，不访问网络；编辑仅保存在页面内。
- [A01 架构与归属](docs/design/any2text-architecture.png) / [SVG 图源](docs/design/any2text-architecture.svg)。
- [A02 受理、恢复与成果取回](docs/design/any2text-lifecycle.png) / [SVG 图源](docs/design/any2text-lifecycle.svg)。
- [A03 文稿修订与服务替换](docs/design/any2text-revisions.png) / [SVG 图源](docs/design/any2text-revisions.svg)。
- [UI 交互总图](docs/design/any2text-flow.png) / [SVG 图源](docs/design/any2text-flow.svg)。
- [校对页预览](docs/design/any2text-ui-preview.png)、[深色预览](docs/design/any2text-ui-dark-preview.png)；其余五页与连接面板图片见 UI 规范 §6。
- [原型验证结果](docs/design/prototype-validation.json)：53 项定向断言通过，仅证明演示交互，不代表真实服务或产品验收。

[T00 探针](scripts/probe-bigbear.ps1)接收本地语音识别模型配置 ID。调用命令、短样本结果和失败回执见计划 §5。

在其他机器复验时，先启动本机比格熊，通过实时模型目录确认一套支持中文和段级时间戳的本地配置，再用探针显式提交该机的配置 ID。短样本验收需实际取回并读回原文和 SRT。运行产物保存在本机 `artifacts/t00/`，历史设计归档保存在本机 `docs/design/history/`。

## 桌面程序

打开 Any2Text 时自动连接已启动的比格熊；服务未就绪或连接中断时每 5 秒重试，主动断开后本次窗口不自动重连，点击连接或启动比格熊可恢复自动连接。右上角服务状态以浮层展开，不挤压正文，点击外部或按 Esc 收起。可从浮层启动同目录的比格熊。联合安装的 Any2Text 使用比格熊本地 Bridge 的认证接口。开发环境分别启动时，在比格熊启用本地 Bridge 和传输层。连接后导入本机素材，选择音轨和已就绪的语音识别模型。任务结束后点击「取回并保存」，随后可离线校订和导出。整理成稿使用比格熊设置中的默认文本模型。

自动连接与浮层的修复、定向验证和生效边界见[修复记录](docs/plans/20261114-FIX-服务自动连接与浮层.md)。源码更新后，已有打包 EXE 需要重新构建并替换后重启。

外观默认跟随比格熊，也可独立切换五套皮肤。Windows 标题栏随当前皮肤取色。音乐剧转写时，已处理的无词片段在字幕中保留源时间空档。若任务列出待核对的时间段，取回后可在原音中检查这些位置。原故障素材使用 Qwen3-ASR 2.0.4 复验，模型安装与绑定由比格熊管理。升级运行时后，可在同一素材上创建使用新版本的转写任务。

Any2Text 随比格熊一起安装，从比格熊左侧「外挂」启动。组件固定为比格熊安装目录下的 `bgxiong-any2text.exe`。转写使用比格熊的服务和同一套 FFmpeg、Python 与语音识别模型。缺少资源时，在比格熊里联网安装或导入离线资源，装好后在 Any2Text 刷新模型列表。

开发启动使用 `npm ci` 后运行 `npm run desktop -- dev`。比格熊的 `scripts/build-installer-full.ps1` 默认从同级 `bgxiong-any2text` 源码构建并校验组件，也可通过 `-Any2TextArtifactDirectory` 使用已构建的组件和摘要清单。正式发行物只有比格熊安装器，安装时申请管理员授权并允许选择目录。模型和运行时资源经比格熊自己的安装入口供应。

开发版主程序左侧“外挂”也按 EXE 同目录启动。已有 `../bgxiong-00-release/dev-bgxiong-any2text` 组件时，运行 `powershell -ExecutionPolicy Bypass -File scripts/deploy-dev-component.ps1`，校验后部署到 `../bgxiong-00-release/dev-bgxiong-ai-story/debug/`，无需安装联合包或重新编译主程序。自定义开发输出位置用 `-HostExecutable` 指定完整主程序 EXE 路径。此命令复用已有组件，不代表重新构建最新源码；组件代码修改后先重新构建。不同摘要的已部署组件会明确报错，需关闭并保全旧文件后替换。若主程序启动时尚未启用 Any2Text Bridge 能力，保存工作并重启主程序后再连接。排错与验证见[开发版外挂入口修复记录](docs/plans/20261113-FIX-开发版外挂入口缺少组件.md)。

后续修改沿同一 PLAN、UI 规范及 SVG/HTML 原位修订，并刷新对应预览。

## 关于比格熊

比格熊官网 [www.bgxiong.com](https://www.bgxiong.com)｜微信公众号：天途影像｜[比格熊开发治理 Skill](https://www.bgxiong.com/goods/9p65SRB2Sl)

## 项目管理和 MCP 批量字幕

顶部「项目管理」每页展示 10 项，可打开或确认删除。未保存编辑先保存或放弃，未结束任务先处理。删除仅清理本地项目记录、任务、候选稿和字幕版本。原媒体、项目媒体副本和已导出文件保留。

先启动比格熊，确认本地转写模型就绪。将以下 stdio 服务加入智能体 MCP 配置，替换程序位置和两个已存在的授权根。仅授权需要处理的目录。此入口独立于主程序 Creator MCP，启动时不打开窗口，也不向 GUI 添加项目。

```json
{
  "mcpServers": {
    "any2text": {
      "command": "D:/BigBear/bgxiong-any2text.exe",
      "args": ["--mcp"],
      "env": {
        "ANY2TEXT_INPUT_ROOT": "D:/素材",
        "ANY2TEXT_OUTPUT_ROOT": "D:/字幕"
      }
    }
  }
}
```

1. 调用 `any2text_models` 查询模型 ID 和语言。省略 `modelId` 时仅选比格熊标记 `isDefault` 的本地模型，指定时严格匹配该 ID。`canPrepare` 表示可按需准备，`ready` 是当前状态。缺少默认、资源不齐或语言与时间戳不支持时返回错误，不改选其他模型。批次回执给出 `modelId`、`modelName`、`modelSelection` 和 `timing`。
2. 调用 `any2text_start`，例如 `{"inputDir":"访谈","outputDir":"第一期","language":"zh"}`。可加 `modelId`。路径支持授权范围内的绝对路径或相对路径，根目录用 `.`。可新建最后一级输出目录。按文件名逐个处理首层音视频第一条音轨，默认中文。支持 WAV、MP3、M4A、MP4、MOV、MKV、AVI、WebM、AAC、FLAC、OGG。
3. 保持同一 stdio 会话，用返回的 `batchId` 调用 `any2text_status` 直到 `running=false`。检查 `files` 的 saved、failed 和 skipped，失败看 error。输出如 `第一期/采访.mp4.srt`。同名目标已存在则跳过，不检查其内容。当前进程仅保留最近一批，退出后无自动续跑，可重新提交同目录。服务端已提交的任务可能继续运行。
