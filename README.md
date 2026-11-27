# 句段听写工作台 / Sentence Dictation Workbench

Obsidian 桌面插件。逐句播放语音进行听写练习：原文与译文默认模糊，鼠标悬停短暂预览，单击锁定显示；切换句段后自动恢复模糊状态。按笔记记录听写进度，并可从编辑器光标定位当前句段。

An Obsidian desktop plugin for sentence-by-sentence dictation practice. Source and translation are blurred by default, peeked on hover, and pinned on click. Progress is saved per note, and the current sentence can be located from the editor cursor.

## 功能 / Features

- **逐句语音**：使用本机 `edge-tts` 按句合成，自动识别 EN/DE/ZH 并选择语音，可调节语速；MP3 缓存在仓库 `.ai-cache/sentence-dictation/audio/`。
- **双卡显示**：原文与译文分列两张卡片，各自独立控制揭示状态；可开启「双栏同步揭示」。
- **光标定位**：监听编辑器光标，支持「定位光标所在句段」「光标联动」「朗读选中内容」。
- **进度记录**：按笔记保存句段索引与文本锚点；重新打开自动回到上次位置。清洗规则升级时自动迁移旧进度。
- **译文**：优先读取 `.ai-cache` 中已批改的标准译文；缺失时调用 DeepSeek 并缓存。
- **Markdown 清洗**：链接、图片、嵌入卡片、脚注/引用标号、格式符号等不会混入朗读文本，且保留原文偏移供光标定位。

## 环境要求 / Requirements

- Obsidian 1.5.0 及以上，**仅桌面端**。
- Python 3.9+，且已安装 `edge-tts`：`python -m pip install edge-tts`
- 可选：DeepSeek API Key（用于补齐缺失译文）。在设置面板填入，或从已有脚本导入。

## 安装 / Installation

### BRAT（推荐）

1. 安装并启用社区插件 **BRAT**。
2. 在 BRAT 中添加本仓库：`hollis0v0/sentence-dictation`，点击「Add Plugin」。
3. 在弹出的列表中启用 **Sentence Dictation Workbench**。

### 手动安装

从仓库 `main` 分支下载 `manifest.json`、`main.js`、`styles.css`（或 `git clone` 仓库），放到：

```
<你的 vault>/.obsidian/plugins/sentence-dictation/
```

重启 Obsidian，在「设置 → 第三方插件」中启用，然后点击左侧功能区耳机图标或按 `Ctrl+Shift+D` 打开右侧栏。

## 使用 / Usage

| 操作 | 说明 |
|---|---|
| `Ctrl+Shift+D` | 显示 / 隐藏侧栏 |
| 播放按钮 | 播放 / 停止当前句段 |
| 悬停卡片 | 短暂预览该栏文本（默认 2500 ms） |
| 单击卡片 | 锁定显示；再次单击恢复模糊 |
| `⇄` | 双栏同步揭示开关 |
| 光标定位区 | 将光标置于正文句段上，可定位或朗读 |
| 句段索引 | 展开后跳转到任意句段 |

安装后先在设置面板确认 **TTS 解释器路径**：Windows 通常为 `python`，macOS / Linux 通常为 `python3`，也可填绝对路径。

## 版本历史 / Version history

| 版本 | 变更 |
|---|---|
| 1.4.0 | 发布适配：Python 解释器默认改为跨平台命令；整理仓库结构与文档 |
| 1.3.0 | 修复链接解析起始偏移，系统清洗脚注/引用标号/格式符；新增进度迁移 |
| 1.2.0 | 光标定位区完整显示句段，取消 120 字符与两行截断 |
| 1.1.0 | 原文/译文双卡独立显示，侧栏视觉重做，术语统一 |
| 1.0.0 | 初版：逐句音频、模糊/悬停/点击、进度记录、光标定位 |

历史版本源码保存在 `history/v1`–`history/v4`，也可通过 Git 标签 `v1.0.0`–`v1.3.0` 回溯。

## 许可证 / License

MIT — 见 [LICENSE](LICENSE)。
