# SC Singleplayer AI Bridge Client · Player guide

[English](#english) · [简体中文](#simplified-chinese) · [繁體中文](#traditional-chinese)

<a id="english"></a>

## English

[Project overview](../README.md#english) · [Build guide](AI_BUILD_GUIDE.md) · [简体中文](#simplified-chinese) · [繁體中文](#traditional-chinese)

Keep **Host** and the original StarCraft 1.05 single-player game on the game PC. Use **Desktop** on the other PC to direct the AI and read its replies. You can pair the computers and sign in before opening StarCraft. The images below illustrate the interface with example data.

### 1. Set up the game PC

Extract the matching Windows packages on their respective PCs. Keep each `_internal` folder beside its executable. On the game PC, prepare the public API and check the following before opening Host.

- **TinyCC.** Keep the complete x86 TinyCC distribution in `.tools\tcc\` under the API root, with `tcc.exe` directly inside. Host first uses the file named by `SCAPI_TCC` if it exists, then checks `.tools\tcc\tcc.exe` under the selected API root. Keep the compiler after building. Host needs it to compile a loader when preparing a new game using the previous game’s session information.
- **Codex.** Install the native `codex.exe` on the game PC. Host looks in `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe` first, then checks `PATH`.
- **Computer Use.** Host includes the native controls for menus and briefings. The approval dialog opens in Desktop on the controller PC. The requested app runs on the game PC.

![Host illustration showing the game and API paths, pairing and service controls](assets/host-en.png)

1. Open `SCAPI-Host.exe`. Set **Language** at the top. Desktop has its own language setting.
2. Choose the **StarCraft.exe** you will actually run. If Host cannot recognize the version automatically, check that you have the original 1.05 release. This message is advisory. If you move the game, select the executable again. Host finds saves under `save` beside it.
3. For **Public API root folder**, choose the folder containing `scapi`, `tools` and the prepared `build/stage5`. Keep game data outside the API folder. To change paths or pairing later, end the session and click **Stop Host service** first.

### 2. Pair once, then connect

On each PC, open Windows **Settings → Network & internet**, select the active Wi-Fi or Ethernet connection and note its IPv4 address. Use the actual addresses on your LAN.

| Where you enter an address | Which PC | Example only |
|---|---|---|
| Both pairing windows | Game PC | `192.168.1.20` |
| Host firewall prompt | Desktop PC | `192.168.1.42` |

![Pairing illustration showing the identity exchange and game PC address](assets/pair-en.png)

1. Click **Pair computers…** on Host. Open `SCAPI-Desktop.exe` on the other PC. Desktop shows connection settings on first use.
2. Create an identity on each PC, then export each PC’s public `.pem` file. Transfer only those two exported files. Keep private keys on their original machines.
3. On Host, import the Desktop file. On Desktop, import the Host file. Enter the **game PC’s IPv4 address** and the same TCP port on both sides. The default is `47631`. Save on Host with **Save connection settings**, then on Desktop with **Save connection**.
4. Click **Start Host service** if needed. Check for **Waiting for Desktop**. The status, detail line and log below the buttons show what Host is doing. Leave the window open.
5. If a firewall rule is needed, use Host on the **game PC**. Click **Allow Desktop connection…** or **Allow a specific Desktop…**. Check the bundled `_internal/runtime/node.exe`, Host address and port. Enter the **Desktop PC’s IPv4 address**, click **Continue** and approve the Windows prompt if appropriate. The rule applies to that peer and the current network profile. Adding an address keeps older rules.
6. Desktop tries to connect automatically. If it tried too early, click **Reconnect to game host** when available. Wait for the account check. On later launches, start Host first, then Desktop. Both reuse saved settings.

### 3. Sign in and create the team

![Desktop with Max context enabled for Tactics and Operator](assets/desktop-en.png)

For the recommended setup, Interaction uses `gpt-6.1-terra` at `high` with **Max context** off. Tactics and Operator both use `gpt-6.3-astra` with **Max context** on. Choose `xhigh` for Tactics and `medium` for Operator. The arrow shows the default and maximum window sizes.

1. Check the connection and account lines at the top. **Connect to game host** starts initialization if needed. If already signed in, skip login. Otherwise click **Sign in to ChatGPT**, then **Open device authorization page**. Enter the displayed one-time code in your browser, authorize your own account and wait for **Signed in to ChatGPT**. Keep the code private.
2. Leave **Isolated knowledge for custom maps and mods** off for the official campaign. For a custom map or mod, enable it before creating roles. This keeps the standard library and global notes separate. Mod compatibility varies.
3. Click **Refresh model list**. Select a model and reasoning effort for **each** row. For a supported model, you can turn on **Max context** separately for each role before creating it. The option starts off. Longer conversations can increase usage and response time. **Pending** shows an estimate until the first report arrives. Check **Effective input window** for the reported value. Open the selected StarCraft on the game PC and leave it at the main menu so Interaction can check the first screen. Click **Create the three roles** and check all three statuses. To change locked choices, use a new session.
4. Check **Interaction Computer Use**. If a request appears in **Desktop on the controller PC**, check which app it would control on the game PC and what access it needs. Allow access for this session or decline. Keep unrelated windows away from the game. The status line above the tabs reports game and control changes. The diagnostics pane below them shows technical details and errors.

| Role | What to expect |
|---|---|
| Interaction / story | Talks to you, reads the story as it appears and operates authorized menus using Computer Use. |
| Tactics | Uses reports to plan the mission and gives the Operator objectives and conditions. |
| Operator | Uses the restricted game API to move the camera, select units, issue orders and check results. |

### 4. Play your first mission

In **Chat**, type a message and click **Send to Interaction**. Try these in order, waiting for each result.

> Go to the Terran tutorial. Read the briefing and tell me the objectives. Wait for me before starting.

If asked, specify your StarCraft Player ID. Choosing a mission normally leaves you at the end of the briefing. When **Start mission** becomes available, click it or clearly confirm in chat. Host checks Tactics and Operator readiness. If Tips appear, let Interaction handle them. Wait for confirmation of API control before assuming play has begun.

> Ask Tactics to prioritize gathering minerals. Tell me when the first worker starts gathering.

> What did the briefing say about our objective? Just answer, keep the current plan.

Ordinary conversation stays with Interaction. Say explicitly when to relay a message, change the goal or use a particular role or tool. A request to check the screen permits observation. Specify any action separately. A queued order can still fail. Check the result in chat and on the game PC. If you ask why Operator made a move, Interaction asks through Tactics. The question leaves the current orders in place.

**System alerts in Chat.** Desktop names the affected role once per request that receives HTTP 429. Retry counts and elapsed time remain above the tabs. If a completed reply has more line breaks than non-whitespace characters, Chat shows the role and both counts. A literal `\n` also counts as one line break.

**Taking over a menu yourself.** When **Manual control (outside gameplay)** is available, click it and wait for confirmation before using the game PC. Finish your menu work, then click **End manual control and sync**. Interaction checks the screen and waits for instructions. During play, direct the team through chat and leave the game keyboard and mouse to the AI.

**What the AI can see.** Fog of war still applies. A last sighting can be stale. The Operator can see the names and positions of your own units across the map and order already selected units offscreen. Precise current health, shields and energy depend on actual selection and what the panel shows. A minimap mark alone does not identify a unit. To get a fresh report, ask what was observed and when. When Operator requests the minimap, it can also inspect the current game view. Tactics receives the minimap without the main view.

### 5. Pause, resume or end a session

**Save and pause.** Say explicitly if you want the game to stay paused after saving. Check the save and pause confirmations separately. The battle may advance briefly before the Game Menu opens. Wait for the menu and a stopped timer. See [known issues](../README.md#known-issues) for the limits of spell reports and script history.

| Your goal | What to do |
|---|---|
| Pause the game | Send “Open Game Menu and stay paused until I ask you to resume.” Wait for the menu and confirmation. Chat alone does not pause the clock. |
| Resume this mission | Send “Close Game Menu and return control to the AI. Continue the current plan.” Wait for the Operator to be ready and the handoff to finish. A temporary pause while the AI condenses its context can delay this. |
| End AI control | Click **Stop now**. It takes priority even during review. Check the stop result and warnings in diagnostics. If you need a save, request and verify it first. |
| Change roles or start fresh | After a confirmed stop, click **Start new session** when enabled. Refresh the list and configure the roles again. |
| Shut down Host | After confirming the session ended, click **Stop Host service**, check its status, then **Close window**. |

A timeout or lost connection leaves the outcome uncertain. Check Host and StarCraft directly before sending another command.

### 6. Save, load or restart

- **Save and pause.** Send “Save as base01 and stay paused.” Check the game save and the context result separately. Without a request to remain paused, play normally resumes after saving. If the same Save dialog stays open, Host checks the file. Interaction can click Save once more only when the first click was confirmed, the name still matches, Save is enabled and the file has not changed.
- **Continue later.** With the roles running, send “Load base01 for Player ID Alex and continue.” Substitute your own ID and save name. The AI can load from the menu or during play. A matching context restores information such as the briefing and recent dialogue. Without it, ask the AI to check Mission Objectives and explain your plan.
- **Restart from the beginning.** Send “Restart this mission from the beginning without loading a save.” Unsaved progress in this attempt will be lost. Tactical checkpoints are separate. Tactics can request saves or loads during play. Its successful saves have a five-minute cooldown and do not write a player context. Your explicit restart takes precedence over a tactical load. If loading is already under way, Interaction checks the result first.

Open **Save management → Refresh saves** to inspect the list and select a context for details. The list shows up to 200 entries. The StarCraft `.sng` holds the game state. The AI context holds information about that game. If a recent automatic context is available, verify the mission and Player ID, choose the matching `.sng` in the target list and click **Bind to selected save**. Confirm only if you want to replace any existing context for that save. **Delete selected context** removes just the AI context. Neither action changes the `.sng`. Use chat to load the game.

### 7. Inspect learning and review

**Script library.** After connecting to the Host, open Script library next to Save management, even before creating the team. Select a role, then choose previous calls, saved functions, all versions or the current script. Select a record on the left to read its source and origin. Earlier calls are read-only. Coordinates, selections and IDs may be stale. Isolated mode shows only the current session’s library.

**Live role activity.** After the team starts, the right end of each role row shows its activity and elapsed time. Click it to inspect a read-only snapshot of a public script, its recorded results, previous calls or saved versions. Refresh for the latest state. A yielded script may still be pending. A completed script does not prove a game command succeeded. Reasoning appears only with an explicit signal. The viewer never asks a role to respond.

Operator and Tactics may use background scripts and choose their own wake conditions. Messages between the roles interrupt their waits. Operator can stop a chain before its next step. All scripts share the current camera, selection and ordinary action limits.

- **Communication log** shows messages between roles. Newest messages appear first. The first page updates automatically while you stay at the top with no text selected. If you are reading older entries, a notice lets you refresh to return to the latest messages. Each page holds up to 32 entries. A long message can continue on the next page. The log resets for a new mission.
- **Learning** shows learned game objects. Click **Refresh learned objects** and select an item for details. A stable single selection for two continuous seconds lets the AI learn available facts about a unit or building.
- **Role experience** lets you select a role and **All notes**, **Global** or **Current mission**. Refresh and page through its notes. Each role searches its own notebook. Host runs multilingual semantic retrieval locally and can fall back to keywords. To recall a story passage, ask Interaction for the speaker and mission. This retrieval does not make the AI session offline.
- **Mission review** starts after confirmed victory or defeat. Each role reviews its own experience. After victory, wait for all three roles and their writes to finish. There is no fixed review deadline. When invited, click **Next mission** or ask again in chat. Early requests are not replayed. After defeat, Tactics can choose a save or a fresh attempt while Interaction handles the menus. **Stop now** remains available. If the defeat dialog disappears before Interaction clicks OK, recovery can stall on the score screen. Check whether the requested save actually loaded.

### 8. Settings, voice and history

- In **Settings…**, change interface language, interface and chat font sizes or the send shortcut without leaving the session. **Enter** sends by default. Choose **Ctrl+Enter** or **Shift+Enter** to keep Enter for line breaks. Enter confirms a pending input-method selection first.
- For optional dictation, install compatible Whisper Desktop and its libraries on the Desktop PC. Place `ggml-large-v3.bin` beside `whisper-desktop.exe`. In **Whisper Desktop settings**, select the program and model if needed, then choose automatic detection, Chinese or English. Click **Record**, then **Stop and transcribe**, or **Cancel voice input**. Recording ends after two minutes. Local transcription appends to the draft. Check names and commands before sending.
- Open **Settings… → History…** while connected to check storage on Host. Public Host defaults to automatic cleanup at **1024 MiB** of eligible history. Change the limit or turn it off and click **Save to Host**. At session start or confirmed exit, cleanup starts with the oldest completed sessions. For manual removal, click **Preview cleanup…**, check the selection and use **Delete permanently** only if intended. Cleanup covers eligible logs and captures. Active or uncertain sessions, recovery data, saves, contexts, knowledge and experience are protected.

### 9. If something stalls

| Symptom | Check first |
|---|---|
| Cannot connect | Check Host’s listening address, port and the two imported identities. After an address, network or Host folder change, recheck the firewall rule. **Settings… → Edit connection settings** is available when Desktop’s backend is stopped. |
| Host cannot find Codex | Check that the Windows account running Host has access to the native `codex.exe` in the location above or in a folder on its `PATH`. A command that works only in your terminal may be invisible to Host. |
| A mission change, load or restart reports a compiler error after you double-click Host | A temporary PowerShell setting for `SCAPI_TCC` does not carry over to a later launch from File Explorer. Check the selected API root for the complete x86 TinyCC folder. If you use a persistent `SCAPI_TCC`, check that it points to the intended `tcc.exe`. After confirming the session has stopped, reopen Host to pick up changes. |
| Role creation is disabled | Wait for verified sign-in. Check all six model and effort selections. For a 429, read the role, count and elapsed time above the tabs. **OpenAI service status** shows service incidents. Account limits may differ. |
| No visible response | Read diagnostics below the tabs. Check for an approval, a pending briefing, a pause or a review. If delivery is unconfirmed, check the game before repeating the command. Desktop does not resend it automatically. |
| Stop is unconfirmed | If the request timed out, retry **Stop now** when enabled to retrieve the result. Read the Host log and check the game PC directly. Avoid starting another session while control is uncertain. |

<a id="simplified-chinese"></a>

## 简体中文

[项目介绍](../README.md#simplified-chinese) · [构建指南](AI_BUILD_GUIDE.md) · [English](#english) · [繁體中文](#traditional-chinese)

在游戏电脑上运行 **Host** 和原版《星际争霸》1.05 单人游戏。在另一台电脑上用 **Desktop** 指挥 AI、查看回复。可以先配对和登录，再打开游戏。下图均为界面演示，使用示例数据。

### 1. 设置游戏电脑

在两台电脑上分别完整解压同一版本的 Windows 套件。保留可执行文件旁的 `_internal` 文件夹。在游戏电脑上准备好公开 API，打开 Host 前再核对以下三项。

- **TinyCC。** 建议把完整的 x86 TinyCC 放在 API 根目录下的 `.tools\tcc\` 中，打开这个文件夹就应看到 `tcc.exe`。Host 优先使用环境变量 `SCAPI_TCC` 指向的现有文件，找不到时再查所选 API 根目录下的 `.tools\tcc\tcc.exe`。构建后请保留编译器。Host 沿用前一局信息准备新局时，需要现场编译加载器。
- **Codex。** 请在游戏电脑安装原生 `codex.exe`。Host 先查 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`，再查 `PATH`。
- **Computer Use。** Host 已内置操作菜单和简报的原生组件。授权窗口会在操作电脑的 Desktop 上弹出。请求访问的程序在游戏电脑上运行。

![Host 界面演示，包含游戏路径、API 路径、双机配对和后台控制](assets/host-zh-Hans.png)

1. 打开 `SCAPI-Host.exe`，在顶部选择**界面语言**。Desktop 的语言单独设置。
2. 选择实际要运行的 **StarCraft.exe**。如果显示“无法自动确认版本”，请自行核对是否为原版 1.05。这条提示不会拦截启动。移动游戏后重新选择一次程序即可。Host 会在程序所在目录的 `save` 文件夹里找存档。
3. **公开 API 根文件夹**要选同时包含 `scapi`、`tools` 和已编译的 `build/stage5` 的那一层。游戏资料放在 API 目录外。以后要修改路径或配对，先结束会话，再点**停止后台**。

### 2. 首次配对和日常连接

分别在两台电脑的 Windows **设置 → 网络和 Internet** 中打开当前使用的 Wi-Fi 或以太网连接，记下各自的 IPv4 地址。请填实际局域网地址。

| 填写位置 | 填哪台电脑的地址 | 示例 |
|---|---|---|
| 两端的配对窗口 | 游戏电脑 | `192.168.1.20` |
| Host 的防火墙窗口 | 操作电脑 | `192.168.1.42` |

![双机配对界面演示，交换身份文件后填写游戏电脑的地址](assets/pair-zh-Hans.png)

1. 在 Host 点**双机配对…**。在操作电脑打开 `SCAPI-Desktop.exe`，首次运行会显示连接设置。简体界面里的“笔记本”指游戏电脑，“台式机”指操作电脑。
2. 两端各自生成本机身份，分别导出公有身份文件。只交换导出的两个 `.pem` 文件，私钥留在各自电脑上。
3. Host 导入操作电脑的文件，Desktop 导入游戏电脑的文件。两边都填**游戏电脑的 IPv4 地址**和相同的 TCP 端口，默认是 `47631`。先在 Host 点**保存连接设置**，再在 Desktop 保存。
4. 如果 Host 尚未启动，点**启动后台**，等到显示**等待台式机连接**。状态、详细提示和按钮下方的日志会显示当前进度。保持窗口打开。
5. 需要设置防火墙时，在**游戏电脑**的 Host 中点**允许台式机连接…** 或 **允许指定台式机…**。核对随包的 `_internal/runtime/node.exe`、游戏电脑地址和端口。填**操作电脑的 IPv4 地址**，点**继续**，确认无误后按 Windows 提示授权。这条规则仅适用于所填电脑和当前网络配置文件。添加新地址会保留旧规则。
6. Desktop 会自动尝试连接。若连接早于 Host 就绪，等**重新连接笔记本**可用后点击，等待账号检查。以后先开 Host 再开 Desktop，两端会沿用已保存的设置。

### 3. 登录并创建三个角色

![Desktop 角色配置，战术和操作都勾选最大上下文窗口](assets/desktop-zh-Hans.png)

建议交流组选 `gpt-6.1-terra` 和 `high`，保持**最大上下文窗口**关闭。战术和操作两组都选 `gpt-6.3-astra`，都勾选**最大上下文窗口**。战术组选 `xhigh`，操作组选 `medium`。箭头左侧是默认窗口大小，右侧是可选的最大值。

1. 查看顶部连接和账号状态。需要手动初始化时点**连接笔记本**。若已登录可跳过登录步骤。否则点 **ChatGPT 登录**，再点**打开设备授权网页**。在自己的浏览器输入界面显示的一次性码，完成本人授权，等到显示 **ChatGPT 已登录**。不要把一次性码发给别人。
2. 玩官方战役时保持**独立知识库 Scope**未勾选。玩自制或修改地图时，在创建角色前勾选，隔离官方标准库和全局经验。MOD 兼容性因地图而异。
3. 点**刷新可用模型**，给三行角色分别选择模型和推理强度。模型支持扩展时，可在创建角色前为每个角色单独勾选**最大上下文窗口**。默认关闭，长对话可能增加用量和响应时间。显示**待确认**时，窗口大小是预估值。收到首份回报后，可查看该角色的**有效输入窗口**。在游戏电脑打开刚才选择的《星际争霸》程序，停在主菜单，方便交流组首次查看画面。点击**按所选配置创建三个角色**，查看三行状态。配置锁定后，需在新会话里更换。
4. 查看**交流 Computer Use** 状态。如果**操作电脑上的 Desktop** 弹出授权请求，请核对游戏电脑上要访问的程序和所需权限。你可以允许本次会话访问，也可以拒绝。请避免无关窗口遮挡游戏。标签页上方的状态栏会提示游戏和控制权变化，下方的程序诊断显示技术细节和错误。

| 角色 | 分工 |
|---|---|
| 交流 / 剧情 | 和你对话，阅读已经出现的剧情，用 Computer Use 操作获准的菜单。 |
| 战术 | 根据局势报告制定计划，向操作组说明目标和执行条件。 |
| 操作 | 通过受限的游戏 API 移动镜头、选择单位、下达指令并检查结果。 |

### 4. 试玩第一关

在**交流**页输入消息，点**发送给交流角色**。可以依次尝试以下三条，每次先等结果。

> 进入人族战役教学关，读完简报后告诉我任务目标，等我确认再开始。

如果 AI 询问玩家身份，请告诉它游戏中的 Player ID。通常选关后会等简报结束，再请你确认。**开始本关**可用后，点击按钮或在聊天中明确确认。Host 会检查战术和操作两组是否就绪。如果出现 Tips，交给交流组处理。等到系统确认 API 已接管，再判断是否已经开始游玩。

> 请转告战术组，优先采矿。第一个工人开始采矿时告诉我。

> 简报是怎么说任务目标的？只回答问题，保持当前计划。

日常聊天留在交流组。要转达给别人、改变目标、指定角色或工具时，请明确说出来。只要求查看画面时，AI 只应观察。需要操作时另外说明。指令进入队列后仍可能失败，请看交流页的结果和游戏画面。 例如，你可以请交流组代问操作组为什么撤退。战术组负责转回答复，询问本身不改变当前指令。

**交流页的系统提示。** 交流页会提示哪个角色触发了 HTTP 429。同一请求只提示一次，重试次数和持续时间仍显示在标签页上方。每条回复完成后，如果换行数大于非空白正文字符数，交流页会提示角色和两项计数。字面量 `\n` 也算一次换行。

**自己操作菜单。** 当**人工接管(局外)** 可用时，点击并等到确认，再在游戏电脑上操作。完成后点**结束接管并同步**。交流组会重新查看画面，等你下一条指令。局内通过聊天指挥，把游戏键鼠留给 AI。

**AI 能看到什么？** 战争迷雾仍然有效。敌方最后一次出现的位置可能已经过时。操作组能看到全图己方单位的名称和位置，也能给已经选中的屏外单位下令。精确的当前生命、护盾和能量取决于真实选中状态和面板显示。只看小地图色块无法确定单位身份。想了解最新情况，可以问它何时看到了什么。 操作组主动查询小地图时也能查看当前游戏主画面。战术组查询时只收到小地图，不附主画面。

### 5. 暂停、继续和结束会话

**存档并暂停。** 如果希望保存后保持暂停，请在指令中说清楚，并分别核对存档和暂停结果。Game Menu 打开前战斗可能短暂继续，请确认菜单已打开、倒计时已停止。技能反馈和脚本记录的限制见[已知问题](../README.md#known-issues-zh-hans)。

| 想做什么 | 如何操作 |
|---|---|
| 暂停游戏 | 发送“打开 Game Menu 暂停，等我说继续”。等菜单出现并收到确认。普通聊天期间游戏仍会运行。 |
| 继续本关 | 发送“关闭 Game Menu，交还 AI，按原计划继续”。等操作组就绪并完成交接。如果 AI 正在压缩上下文，保护性暂停可能延迟恢复。 |
| 结束 AI 控制 | 点**立即停止**。复盘期间也优先执行。查看程序诊断中的停止结果和警告。需要存档时，先要求保存并核实结果。 |
| 更换角色配置或开始新会话 | 收到停止确认后，等**开始新会话**可用再点击。刷新模型并重新配置角色。 |
| 关闭 Host | 确认会话结束后，点**停止后台**，核对状态，再点**关闭窗口**。 |

超时或断线时，停止结果可能还不确定。再次发令前，请直接检查 Host 和游戏画面。

### 6. 存档、续玩和重开

- **存档后暂停。** 发送“保存为 base01，保存后保持暂停”。分别确认游戏存档和上下文保存结果。没有要求继续暂停时，存档后通常会恢复游玩。 如果原存档窗口仍开着，Host 会核对文件。只有首次点击已确认、存档名一致、保存按钮可用且文件未变化时，交流组才可再点一次保存。
- **以后继续。** 角色创建后发送“读取玩家 Alex 的 base01 存档，继续游玩”。换成自己的 Player ID 和存档名。在主菜单或局内都可以要求读档。匹配的上下文能恢复任务简报、近期对话等信息。若没有上下文，可请 AI 查看 Mission Objectives，并告诉它原来的计划。
- **从头重开。** 发送“本关从头重开，不要读档”。本次尝试中没有保存的进度会丢失。战术组还可以自行申请战术存读档。战术存档成功后有五分钟冷却，不会写入玩家存档上下文。 你明确要求从头重开时，优先执行你的决定。若战术读档已经开始，交流组会先核实读档结果。

在**存档管理 → 刷新存档列表**中选择一条上下文查看详情。列表最多显示 200 条。游戏进度保存在星际的 `.sng` 文件里。AI 上下文记录与这局游戏有关的信息。如果有最近结束对局的自动上下文，先核对关卡和 Player ID，在目标列表选中对应的 `.sng`，点**绑定到所选存档**。确认绑定会覆盖目标已有的上下文。**删除选中上下文**只删除 AI 上下文。两种操作都不会修改 `.sng`。要真正读档，请在交流页下令。

### 7. 查看学习资料和复盘进度

**脚本库。** 连接主机后即可打开「存档管理」旁的「脚本库」，无需先创建角色。选择交流、战术或操作，再选择调用历史、已保存函数、所有版本或当前脚本。点左侧记录查看原文和来源。历史调用仅供查阅，旧坐标、选区与编号可能已经失效。隔离模式只显示当前会话的独立库。

**查看角色正在做什么。** 创建角色后，每行最右侧显示当前活动和持续时间。点击可查看当前公开脚本、回执、调用历史、已保存函数和版本。窗口只读，点击刷新可查看新状态。已让出的脚本可能仍在等待结果，脚本完成也不代表游戏命令成功。只有收到明确的推理状态信号时才显示推理中。查看时不会让角色额外回答。

操作组和战术组可在后台使用脚本，自主选择哪些战况能唤醒自己。两组之间的来信会打断等待。操作组可在下一步提交前中断动作链。所有脚本共用当前镜头、选区和操作间隔。

- **交流记录**显示角色之间的消息。最新消息在上方。停留在首页顶部且未选中文字时会自动更新。浏览旧消息时会提示有更新，点刷新即可回到最新消息。每页最多 32 条，超长消息可以翻页接着看。开始新关时重置。
- **学习资料**显示已学习的游戏对象。点**刷新已学习对象**，再选中一项查看详情。持续单选一个单位或建筑并保持面板稳定两秒，AI 就能学习可获取的资料。
- **角色经验**先选角色，再选**全部笔记**、**全局通用**或**本关临时**，刷新后翻页查看。各角色只检索自己的笔记。Host 在本地做多语种语义检索，模型未就绪时可用关键词查询。想回顾某段剧情，可以告诉交流组关卡和说话人，请它查找原文。AI 会话本身仍需联网。
- **终局复盘**在确认胜利或失败后开始。三个角色各自回顾经验。胜利后等三组完成复盘和经验写入，复盘没有固定总时限。收到提示后点**进入下一关**，也可以重新在交流页发令。提前提出的请求不会自动重放。失败后战术组可以决定读档或从头打，由交流组操作菜单。期间仍可点**立即停止**。 如果失败弹框在交流组点击前消失，恢复可能停在计分板。请核对指定存档是否实际载入。

### 8. 设置、语音和历史记录

- 在**设置…** 中调整界面语言、界面字号、聊天字号和发送快捷键，可保留当前会话。默认按 **Enter** 发送。改为 **Ctrl+Enter** 或 **Shift+Enter** 后，单按 Enter 可换行。输入法选字时，回车优先用于确认。
- 如需语音输入，在操作电脑安装兼容的 Whisper Desktop 和配套程序库，把 `ggml-large-v3.bin` 放在 `whisper-desktop.exe` 旁。在 **Whisper Desktop 设置**中按需选择程序和模型，识别语言可选自动识别、中文或英语。点**录音**，说完点**结束录音并转录**，也可点**取消语音**。最长录音两分钟。本地转录结果会追加到草稿，请检查名称和指令后手动发送。
- 连上 Host 后，在**设置… → 历史记录…** 查看游戏电脑的占用。公开版 Host 默认在可清理历史达到 **1024 MiB** 时自动清理。调整上限或关闭后，点**保存到主机**。会话开始或确认退出时，程序会从最早结束的会话开始清理。手动清理先点**预览清理…**，核对范围后再点**确认永久删除**。清理范围包含符合条件的日志和采集画面。正在使用或状态不明的会话、恢复数据、存档、上下文、知识和经验都会保留。

### 9. 遇到问题时

| 现象 | 先检查什么 |
|---|---|
| 连不上 | 核对 Host 监听地址、端口和双方导入的身份文件。地址、网络或 Host 所在文件夹变化后，重新核对防火墙规则。Desktop 后台停止时可用**设置… → 更新连接设置**。 |
| Host 找不到 Codex | 确认运行 Host 的 Windows 账号能从上述位置或该账号的 `PATH` 目录中找到原生 `codex.exe`。只在某个终端里可用的命令，Host 可能找不到。 |
| 双击启动 Host 后，跨关、读档或重开时报编译器错误 | 在 PowerShell 里临时设置的 `SCAPI_TCC` 不会自动传给以后从文件资源管理器双击启动的 Host。检查所选 API 根目录下是否有完整的 x86 TinyCC。若已长期设置 `SCAPI_TCC`，核对它指向的 `tcc.exe` 是否正确。确认会话已停止后，重新打开 Host 让更改生效。 |
| 创建角色按钮灰色 | 等账号核实完成，检查三个模型和三项推理强度是否都选好了。出现 429 时，可查看上方显示的角色、次数和持续时间。**OpenAI 服务状态**可查服务事件，个人账号还可能有额度限制。 |
| 看不到回应 | 查看标签页下方的程序诊断，检查是否在等授权、简报确认、暂停恢复或复盘。若消息未确认送达，先核实游戏状态再决定是否重复指令。Desktop 不会自动重发。 |
| 停止未确认 | 如果等回执超时，按钮可用后可再点**立即停止**读取结果。查看 Host 日志，直接核对游戏电脑。控制权尚不明确时，先不要另开会话。 |

<a id="traditional-chinese"></a>

## 繁體中文

[專案介紹](../README.md#traditional-chinese) · [建置指南](AI_BUILD_GUIDE.md) · [English](#english) · [简体中文](#simplified-chinese)

在遊戲電腦上執行 **Host** 和原版《星海爭霸》1.05 單人遊戲。在另一台電腦上用 **Desktop** 指揮 AI、查看回覆。可以先配對並登入，再打開遊戲。下圖均為介面示意圖，使用範例資料。

### 1. 設定遊戲電腦

在兩台電腦上分別完整解壓同一版本的 Windows 套件。保留可執行檔案旁的 `_internal` 資料夾。在遊戲電腦上備妥公開 API，開啟 Host 前再確認以下三項。

- **TinyCC。** 建議將完整的 x86 TinyCC 放在 API 根目錄下的 `.tools\tcc\` 中，開啟這個資料夾就應看到 `tcc.exe`。Host 優先使用環境變數 `SCAPI_TCC` 指定的現有檔案，找不到時再查所選 API 根目錄下的 `.tools\tcc\tcc.exe`。建置後請保留編譯器。Host 沿用上一局的資訊準備新局時，需要當場編譯載入器。
- **Codex。** 請在遊戲電腦安裝原生 `codex.exe`。Host 先查 `%LOCALAPPDATA%\OpenAI\Codex\bin\*\codex.exe`，再查 `PATH`。
- **Computer Use。** Host 已內建操作選單和簡報的原生元件。授權視窗會在操作電腦的 Desktop 上出現。要求存取的程式在遊戲電腦上執行。

![Host 介面示意圖，包含遊戲路徑、API 路徑、雙機配對和背景程式控制](assets/host-zh-Hant.png)

1. 打開 `SCAPI-Host.exe`，在頂部選擇**介面語言**。Desktop 的語言單獨設定。
2. 選擇實際要執行的 **StarCraft.exe**。如果顯示「無法自動確認版本」，請自行核對是否為原版 1.05。這條提示不會攔截啟動。移動遊戲後重新選擇一次程式即可。Host 會在程式所在目錄的 `save` 資料夾裡找存檔。
3. **公開 API 根資料夾**要選同時包含 `scapi`、`tools` 和已編譯的 `build/stage5` 的那一層。遊戲資料放在 API 目錄外。以後要修改路徑或配對，先結束工作階段，再按**停止背景服務**。

### 2. 首次配對和日常連線

分別在兩台電腦的 Windows **設定 → 網路和 Internet** 中打開目前使用的 Wi-Fi 或乙太網路連線，記下各自的 IPv4 位址。請填實際區域網路位址。

| 填寫位置 | 填哪台電腦的位址 | 範例 |
|---|---|---|
| 兩端的配對視窗 | 遊戲電腦 | `192.168.1.20` |
| Host 的防火牆視窗 | 操作電腦 | `192.168.1.42` |

![雙機配對介面示意圖，交換身分檔案後填寫遊戲電腦的位址](assets/pair-zh-Hant.png)

1. 在 Host 按**雙機配對…**。在操作電腦打開 `SCAPI-Desktop.exe`，首次執行會顯示連線設定。Desktop 配對視窗中的「臺式機」指操作電腦。
2. 兩端各自建立本機身分，分別匯出公開身分檔案。只交換匯出的兩個 `.pem` 檔案，私鑰留在各自電腦上。
3. Host 匯入操作電腦的檔案，Desktop 匯入遊戲電腦的檔案。兩邊都填**遊戲電腦的 IPv4 位址**和相同的 TCP 連接埠，預設是 `47631`。先在 Host 按**儲存連線設定**，再在 Desktop 儲存。
4. 如果 Host 尚未啟動，按**啟動背景服務**，等到顯示**等待操作電腦連線**。狀態、詳細提示和按鈕下方的記錄會顯示目前進度。請保持視窗開啟。
5. 需要設定防火牆時，在**遊戲電腦**的 Host 中按**允許操作電腦連線…** 或 **允許指定的操作電腦連線…**。核對隨包的 `_internal/runtime/node.exe`、遊戲電腦位址和連接埠。填**操作電腦的 IPv4 位址**，按**繼續**，確認無誤後按 Windows 提示授權。這條規則僅適用於所填電腦和目前網路設定檔。新增位址時會保留舊規則。
6. Desktop 會自動嘗試連線。若連線時 Host 尚未就緒，等**重新連接遊戲電腦**可用後按一下，等待帳號檢查。以後先開 Host 再開 Desktop，兩端會沿用已儲存的設定。

### 3. 登入並建立三個角色

![Desktop 角色設定，戰術和操作都勾選最大上下文視窗](assets/desktop-zh-Hant.png)

建議交流組選擇 `gpt-6.1-terra` 和 `high`，保持**最大上下文視窗**關閉。戰術和操作兩組都選擇 `gpt-6.3-astra`，都勾選**最大上下文視窗**。戰術組選 `xhigh`，操作組選 `medium`。箭頭左側是預設視窗大小，右側是可選的最大值。

1. 查看頂部連線和帳號狀態。需要手動初始化時按**連接遊戲電腦**。若已登入可跳過登入步驟。否則按 **ChatGPT 登錄**，再按**打開設備授權網頁**。在自己的瀏覽器輸入介面顯示的一次性碼，完成本人授權，等到顯示 **ChatGPT 已登錄**。不要把一次性碼發給別人。
2. 玩官方戰役時保持**獨立知識庫 Scope**未勾選。玩自製或修改地圖時，在建立角色前勾選，隔離官方標準庫和全局經驗。MOD 相容性因地圖而異。
3. 按**刷新可用模型**，給三行角色分別選擇模型和推理強度。模型支援擴展時，可在建立角色前為各角色單獨勾選**最大上下文視窗**。預設關閉，長對話可能增加用量和回應時間。顯示**待確認**時，視窗大小是預估值。收到首次回報後，可查看該角色的**有效輸入視窗**。在遊戲電腦打開剛才選擇的《星海爭霸》程式，停在主選單，讓交流組第一次查看畫面時能看到遊戲。點選**按所選配置創建三個角色**，查看三行狀態。設定鎖定後，需在新工作階段中更換。
4. 查看**交流 Computer Use** 狀態。如果**操作電腦上的 Desktop** 出現授權要求，請確認遊戲電腦上要存取的程式和所需權限。你可以允許本次工作階段存取，也可以拒絕。請避免無關視窗遮擋遊戲。分頁上方的狀態列會提示遊戲和控制權變化，下方的程式診斷顯示技術細節和錯誤。

| 角色 | 分工 |
|---|---|
| 交流 / 劇情 | 和你對話，閱讀已經出現的劇情，用 Computer Use 操作獲準的選單。 |
| 戰術 | 根據局勢報告制定計畫，向操作組說明目標和執行條件。 |
| 操作 | 透過受限的遊戲 API 移動鏡頭、選擇單位、下達指令並檢查結果。 |

### 4. 試玩第一關

在**交流**頁輸入訊息，按**發送給交流角色**。可以依序嘗試以下三則訊息，每次先等結果。

> 進入人族戰役教學關，讀完簡報後告訴我任務目標，等我確認再開始。

如果 AI 詢問玩家身分，請告訴它遊戲中的 Player ID。通常選關後會等簡報結束，再請你確認。**開始本關**可用後，按一下按鈕或在聊天中明確確認。Host 會檢查戰術和操作兩組是否就緒。如果出現 Tips，交給交流組處理。等到系統確認 API 已接管，再判斷是否已經開始遊玩。

> 請轉告戰術組，優先採礦。第一個工人開始採礦時告訴我。

> 簡報是怎麼說任務目標的？只回答問題，保持目前計畫。

日常聊天留在交流組。要轉達給別人、改變目標、指定角色或工具時，請明確說出來。只要求查看畫面時，AI 只應觀察。需要操作時另外說明。指令進入佇列後仍可能失敗，請看交流分頁的結果和遊戲畫面。 例如，你可以請交流組代問操作組為什麼撤退。戰術組負責轉達答覆，詢問本身不改變目前指令。

**交流分頁的系統提示。** 交流分頁會提示哪個角色觸發了 HTTP 429。同一請求只提示一次，重試次數和持續時間仍顯示在分頁上方。每則回覆完成後，如果換行數大於非空白正文字元數，交流分頁會提示角色和兩項計數。字面值 `\n` 也算一次換行。

**自己操作選單。** 當**人工接管(局外)** 可用時，按一下並等到確認，再在遊戲電腦上操作。完成後按**結束接管并同步**。交流組會重新查看畫面，等你下一條指令。局內透過聊天指揮，把遊戲的鍵盤和滑鼠留給 AI。

**AI 能看到什麼？** 戰爭迷霧仍然有效。敵方最後一次出現的位置可能已經過時。操作組能看到全圖己方單位的名稱和位置，也能給已選取但移出畫面的單位下令。能否看到目前精確的生命、護盾與能量值，取決於實際選取狀態和面板顯示。只看小地圖色塊無法確定單位身分。想了解最新情況，可以問它何時看到了什麼。 操作組主動查詢小地圖時也能查看目前的遊戲主畫面。戰術組查詢時只收到小地圖，不附主畫面。

### 5. 暫停、繼續和結束工作階段

**存檔並暫停。** 如果希望儲存後保持暫停，請在指令中說清楚，並分別核對存檔和暫停結果。Game Menu 開啟前戰鬥可能短暫繼續，請確認選單已開啟、倒數已停止。技能回報和腳本記錄的限制請見[已知問題](../README.md#known-issues-zh-hant)。

| 想做什麼 | 如何操作 |
|---|---|
| 暫停遊戲 | 傳送「打開 Game Menu 暫停，等我說繼續」。等選單出現並收到確認。普通聊天期間遊戲仍會執行。 |
| 繼續本關 | 傳送「關閉 Game Menu，交還 AI，按原計畫繼續」。等操作組就緒並完成交接。如果 AI 正在壓縮上下文，保護性暫停可能延遲恢復。 |
| 結束 AI 控制 | 按**立即停止**。復盤期間也優先執行。查看程式診斷中的停止結果和警告。需要存檔時，先要求儲存並核實結果。 |
| 更換角色設定或開始新工作階段 | 收到停止確認後，等**開始新會話**可用再按一下。重新整理模型清單並重新設定角色。 |
| 關閉 Host | 確認工作階段結束後，按**停止背景服務**，核對狀態，再按**關閉視窗**。 |

逾時或斷線時，停止結果可能還不確定。再次發令前，請直接檢查 Host 和遊戲畫面。

### 6. 存檔、續玩和重開

- **存檔後暫停。** 傳送「儲存為 base01，儲存後保持暫停」。分別確認遊戲存檔和上下文儲存結果。沒有要求繼續暫停時，存檔後通常會恢復遊玩。 如果原存檔視窗仍開著，Host 會核對檔案。只有首次點擊已確認、存檔名稱相符、儲存按鈕可用且檔案未變動時，交流組才可再點一次儲存。
- **以後繼續。** 角色建立後傳送「讀取玩家 Alex 的 base01 存檔，繼續遊玩」。換成自己的 Player ID 和存檔名。在主選單或局內都可以要求讀檔。相符的上下文能恢復任務簡報、近期對話等資訊。若沒有上下文，可請 AI 查看 Mission Objectives，並告訴它原來的計畫。
- **從頭重開。** 傳送「本關從頭重開，不要讀檔」。本次嘗試中沒有儲存的進度會丟失。戰術組還可以自行申請戰術存讀檔。戰術存檔成功後有五分鐘冷卻，不會寫入玩家存檔上下文。 你明確要求從頭重開時，優先執行你的決定。若戰術讀檔已經開始，交流組會先核實讀檔結果。

在**存檔管理 → 刷新存檔列表**中選擇一條上下文查看詳情。清單最多顯示 200 筆。遊戲進度儲存在《星海爭霸》的 `.sng` 檔案裡。AI 上下文記錄與這局遊戲有關的資訊。如果有最近結束對局的自動上下文，先核對關卡和 Player ID，在目標列表選中對應的 `.sng`，按**綁定到所選存檔**。確認綁定會覆蓋目標已有的上下文。**刪除選中上下文**只刪除 AI 上下文。兩種操作都不會修改 `.sng`。要真正讀檔，請在交流分頁下令。

### 7. 查看學習資料和復盤進度

**腳本庫。** 連線至主機後即可開啟「存檔管理」旁的「腳本庫」，無需先建立角色。選擇交流、戰術或操作，再選擇呼叫歷史、已儲存函式、所有版本或目前腳本。點選左側記錄查看原文和來源。歷史呼叫僅供查閱，舊座標、選取範圍及編號可能已失效。隔離模式只顯示本次工作階段的獨立庫。

**查看角色正在做什麼。** 建立角色後，每行最右側顯示目前活動和持續時間。點選可查看目前公開指令碼、回執、呼叫歷史、已儲存函式和版本。視窗唯讀，重新整理可查看新狀態。已讓出的指令碼可能仍在等待結果，執行完成也不代表遊戲命令成功。只有收到明確的推理狀態訊號時才顯示推理中。查看時不會讓角色額外回答。

操作組和戰術組可在背景使用指令碼，自主選擇哪些戰況能喚醒自己。兩組之間的來訊會中斷等待。操作組可在下一步提交前中斷動作鏈。所有指令碼共用目前鏡頭、選取範圍和操作間隔。

- **交流記錄**顯示角色之間的訊息。最新訊息在上方。停留在首頁頂端且未選取文字時會自動更新。瀏覽舊訊息時會提示有更新，按重新整理即可回到最新訊息。每頁最多 32 條，超長訊息可翻頁繼續閱讀。開始新關時重設。
- **學習資料**顯示已學習的遊戲對象。按**刷新已學習對象**，再選中一項查看詳情。持續單選一個單位或建築並保持面板穩定兩秒，AI 就能學習可獲取的資料。
- **角色經驗**先選角色，再選**全部筆記**、**全局通用**或**本關臨時**，重新整理後翻頁查看。各角色只檢索自己的筆記。Host 在本機進行多語言語義檢索，模型未就緒時可用關鍵字查詢。想回顧某段劇情，可以告訴交流組關卡和說話人，請它查找原文。AI 工作階段本身仍需連網。
- **終局復盤**在確認勝利或失敗後開始。三個角色各自回顧經驗。勝利後等三組完成復盤和經驗寫入，復盤沒有固定總時限。收到提示後按**進入下一關**，也可以重新在交流分頁發令。提前提出的請求不會自動重放。失敗後戰術組可以決定讀檔或從頭打，由交流組操作選單。期間仍可按**立即停止**。 如果失敗對話框在交流組點擊前消失，復原可能停在計分板。請確認指定的存檔是否已實際載入。

### 8. 設定、語音和歷史記錄

- 在**設定…** 中調整介面語言、介面與聊天的字型大小，以及傳送快速鍵，可保留目前工作階段。預設按 **Enter** 傳送。改為 **Ctrl+Enter** 或 **Shift+Enter** 後，單按 Enter 可換行。輸入法選字時，Enter 優先用於確認。
- 如需語音輸入，在操作電腦安裝相容的 Whisper Desktop 和相關程式庫，把 `ggml-large-v3.bin` 放在 `whisper-desktop.exe` 旁。在 **Whisper Desktop 設定**中按需選擇程式和模型，識別語言可選自動識別、中文或英語。按**錄音**，說完按**結束錄音并轉寫**，也可按**取消語音**。最長錄音兩分鐘。本機轉寫結果會追加到草稿，請檢查名稱和指令後手動傳送。
- 連上 Host 後，在**設定… → 歷史記錄…** 查看遊戲電腦的空間用量。公開版 Host 預設在可清理歷史達到 **1024 MiB** 時自動清理。調整上限或關閉後，按**儲存至主機**。工作階段開始或確認退出時，程式會從最早結束的工作階段開始清理。手動清理先按**預覽清理…**，核對範圍後再按**確認永久刪除**。清理範圍包含符合條件的記錄和擷取的畫面。正在使用或狀態不明的工作階段、恢復資料、存檔、上下文、知識和經驗都會保留。

### 9. 遇到問題時

| 現象 | 先檢查什麼 |
|---|---|
| 連不上 | 核對 Host 接聽位址、連接埠和雙方匯入的身分檔案。位址、網路或 Host 所在資料夾變化後，重新核對防火牆規則。Desktop 背景程式停止時可用**設定… → 更新連線設定**。 |
| Host 找不到 Codex | 確認執行 Host 的 Windows 帳戶能從上述位置或該帳戶的 `PATH` 目錄中找到原生 `codex.exe`。只在某個終端機中可用的命令，Host 可能找不到。 |
| 按兩下啟動 Host 後，換關、讀檔或重開時出現編譯器錯誤 | 在 PowerShell 暫時設定的 `SCAPI_TCC` 不會自動傳給日後從檔案總管按兩下啟動的 Host。檢查所選 API 根目錄下是否有完整的 x86 TinyCC。若已永久設定 `SCAPI_TCC`，確認它指向正確的 `tcc.exe`。確認工作階段已停止後，重新開啟 Host 讓變更生效。 |
| 建立角色按鈕灰色 | 等帳號核實完成，檢查三個模型和三項推理強度是否都選好了。出現 429 時，可查看上方顯示的角色、次數和持續時間。**OpenAI 服務狀態**可查服務事件，個人帳號還可能有額度限制。 |
| 看不到回應 | 查看分頁下方的程式診斷，檢查是否在等授權、簡報確認、暫停恢復或復盤。若訊息未確認送達，先核實遊戲狀態再決定是否重複指令。Desktop 不會自動重發。 |
| 停止未確認 | 如果等候回覆逾時，按鈕可用後可再按**立即停止**讀取結果。查看 Host 記錄，直接核對遊戲電腦。控制權尚不明確時，先不要另開工作階段。 |
