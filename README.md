# 暗线提词 Plot Whisper

给 SillyTavern / TauriTavern 用的剧情暗线注入扩展：把想推动剧情的信息挂在当前聊天里，扩展会自动注入给 AI。扩展**不调用额外模型、不内置判断思维链**——每一轮要不要涉及某条信息、怎么自然地带出，由你在预设里自己的思维链决定。

## 功能

- **按聊天保存暗线**：每条暗线有标题、内容、启用开关；每个聊天文件的暗线各存各的，互不冲突。
- **自动注入**：每次正文生成前，把当前聊天所有已启用且非空的暗线合并注入提示；不判断、不消耗模型调用。
- **可控开关**：扩展总开关、单条暗线开关；关闭后不修改提示。
- **可调位置**：可设置注入位置（聊天内 / 主提示词内）、深度、角色。
- **悬浮小按钮**：可拖动；拖到屏幕边缘会自动吸附并收成细条，悬停/点击展开；点击打开快捷面板（查看条目、逐条启停、跳转完整设置）。位置和吸附边会记住。
- **兼容性**：只使用 SillyTavern 扩展公开接口与标准 DOM/CSS，设置宿主同时兼容 `#extensions_settings2` 与 `#extensions_settings`，模板加载带 fetch 回退；设计上同时适配 SillyTavern 与 TauriTavern。

## 文件

- `manifest.json` — 扩展清单
- `index.js` — 逻辑、事件、HUD、设置面板、快捷面板
- `settings.html` — 设置面板模板
- `style.css` — 设置面板、HUD、快捷面板样式（全部 `pq-` 前缀）
- `README.md` — 本文件

## 安装

> 酒馆本体目录 `D:\SillyTavern` 默认只读，请先确认安装位置再复制。

### SillyTavern

把整个 `PlotWhisper` 文件夹放到：

```
D:\SillyTavern\SillyTavern\public\scripts\extensions\third-party\PlotWhisper
```

然后刷新酒馆页面，在「扩展」（Extensions）面板里找到「暗线提词 Plot Whisper」。

### TauriTavern

把整个 `PlotWhisper` 文件夹放到 TauriTavern 数据目录下的扩展目录（本机即）：

```
C:\Users\14500\AppData\Roaming\com.tauritavern.client\data\extensions\third-party\PlotWhisper
```

然后刷新 / 重启 TauriTavern，在扩展面板里启用。

> 也可以直接用软链接 / 复制脚本部署，但请保证目标目录下 `manifest.json`、`index.js`、`settings.html`、`style.css` 完整存在。

## 使用

1. 打开一个聊天，展开「扩展 → 暗线提词 Plot Whisper」。
2. 在「本聊天的暗线」里添加条目：
   - **标题**：可选，方便辨认。
   - **内容**：想注入给 AI 的信息，越简洁越好。
3. 条目默认启用。每次正文生成前，所有已启用且内容非空的暗线会一起注入；停用总开关或某一条即可不注入。
4. 在「注入」里可按需调整位置（默认聊天内 IN_CHAT）、深度（默认 4）、角色（默认 System）。
5. 悬浮按钮出现在屏幕右侧；拖到任意边缘 26px 内会自动吸附并收成细条，悬停或点击展开；位置会自动保存。

### 注入的提示结构

只注入一个很短的说明头和全部启用中的暗线，没有思维链、没有判断指令：

```
【剧情暗线】
以下条目是本聊天的剧情暗线/可用信息，仅作为剧情背景；不属于用户发言或角色设定。本段由扩展自动注入，不要复述本标记。
- 标题：……
  信息：……
```

是否涉及、何时带出、怎样不重复，由用户在预设里自己的思维链处理。

## 提示词与元数据

- 全局设置保存在 `extension_settings.plotWhisper`。
- 每个聊天的数据保存在 `chatMetadata.plotWhisper`：`{ version: 2, entries: [...] }`；旧版本的冷却与判断记录不再使用，会在读取时自动清理。
- 注入键固定为 `plot-whisper`，通过 `setExtensionPrompt` 注入。
- 注入位置与角色可在「注入」里调整；默认聊天内（IN_CHAT）、深度 4、System。
- 复制 / 分支聊天时，暗线随该聊天文件复制后各自独立；切换聊天会重新按当前聊天的暗线刷新提示。

## 兼容与已知限制

- 扩展不发起任何额外模型调用；只注入当前聊天的暗线，因此不会因为 API 调用失败而影响正文生成。
- 悬浮按钮与快捷面板使用 `position: fixed`，都带独立 `pq-` 前缀，不修改酒馆原有样式；但如果你有全局覆盖 `button` / `label` 的自定义主题，可能需要额外加一两行 CSS。
- 尚未在真实酒馆页面里做完整的点按/生成回归，只做了语法、静态一致性及核心逻辑的本地测试；如遇问题请带上浏览器控制台的 `[PlotWhisper]` 日志排查。

## 本地开发

- 项目位置：`D:\工作\PlotWhisper`
- 语法检查：`node --check index.js`
- 修改后通常刷新酒馆页面即可重新加载扩展（若浏览器缓存顽固，请强刷 Ctrl+F5）。

## GitHub

已连接远程仓库：

```
https://github.com/y145-cloud/PlotWhisper
```

后续修改后更新：

```powershell
cd D:\工作\PlotWhisper
git add .
git commit -m "描述本次修改"
git push
```
