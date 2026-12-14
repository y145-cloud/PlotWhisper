# 暗线提词 Plot Whisper

给 SillyTavern / TauriTavern 用的剧情暗线注入扩展：你可以把想推动剧情的信息挂在当前聊天里，扩展会自动注入给 AI；配套的「暗线导演」思维链决定每一轮**要不要**涉及某条信息、以及怎么自然地带出，避免每轮都反复强调。

## 功能

- **按聊天保存暗线**：标题、内容、启用开关、独立冷却轮数；每条暗线的使用记录（上次使用轮次、次数）也按聊天保存。
- **两种注入模式**
  - **导演模式**：每次生成前先用当前 API + 可编辑的思维链做一次判断，只把本轮选中的暗线注入提示，并让它们进入冷却。没有自然切入点时完全不注入。
  - **内嵌模式**：不额外调用模型，把思维链和全部已启用暗线一起注入，由正文模型自行取舍（不执行冷却）。
  - 另有关闭注入模式（保留记录）。
- **冷却与上限**：每轮最多使用几条、默认冷却多少轮，都可调；单条暗线可设置自己的冷却或设为 0（不冷却）。判断失败时可按设置回退为内嵌注入或跳过本轮。
- **判断可预览**：设置面板有「判断预览」，只显示思考过程与逐条决定，不消耗冷却、不写入使用状态。
- **悬浮小按钮**：可拖动；拖到屏幕边缘会自动吸附并收成细条，悬停/点击展开，点击打开快捷面板（查看条目、启停、看最近判断、试判断、跳转完整设置）。位置和吸附边会记住。
- **兼容性**：只使用 SillyTavern 扩展公开接口与标准 DOM/CSS，设置宿主同时兼容 `#extensions_settings2` 与 `#extensions_settings`，模板加载带 fetch 回退；设计上同时适配 SillyTavern 与 TauriTavern。

## 文件

- `manifest.json` — 扩展清单
- `index.js` — 逻辑、事件、HUD、设置面板、快捷面板
- `settings.html` — 设置面板模板
- `style.css` — 设置面板、HUD、快捷面板样式（全部 `pq-` 前缀）
- `README.md` — 本文件

## 安装

> 店铺本体目录 `D:\SillyTavern` 默认只读，请先确认安装位置再复制。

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
   - **冷却轮数**：留空跟随全局；填 0 表示不冷却；单独填写则覆盖全局。
3. 选择模式：默认「导演模式」。导演模式每次生成前会额外调用一次当前 API 做判断，建议把「判断输出 token 上限」控制在 500 左右、并保留默认的 JSON 输出要求。
4. 在「判断思维链」里可以按自己的写法改判断标准；支持 `{{maxUse}}`、`{{cooldown}}` 两个占位符；改坏了可一键恢复默认。
5. 悬浮按钮出现在屏幕右侧；拖到任意边缘 26px 内会自动吸附并收成细条，悬停或点击展开；位置会自动保存。

### 导演模式的判断流程

1. 生成前从当前聊天取最近 N 条消息作为剧情上下文（`判断时读取最近消息数`）。
2. 过滤：停用、内容为空、冷却中的条目不会进入候选。
3. 用当前 API 调一次判断模型，要求只输出：
   ```json
   {
     "analysis": "一句话概括本轮剧情与暗线时机",
     "decisions": [
       { "id": "条目id", "use": true, "reason": "简短理由", "hint": "本轮用法" }
     ]
   }
   ```
4. 扩展校验结果：只认候选中存在的 id、强制每轮最多使用上限、未覆盖的条目按跳过处理。
5. 被选中的条目生成一段「本轮导演指令」注入提示；若一条都没选，则本轮完全不注入。
6. 成功使用后记录轮次并进入冷却；同一轮的重新生成不计重复次数。

> 判断模型使用的是酒馆当前选用的 API；如果当前没有可用 API、调用超时、返回不是合法 JSON，按「判断失败时」设置处理。

### 内嵌模式的提示结构

- 指令说明 + 完整思维链 + 全部已启用暗线 + 落笔要求（不点题、不反复、不一次说尽、不复述指令）。
- 思维链明确要求正文模型在心里完成判断，最终只输出正式回复。

## 提示词与元数据

- 全局设置保存在 `extension_settings.plotWhisper`。
- 每个聊天的数据保存在 `chatMetadata.plotWhisper`：暗线条目、使用记录、最近一次判断。
- 注入键固定为 `plot-whisper-director`，通过 `setExtensionPrompt` 注入。
- 注入位置与角色可在「注入位置与角色」里调整；默认聊天内（IN_CHAT）、深度 4、System。

## 兼容与已知限制

- 导演模式会额外消耗一次模型调用（可用「判断输出 token 上限」「判断超时」限制）；如果使用的 API 不支持系统提示词，扩展会自动改用拼接提示的方式。
- 判断模型和正文模型共用当前选用的酒馆 API；切换 API / 模型时行为会随之变化。
- 冷却按「当前聊天消息数」为轮次计；在生成过程中切换聊天或关闭生成，会丢弃本次判断。
- 悬浮按钮与快捷面板使用 `position: fixed`，都带独立 `pq-` 前缀，不修改酒馆原有样式；但如果你有全局覆盖 `button` / `label` 的自定义主题，可能需要额外加一两行 CSS。
- 尚未在真实酒馆页面里做完整的点按/生成回归，只做了语法、静态一致性及核心逻辑（解析、冷却、上限、提示词）的本地测试；如遇问题请带上浏览器控制台的 `[PlotWhisper]` 日志排查。

## 本地开发

- 项目位置：`D:\工作\PlotWhisper`
- 语法检查：`node --check index.js`
- 修改后通常刷新酒馆页面即可重新加载扩展（若浏览器缓存顽固，请强刷 Ctrl+F5）。

## 推送 GitHub

本目录尚未连接远程仓库。初始化并推送：

```powershell
cd D:\工作\PlotWhisper
git init
git add .
git commit -m "feat: PlotWhisper extension for SillyTavern/TauriTavern"
git branch -M main
git remote add origin https://github.com/<你的账号>/PlotWhisper.git
git push -u origin main
```

如果远程仓库已经存在且不是空仓库，先 `git pull --rebase origin main` 再推送；如果账号没登录，先执行 `gh auth login` 或配置好 Git 凭据。
