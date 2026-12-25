<div align="center">

# Tomatodo

**一个好看的本地待办 + 便签应用，菜单栏快速记录是一等公民**

Electron + Vue 3 + SQLite（`node:sqlite` 内建驱动，零原生编译）

[![License: MIT](https://img.shields.io/badge/License-MIT-2EA043.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/humbertcheung/Tomatodo?color=E14B4B)](https://github.com/humbertcheung/Tomatodo/releases/latest)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows-555)

[下载安装](#下载安装) · [功能](#功能) · [界面预览](#界面预览) · [从源码构建](#从源码构建) · [常见问题](#常见问题)

</div>

---

## 简介

Tomatodo 是一个面向个人日常的待办与便签桌面应用：待办、便签、番茄钟三合一，菜单栏（托盘）快速记录面板让你不用切走当前窗口就能随手记一条，便签则像 macOS 备忘录的便签墙一样按颜色铺开。macOS 上还自带三个 WidgetKit 桌面小组件，把当天要做的事直接摆在桌面上。

- **数据 100% 本地**：无账号、无遥测，SQLite（WAL）+ 每条便签一个 RTF 文档
- **每条便签 = 一个 RTF 文档**：富文本与图片在 Word / Pages / Curiota 之间自由粘贴
- **便签支持 Markdown 与公式**：打字即转换（标题 / 列表 / 任务 / 引用 / 代码块 / 公式），粘贴的 Markdown 直接成排版好的正文
- **语音输入与朗读（讯飞）**：说话成文字，或把选中的文字念出来；凭据自己填，只存在本机
- **桌面小组件（macOS）**：今日待办 / 已计划 / 便签三块，实时数据，勾选即完成
- **定时备份 + 一键恢复**：所有待办（JSON）+ 全部便签 RTF 打成一个 zip，按天/工作日/每周自动覆盖
- 原创实现：仅借鉴功能行为，不含任何第三方应用的代码或素材

## 功能

**待办**
- 智能列表：我的一天 / 重要 / 已计划 / 未完成 / 所有任务 / 已完成，计数实时对账
- 步骤、富文本备注、附件（文件 + 链接）、提醒、重复任务（完成后自动派生下一次）
- 备注编辑器支持格式刷快捷键：`⌥⌘C` 复制光标处样式、`⌥⌘V` 刷到选中文本（待办备注与便签编辑器通用）
- 自然语言日期：输入「明天 3点 买菜」自动识别截止与提醒
- 「已计划」页自带截止日 + 提醒字段，新增即落在计划视图里
- 卡片按状态着色（重要 / 逾期 / 今日 / 明日 / 我的一天 / 提醒）

**便签**
- 便签墙六色穿插，置顶、搜索、独立便签弹窗（可拖拽、可缩放、位置记忆）
- 富文本粘贴：HTML / RTF（含 GBK 中文转义与内嵌图片）/ 截图，通通吃得下
- 每条便签在磁盘上就是一个 RTF 文档；缺失的文档启动时自动重建，删除便签会同步删除文档
- 侧栏与卡片列出预览，**公式按公式的样子渲染**（不是 LaTeX 源码）
- **Markdown 快捷输入**：行首写 `# ` / `- ` / `1. ` / `- [ ] ` / `> ` / ` ``` ` / `--- ` 再按空格或回车，立刻变成标题、列表、任务清单、引用、代码块与分割线
- 行内语法写完即生效：`**粗体**` `*斜体*` `~~删除线~~` `` `行内代码` `` `==高亮==` `[文字](链接)` `\*`（转义）
- **数学公式**：`$…$` 行内、`$$…$$` 独立成行，KaTeX 渲染；双击公式可编辑，**右击公式可以删除**
- **粘贴 Markdown 直接成排版好的正文**（从 ChatGPT、豆包、文档里复制的 Markdown 也能识别）
- 代码块是**一整块**（多行共用一个灰色卡片），导出到 Word 也是带底纹的一段

**语音（讯飞）**
- 便签编辑器与**菜单栏快速记录**都能语音输入：说话成文字，识别过程有计时与音量提示
- 「朗读」按钮把选中的文字（或整条便签）念出来，读到哪句高亮哪句
- **凭据自己填**：设置 → 语音，分别填「语音听写」与「语音合成」两个应用的 APPID / APIKey / APISecret，可一键测试连接
- 凭据只保存在本机、只在主进程里使用，**不随安装包分发**

**菜单栏快速记录**
- 左键点击菜单栏番茄图标即弹出：待办 / 便签双通道速记（面板打开时宽 400）
- **语音输入**：输入框旁的麦克风按钮，说完的话直接落进输入框
- 行内展开查看详情、勾选即完成（与点击展开手势隔离）、便签筛选
- 窗口尺寸自由调节（拖拽边缘），大小与位置都记忆
- 标题栏内嵌一张番茄钟小卡片：番茄 logo + 倒计时 + 启停按钮，点「开始」直接切到极简番茄卡片（独立的小窗口）
- 全局快捷键 `⌥⌘T` 开关面板（可自定义），可置顶（置顶后不再点空白关闭）、可拖动，位置与模块顺序均可记忆
- 标题栏内嵌番茄钟小卡片，点「开始」直接切到极简番茄卡片（独立的小窗口）

**桌面小组件（macOS 14+）**
- 三块组件：今日待办、已计划、便签；小号 / 中号 / 大号三种尺寸
- 实时数据：组件直接向运行中的 App 取数，倒计时逐秒走动
- 组件上直接勾选完成待办，点标题跳回 App 对应条目（深链 `tomatodo://`）
- 「今日待办」组件带一张番茄卡片：番茄里的倒计时 + 专注胶囊 + 阶段进度条
- 组件语言跟随 App 语言，浅色 / 深色跟随系统

**天气（我的一天页首）**
- Open-Meteo 免 Key，IP 定位（多源回退）+ 系统时区 + 手动城市三种定位方式
- 24 小时 / 7 日 ECharts 温差图：3 倍像素渲染（文字清晰）、刻度与轴线留足间距、动画天气图标阶梯式动画 + 失焦自动暂停，空闲 CPU 接近 0
- 降雨柱与温度折线**共用一套坐标轴**：0% 立在轴线上、100% 顶到绘图区顶端，和折线的极值对齐（整张图是一件事，不再像上下两张图）
- 温度的 Y 轴**跟着数据走**：最低点下面留 2℃、最高点上面留 3℃（原来的固定 -5℃ 下限取消）—— 夏天冬天都把绘图区用满，折线和柱子始终在轴内，不会溢出
- 温度数字是图里唯一的文字，装在比卡片略深的小标签里（高温琥珀色、最低温浅蓝）—— 压在降雨柱上也一眼看清
- 降雨柱的百分比写在柱脚（贴轴线的一排），不跟温度标签抢位置；柱子越高，概率越大
- **恶劣 / 极端天气提醒**：高温、低温、大风、雷暴、强降雨、强降雪命中时发系统通知（每天去重，可在设置里关掉）
- 天气信息一行写全（城市 / 温度 / 体感 / 湿度），窄窗口才省略

**其他**
- 番茄钟：主进程计时（隐藏窗口也走时准确），25/5 循环 + **极简模式**（一个**独立**的 320×140 迷你窗口，尺寸锁死、不可缩放，只放番茄卡片：暂停 / 重置 / 退出）
- macOS 上的 **Dock 图标保持显示**（菜单栏图标另算）：隐藏 Dock 图标会让 App 变成菜单栏 app，菜单栏弹出时窗口会被压到别的窗口后面
- 便签编辑器自带**右键菜单**：图片上 → 复制图片，选中的文字 → 复制，空白处 → 清空内容（会二次确认）
- 番茄钟的**专注 / 休息可以手动切换**（极简卡片上的胶囊、主窗口侧边栏的按钮都能点）
- **番茄钟结束提示音**：设置 → 提示音 里可以开关提示音，专注结束与休息结束**各选一种**（气泡 / 铃铛 / 水滴，可试听）；系统通知会静音，避免两个声音叠在一起
- 极简模式**只属于番茄钟**：其他功能一律回主窗口执行。默认**不共存**（极简模式独占屏幕，需要主窗口时先关掉它）；设置 → 番茄钟里可以打开「允许极简模式与主窗口共存」，之后两者同屏，触发主窗口功能时主窗口置顶显示
- 定时备份与「从备份恢复」（见下文「数据与备份」）、JSON 导出、Curiota 一键迁移脚本
- 主题：浅色（柔和多彩）/ 赛博朋克深色 / 跟随系统；内容区壁纸 + 模糊

## 界面预览

### 我的一天 · 天气

温度曲线按 3 小时采样，点、标签、柱与横轴完全对齐；天气图标按当前天气动画。
降雨柱和温度线共用同一条坐标轴（0% 立在轴线上）；温度数字装在比卡片略深的小标签里（高温琥珀、低温浅蓝），降雨百分比写在柱脚。

![我的一天](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-myday.png)

### 便签墙

每条便签一个 RTF 文档，颜色穿插、置顶分组、卡片墙 + 独立便签弹窗。

![便签](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-notes.png)

### 便签里的 Markdown 与公式

打字即转换：`# ` 标题、`- ` 列表、`- [ ] ` 任务清单、`> ` 引用、` ``` ` 代码块、`$$…$$` 公式。预览里公式也是公式的样子。

![便签 Markdown](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-note-markdown.png)

### 语音输入与朗读（讯飞）

凭据自己填（设置 → 语音），只存在本机；便签与快速记录都能说话成文字，也能把选中的文字念出来。

![语音设置](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-speech.png)

### 菜单栏快速记录

免切窗口随手记：标题栏里直接启停番茄钟，行内展开看详情，勾选圆圈直接完成，输入框旁的麦克风直接说话成文字。

![快速记录](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-quick.png)

### 桌面小组件

今日待办 / 已计划 / 便签三块组件，实时数据 + 可勾选 + 深链回 App。

![桌面小组件](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-widget.png)

### 极简番茄卡片

启动番茄钟后的极简模式是**自己的窗口**：320×140，尺寸锁死（最小 = 最大，不能拖大拖小），里面只有番茄里的倒计时、专注胶囊、阶段进度条与三个圆形按钮 —— 没有侧边栏、没有搜索、没有设置，那些都回主窗口做。

![极简番茄卡片](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-pomodoro.png)

### 定时备份与恢复

设置 → 数据：开关、频次（每天 / 工作日 / 每周一）、时间一目了然，还能整包恢复。

![定时备份](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-backup.png)

### 赛博朋克深色

![深色模式](https://raw.githubusercontent.com/humbertcheung/Tomatodo/main/docs/screenshot-dark.png)

## 项目结构

```
src/
├─ main/                主进程
│  ├─ index.js            IPC、窗口、启动调度
│  ├─ db.js               SQLite 数据层（node:sqlite，智能列表查询）
│  ├─ tray.js             菜单栏图标、快速记录面板
│  ├─ menu.js             应用菜单（快捷键与命令）
│  ├─ widget.js           小组件数据快照（buildSnapshot）
│  ├─ widget-server.js    小组件本地数据通道（127.0.0.1，只绑回环）
│  ├─ backup.js           定时备份（调度 + 归档 + 恢复）
│  ├─ zip.js              零依赖 ZIP 写入器（deflate/store + CRC32）
│  ├─ zip-read.js         零依赖 ZIP 读取器（备份还原用）
│  ├─ pomodoro.js         番茄钟（主进程计时）
│  ├─ weather.js          Open-Meteo 天气（30 分钟缓存 + 极端天气预警）
│  ├─ speech.js           讯飞语音客户端（听写 + 合成，密钥只在主进程）
│  └─ reminders.js        提醒轮询
├─ preload/index.js     contextBridge 白名单 API
├─ renderer/            Vue 3 界面
│  └─ components/         TaskListView / TaskRow / NotesView / NotePopup
│                          WeatherPanel / QuickApp / PomodoroFocus
│                          SettingsModal / RichToolbar …
└─ shared/              前后端共享
   ├─ rtf.js              自研 RTF 引擎（读写、图片内嵌、GBK 解码）
   ├─ nlp.js              中文自然语言日期解析
   ├─ recurrence.js       重复任务派生
   └─ i18n-mini.js        中英双语
renderer/src/lib/
   ├─ markdown-rules.js   Markdown 输入规则（打字即转换）
   ├─ markdown-paste.js   粘贴的 Markdown → 富文本
   ├─ math.js             KaTeX 公式（渲染、扫描、插入）
   ├─ preview.js          便签预览（公式按公式渲染）
   ├─ speech.js           语音状态（听写 / 朗读）
   └─ flatten-html.js     保存时压平编辑器的嵌套包装
widget/                 macOS WidgetKit 扩展（Swift）
├─ TomatodoWidget/       扩展源码（3 个组件 + 本地数据通道）
└─ generate-project.mjs  手写 .pbxproj（无需 xcodegen）
scripts/
├─ gen-icons.js          全套图标生成（应用图标 / 菜单栏图标）
├─ migrate-curiota.mjs   从 Curiota 迁移便签（--wipe / --reset / --dry-run）
├─ bundle-widget.mjs     把扩展塞进 App 的 Contents/PlugIns
├─ after-pack.js         打包后给 .appex 单独签名（带沙盒 + network.client）
├─ test-rtf.mjs          RTF 引擎回归测试
├─ test-markdown.mjs     便签保存的标记结构回归测试
├─ test-markdown-live.mjs Markdown 规则的真实键事件回归（需先 build）
├─ test-undef.mjs        未声明变量检查（TypeScript 编译器读 JS）
├─ test-counts.mjs       智能列表计数对账
├─ test-weather.mjs      极端天气预警与去重测试
├─ test-backup.mjs       备份与删除联动测试
└─ test-restore.mjs      备份还原端到端测试
```

## 下载安装

到 [Releases](https://github.com/humbertcheung/Tomatodo/releases/latest) 下载：

| 平台 | 文件 | 说明 |
|---|---|---|
| macOS (Apple Silicon) | `Tomatodo-x.y.z-arm64.dmg` | 拖入 Applications |
| Windows x64 | `Tomatodo x.y.z.exe` | 免安装单文件（portable） |
| Windows x64 | `Tomatodo-x.y.z-win.zip` | 解压即用 |

应用未做公证/签名，首次打开：

- **macOS**：右键 → 打开，或在「系统设置 → 隐私与安全性」中允许
- **Windows**：SmartScreen 弹窗选择「仍要运行」

数据目录：macOS `~/Library/Application Support/Tomatodo/`，Windows `%APPDATA%/Tomatodo/`。

> 桌面小组件需要 macOS 14 或更高版本；把 App 拖进「应用程序」后，在桌面右键 →「编辑小组件」里搜 **Tomatodo** 即可添加。

## 从源码构建

```bash
npm install            # 国内网络可加 --registry=https://registry.npmmirror.com
npm run dev            # 开发模式
npm run build          # 构建到 out/
npm run dist           # 打包：macOS dmg / Windows portable + zip

npm test               # 未声明变量 + RTF + 便签标记 + 计数对账（离线）
npm run test:markdown-live  # Markdown 规则的真实键事件回归（先 npm run build）
npm run test:backup    # 备份引擎（需要 Electron）
npm run test:restore   # 备份还原端到端
npm run test:weather   # 极端天气预警
npm run test:focus      # 极简模式窗口（尺寸锁死 / 共存规则）
npm run test:notes      # 专注/休息切换 + 便签右键菜单
```

macOS 小组件需要单独构建并随包一起打进去：

```bash
npm run widget:build   # xcodebuild 编译 WidgetKit 扩展
npm run widget:bundle  # 复制到 resources/widget/
npx electron-builder --mac
```

- 图标由 `scripts/gen-icons.js` 生成（`npx electron scripts/gen-icons.js`），产物已提交，可直接构建
- 打包镜像：`ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`
- 小组件扩展必须带沙盒权限才会被系统图库收录，因此它无法直接读 App 的文件，改走 `127.0.0.1` 上的本地数据通道

## 数据与备份

定时备份把全部数据归档为一个 zip（路径 `~/Documents/Tomatodo/Tomatodo-backup.zip`，每次覆盖）：

```
Tomatodo-backup.zip
├── tasks.json      待办 / 列表 / 步骤 / 附件 / 便签元信息
└── notes/
    ├── <id>.rtf    每条便签对应的 RTF 文档
    └── …
```

- 便签本体存放在 `数据目录/notes/<id>.rtf`，设置 → 数据 → 「打开便签目录」可直接查看
- 删除便签会同时删除其 RTF 文件
- 设置 → 数据 → 「选择备份包并恢复」可把整个备份整包还原（待办 + 便签 + 文档）
- 从 Curiota 迁移：`node scripts/migrate-curiota.mjs --wipe`（一条记录 = 一个便签，含图片；源目录只读）

## 常见问题

**桌面小组件里搜不到 Tomatodo？** 确认用的是 `/Applications` 里的 App（不是解压出来的副本），然后重启一次 App —— 它启动时会把自己注册进系统的组件数据库。macOS 只收录**带沙盒**的组件扩展，Tomatodo 的扩展已带沙盒 + 本地网络权限。

**小组件显示「打开 Tomatodo 以同步数据」？** 组件的数据来自正在运行的 App，先把 Tomatodo 打开即可。

**菜单栏图标没出现？** macOS 菜单栏空间不足时会隐藏图标，建议隐藏几个不常用的菜单栏项；也可以在设置 → 菜单栏里切换图标的单色 / 彩色样式。

**天气不显示？** 首次加载需要网络（Open-Meteo，免 Key）；可在设置 → Weather 中切换手动城市，或直接填城市名搜索。

**番茄钟不跟着窗口走？** 计时跑在主进程里，窗口隐藏或切到极简卡片都不会走偏。

**鼠标移到屏幕顶部弹出菜单栏时，窗口会掉到别的窗口后面？** 那是「隐藏 Dock 图标」的副作用，已经去掉：**App 现在始终显示 Dock 图标**，是 macOS 里的普通 app —— 菜单栏归它自己，弹出时被激活的是它自己，窗口位置不动。（隐藏 Dock 图标会让 App 变成菜单栏 app：它没有自己的菜单栏，窗口只能排在当前前台普通 app 的之下，菜单栏一弹出就被压下去。要用菜单栏 app 的形态，就只能接受这个规则。）

**安装后提示「Apple 无法验证 Tomatodo」？** 那个提示来自 macOS 的 Gatekeeper：安装包没有经过 Apple 公证（notarization），而从网络下载的文件带着隔离标记（quarantine），两者相遇就会拦下。三个办法，任选其一：
- 右击 App → 打开（再输一次密码）—— 最省事
- 终端里执行一次 `xattr -dr com.apple.quarantine /Applications/Tomatodo.app`，之后就能正常双击打开
- 从源码安装：`npm run build:mac && npm run install:mac`（安装脚本会顺手去掉隔离标记）
想一劳永逸：在打包时提供公证凭据（`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 三个环境变量），electron-builder 会自动公证并 staple，此后任何机器下载安装都不会再被拦。

**语音功能用不了？** 设置 → 语音 里还没有填讯飞凭据：在讯飞开放平台分别申请「语音听写」和「语音合成」两个应用，把各自的 APPID / APIKey / APISecret 填进来，点「测试连接」验证。凭据只存在你的电脑上，不会随安装包分发。语音输入还需要 macOS 的麦克风权限（设置 → 语音 → 打开系统设置）。

**换电脑迁移？** 拷贝整个数据目录，或用「导出数据 (JSON)」+ 便签目录一起打包；定时备份的 zip 就是完整的可迁移快照。

## License

[MIT](LICENSE)
