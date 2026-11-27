# 句段听写工作台 / Sentence Dictation Workbench

Obsidian 桌面插件。逐句播放语音进行听写练习：原文与译文默认模糊，鼠标悬停短暂预览，单击锁定显示；切换句段后自动恢复模糊状态。按笔记记录听写进度，并可从编辑器光标定位当前句段。

An Obsidian desktop plugin for sentence-by-sentence dictation practice. Source and translation are blurred by default, peeked on hover, and pinned on click. Progress is saved per note, and the current sentence can be located from the editor cursor.

---

## 运行环境（使用前先确认）/ Runtime environment

| 项目 | 要求 | 说明 |
|---|---|---|
| Obsidian | 1.5.0 及以上，**仅桌面端**（Windows / macOS / Linux） | 移动端和 Publish 不支持插件；vault 必须在本机可写 |
| Python | 3.9+，命令行可执行 `python` 或 `python3` | 只用于逐句语音合成，不参与 Obsidian 本身运行 |
| edge-tts | 已安装：`python -m pip install edge-tts` | 播放时联网合成 MP3，无需额外付费 API |
| 网络 | 能访问 Edge TTS 服务 | 首次播放需联网；合成失败时重试即可，不影响文本显示 |
| 译文缓存 | vault 内 `.ai-cache/` | 有已批改译文时直接读取，不产生 API 费用 |
| DeepSeek API Key | **可选** | 仅当某句没有缓存译文时用于补齐；不填也能正常使用其余功能 |
| 磁盘 | vault 下 `.ai-cache/sentence-dictation/audio/` 可写 | 逐句 MP3 缓存目录，自动创建 |

**不需要**：不需要 Node.js 运行时、不需要构建步骤、不需要 Zotero 程序（项目路径里的 “Zotero” 只是 vault 名称）、不需要把笔记或音频上传到任何服务器。

### 验证运行环境 / Verify the environment

在终端执行（macOS / Linux 把 `python` 换成 `python3`）：

```bash
python --version
python -m pip install edge-tts
python -m edge_tts --list-voices
python -m edge_tts --voice en-US-AvaNeural --text "Hello." --write-media test.mp3
```

最后一条命令生成 `test.mp3` 即表示 TTS 环境可用。然后在插件设置面板的 **TTS 解释器路径** 填入实际可用的解释器：Windows 通常填 `python`，macOS / Linux 通常填 `python3`，也可填绝对路径（例如本机原先的 `C:\...\python.exe`）。

---

## 功能 / Features

- **逐句语音**：按句调用本机 `edge-tts` 合成，自动识别 EN/DE/ZH 并选择语音，可调节语速；MP3 缓存在 `.ai-cache/sentence-dictation/audio/`。
- **双卡显示**：原文与译文分列两张卡片，各自独立控制揭示状态；可开启「双栏同步揭示」。
- **光标定位**：监听编辑器光标，支持「定位光标所在句段」「光标联动」「朗读选中内容」。
- **进度记录**：按笔记保存句段索引与文本锚点；重新打开自动回到上次位置。清洗规则升级时自动迁移旧进度。
- **译文**：优先读取 `.ai-cache` 中已批改的标准译文；缺失时调用 DeepSeek 并缓存。
- **Markdown 清洗**：链接、图片、嵌入卡片、脚注/引用标号、格式符号等不会混入朗读文本，且保留原文偏移供光标定位。

---

## 安装 / Installation

### BRAT（推荐，适合其他人安装）

1. 在 Obsidian「设置 → 第三方插件」中安装并启用社区插件 **BRAT**。
2. 打开 BRAT 设置，点击 **Add Plugin**，填入仓库地址：`hollis0v0/sentence-dictation`。
3. 在插件列表启用 **Sentence Dictation Workbench**。
4. 完全重启 Obsidian（或按提示 Reload），再按 `Ctrl+Shift+D` 打开侧栏。

BRAT 直接从仓库 `main` 分支读取根目录的 `manifest.json`、`main.js`、`styles.css`，因此无需等待 Release 附件或社区审核。本插件**目前尚未提交社区插件目录**，其他用户请通过 BRAT 或手动方式安装。

### 手动安装

从仓库 `main` 分支下载 `manifest.json`、`main.js`、`styles.css`，放到对应目录：

| 系统 | 插件目录 |
|---|---|
| Windows | `%APPDATA%\obsidian\<vault名>\.obsidian\plugins\sentence-dictation\` |
| macOS | `~/Library/Application Support/obsidian/<vault名>/.obsidian/plugins/sentence-dictation/` |
| Linux | `~/.config/obsidian/<vault名>/.obsidian/plugins/sentence-dictation/` |

重启 Obsidian，在「设置 → 第三方插件」中启用；点击左侧功能区耳机图标或按 `Ctrl+Shift+D` 打开右侧栏。

### 从源码安装

仓库无需构建：把根目录三个文件复制到上述插件目录即可。历史版本快照在 `history/v1`–`history/v4`，Git 标签为 `v1.0.0`–`v1.4.0`。

---

## 使用 / Usage

**最短流程**：打开一篇 Markdown 笔记 → `Ctrl+Shift+D` 打开侧栏 → 点击播放按钮 → 听完后点下一句 → 想核对时用鼠标悬停或单击卡片。

| 操作 | 效果 |
|---|---|
| `Ctrl+Shift+D` | 显示 / 隐藏侧栏（关闭时视图被移除，不留可见元素） |
| 播放按钮 | 播放 / 停止当前句段；连续播放开关在语音区 |
| 悬停卡片 | 短暂预览该栏文本，默认 2500 ms，超时后恢复模糊 |
| 单击卡片 | 锁定显示；再次单击恢复模糊 |
| `⇄` | 双栏同步揭示开关：开启后任一栏的操作同时作用于原文与译文 |
| 上一句 / 下一句 | 切换句段；**两栏的锁定/预览状态同时清零**，切回时仍是模糊状态 |
| 光标定位区 | 把编辑光标放在正文句段上，点「定位光标所在句段」或「朗读选中内容」 |
| 句段索引 | 展开后跳转到任意句段 |
| 进度 | 自动按笔记保存；设置面板可重置当前文献进度或全部进度 |

**揭示规则**：原文与译文默认 `blur(6px)`；悬停只临时显示对应栏；单击才固定显示；切换句段一定会重置，重新切回不会保留上一次的显示状态。

**译文来源**：优先匹配 `.ai-cache` 中已批改的标准译文；没有缓存且配置了 DeepSeek API Key 时才联网补齐并缓存，不会重复付费。设置面板的「从现有脚本读取」按钮可直接复用本机 `Translation_Exercise_Generator.core.js` 中的 Key。

---

## 设置 / Settings

| 设置项 | 用途 |
|---|---|
| TTS 解释器路径 | 含 `edge-tts` 的 Python 解释器，`python` / `python3` 或绝对路径 |
| 语音 | EN / DE / ZH 三语对应音色，留空则自动识别语言 |
| 指定语音 | 强制所有句段使用同一音色 |
| 语速 | 百分比偏移，负数更慢，适合听写 |
| 悬停预览时长 | 鼠标移开后文本保持可见的毫秒数 |
| 光标联动 | 编辑器光标移动时自动定位到对应句段（不改写已保存进度） |
| 最小句段长度 | 过滤标题、署名、图注等短行 |
| DeepSeek API 密钥 | 可选，仅用于补齐缺失译文 |

---

## 开发与发布环境（维护者）/ Development & release

- **开发**：插件是原生 CommonJS JavaScript，无构建步骤。改动后用 Node.js 做语法检查：
  ```bash
  node --check main.js
  ```
  功能验证建议用真实 Markdown 笔记跑分句与光标偏移测试，不要只测样例字符串。
- **版本回溯**：`history/v1`–`history/v4` 为各轮快照，`v1.0.0`–`v1.4.0` 为 Git 标签；发布版与本机安装版唯一差异是 `pythonPath` 默认值改为跨平台命令。
- **发布资产**：Release 页的 `manifest.json` / `main.js` / `styles.css` 由维护者在能访问 `uploads.github.com` 的网络环境上传；若用 git，命令为：
  ```bash
  git tag v1.4.0
  git push origin main --tags
  ```
  然后在该 Release 页面手动附加三个文件。BRAT 不依赖这些附件。
- **社区插件目录：暂缓提交**。上游 `obsidianmd/obsidian-releases` 当前关闭了 Pull Request（页面提示 “An owner of this repository has disabled the ability to open pull requests.”，API 相应返回 404 / GraphQL 返回 `FORBIDDEN`），且插件本身的名称与功能仍在调整，因此不急于申请收录。此前准备的分支 `hollis0v0/obsidian-releases:add-sentence-dictation` 已保留，待名称定稿、上游恢复 PR 后，再基于最新代码重新提交。

### 提交社区目录前的检查清单 / Before submitting

1. **先确定显示名**：`manifest.json` 的 `name` 可随时改，改后发一个新版本即可；但 `id`（当前为 `sentence-dictation`）一旦有人安装就不宜再改，它决定插件目录名与设置数据路径，改动会导致旧进度和配置失联。
2. 检查 `manifest.json` 的 `author`、`description` 是否适合公开发布（当前 `author` 为占位值）。
3. 完成功能打磨后生成新版本标签与 Release 附件，并确认 `versions.json` 已登记该版本。
4. 确认上游仓库的 Pull Request 已重新开放；若开放，在已登录 GitHub 的浏览器中打开对比页，基于**最新分支**提交：
   ```
   https://github.com/obsidianmd/obsidian-releases/compare/master...hollis0v0:obsidian-releases:add-sentence-dictation
   ```
5. 提交后由 Obsidian 团队人工审核，通常需数周；期间 BRAT 安装不受影响。

---

## 版本历史 / Version history

| 版本 | 变更 |
|---|---|
| 1.4.0 | 发布适配：Python 解释器默认改为跨平台命令；整理仓库结构与文档 |
| 1.3.0 | 修复链接解析起始偏移，系统清洗脚注/引用标号/格式符；新增进度迁移 |
| 1.2.0 | 光标定位区完整显示句段，取消 120 字符与两行截断 |
| 1.1.0 | 原文/译文双卡独立显示，侧栏视觉重做，术语统一 |
| 1.0.0 | 初版：逐句音频、模糊/悬停/点击、进度记录、光标定位 |

## 许可证 / License

MIT — 见 [LICENSE](LICENSE)。
