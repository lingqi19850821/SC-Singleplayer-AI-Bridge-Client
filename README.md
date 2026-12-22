# SC Singleplayer AI Bridge Client

[English](#english) · [简体中文](#simplified-chinese) · [繁體中文](#traditional-chinese)

**0.1.0-beta.8** · [Known issues](#known-issues) · [已知问题](#known-issues-zh-hans) · [已知問題](#known-issues-zh-hant)

> **Beta** · Host and Desktop are released together. The code changes frequently, and features may change between versions.
>
> **Beta 版** · Host 和 Desktop 同步发布。代码会频繁更新，功能也可能随版本变化。
>
> **Beta 版** · Host 和 Desktop 同步發佈。程式碼會經常更新，功能也可能隨版本變動。

<a id="english"></a>

## English

Three AI agents play the original *StarCraft* 1.05 single-player campaign together, from building a base to commanding an army. You can talk to the team in plain language to set goals or ask how the mission is going.

The [game API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge) lets the agents observe and control StarCraft. **SC Singleplayer AI Bridge Client** provides **Host**, which runs the team, and **Desktop**, the graphical interface where you talk to the agents and follow their decisions.

**Two Windows x64 PCs on the same LAN · Build from source.** You supply the game, the API and a Codex account with model access.

### How the team plays

**Interaction** talks to you, reads the briefing and uses Computer Use to navigate menus with your permission. **Tactics** plans the mission from situation reports. **Operator** moves the camera, selects units, issues orders and checks the results through the API.

Suppose your army has just moved out when a base comes under attack. Tactics might call off the advance. Operator can move the camera to the alert, send nearby units back and check whether they arrive. In Desktop’s **Communication log**, you can read the order Tactics sent to Operator.

- **Talk to the team.** Ask “What was our objective?” for a reminder. To change priorities, say “Tell Tactics to defend the base first.” Ordinary conversation stays with Interaction. To ask about a decision without changing the plan, try “Ask Operator why it pulled back. Keep the current orders.” Interaction gets the answer through Tactics.
- **What the AI can see.** An alert can mark the site of an attack while the attacker stays hidden in the fog of war. Operator can see the names and positions of your own units across the map and issue orders to selected units off screen.
- **Learn from the game.** When the AI selects one unit and its panel stays stable for two seconds, it can learn the visible attributes. Learning abilities requires the normal command card of one of your own units. Once victory or defeat is confirmed, each agent reviews the mission and can keep its own notes for future games.
- **Resume a saved mission.** Ask Interaction to save or load a game. When a save has matching AI context, the team can also recover the briefing and recent conversation.
- **Read scripts.** Connect Desktop to the Host and open **Script library** beside **Save management**. You can browse each role’s history before creating a team.

### Ask a coding assistant to build the client

Give a coding assistant access to the Client and API source folders and the [build guide](docs/AI_BUILD_GUIDE.md). This assistant prepares the software before you create the three agents. You can copy this request.

> Read `docs/AI_BUILD_GUIDE.md` in the Client repository. Check the tools on my game PC, build the API in its final folder, then build and check the Host and Desktop ZIPs. Tell me where the API and both ZIPs are, what passed or failed and what I still need to do.

### Setup and build

Keep StarCraft visible on the game PC. On the other PC you can chat, look up what the agents have learned and manage saves without switching away from the game.

```text
Controller PC                 Game PC
Desktop  ←── paired LAN ──→  Host  ←──→  Codex (three agents)
                              ├─ Computer Use → menus and briefings
                              └─ Local API    → StarCraft 1.05
```

1. **Prepare the game PC.** Install the original 32-bit StarCraft 1.05 and native `codex.exe`. Codex needs internet access. Put the Client and API source folders side by side.
2. **Build the API in place.** Follow the [API guide](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/docs/AI_INTEGRATION_GUIDE.md) with Python 3.12 x64 and TinyCC x86. Keep the complete compiler in `.tools\tcc` under the API root for mission changes, loads and restarts.
3. **Build both apps.** The [build guide](docs/AI_BUILD_GUIDE.md) covers Python dependencies, Node.js 24 x64, the .NET Framework C# compiler, the E5 search model and package checks. Extract the full Host ZIP on the game PC and the full Desktop ZIP on the controller PC. Keep each `_internal` folder beside its executable.

### First mission

#### Connect the PCs

1. Open `SCAPI-Host.exe` on the game PC. Select `StarCraft.exe` and the API root containing `scapi`, `tools` and `build/stage5`. The version notice is advisory. If the game moves, select the executable again.
2. Click **Pair computers…** on Host and open `SCAPI-Desktop.exe` on the controller PC. Follow the [pairing instructions](docs/USER_GUIDE.md#english) to exchange only the exported public certificates. Enter the game PC’s LAN IPv4 address and the same TCP port (default `47631`) on both PCs and save the settings.
3. Click **Start Host service** if needed. If Host asks which PC to allow through the firewall, enter the **controller PC’s** IPv4 address. Once Desktop connects, sign in to ChatGPT if prompted.

#### Choose the models

Click **Refresh model list** in Desktop. Choose a model and reasoning effort for each role. These examples come from the developer’s own games. Use the options available to your account. Creating the team locks your choices for this session.

| Role | Model | Effort | Max context | Why this choice |
| --- | --- | --- | --- | --- |
| Interaction | `gpt-6.1-terra` | `high` | Off | Reads the screen, handles menus and briefings, and talks to you. |
| Tactics | `gpt-6.3-astra` | `xhigh` | On | Weighs trade-offs, plans from situation reports and revises the plan. |
| Operator | `gpt-6.3-astra` | `medium` | On | Repeatedly checks selections and issues orders. A moderate effort balances deliberation with response time. |

![Desktop with Max context enabled for Tactics and Operator](docs/assets/desktop-en.png)

*Offline example with simulated connection and sign-in. Max context defaults to off. Here it is enabled for Tactics and Operator (272K → 872K). The roles have yet to start.*

#### Start the Terran tutorial

1. Open StarCraft on the game PC and leave it at the main menu. In Desktop, click **Create the three roles**. Check that Interaction has Computer Use. If Desktop asks for permission, review which app it would control on the game PC.
2. In **Chat**, send “Go to the Terran tutorial. Read the briefing and tell me the objectives. Wait for my confirmation before starting.”
3. After the briefing, click **Start mission** when available. Host checks that Tactics and Operator are ready. Wait for confirmation that the API has control, then check the game screen and the **Communication log** for the team’s first moves.

To pause, ask Interaction to open the game menu. Wait for the menu to appear and for Interaction to confirm the pause. To end the session, click **Stop now** and check the result. If the request times out or the connection drops, check Host and the game. Confirm that the AI has released control before you start another session.

<a id="history-on-the-game-computer"></a>

<a id="known-issues"></a>

### Known issues · 0.1.0-beta.8

**Check that the game has paused after saving.** In Beta 7, the timer once dropped from 4:58 to 4:43 before the menu reopened. For an explicit save-and-pause request, Beta 8 can reopen the menu within the same confirmed save action. File confirmation and pause confirmation are separate. The game can advance before the menu opens. Check the Game Menu and timer.

- **Resuming a paused mission.** If you requested a pause during a tactical load, wait for the handoff notice after you ask to continue. Only Operator needs to confirm readiness for that return. The two-role check still applies to a new mission and a return from a cutscene.
- **Script history.** The Host can now file completed results against the original call after a load and include actions that ran after a script yielded. Counts can still be incomplete when concurrent scripts cannot be distinguished. Check the actual game before repeating an order.
- **Waiting for construction.** Use `building_completed`. Operator’s wait and watch filters also recognize `construction_completed` from older scripts. The name in the report stays `building_completed`.
- **Spell reports.** With API v69, Operator sees visible Recall effects. Either end can look the same and several graphics can overlap. Tactics gets counts and observation times. A short-lived effect such as Stasis can appear in a recent sighting after it leaves the screen. An effect alone cannot identify the caster or confirm a teleport. Brief effects between samples can be missed.

**Returning from a mid-mission cutscene.** Beta 6 could wait indefinitely for a menu opened by the Host. Beta 7 checks that the same mission can continue and waits for fresh readiness from both gameplay roles before releasing its own pause. Player pauses remain in effect. If the screen is uncertain, check that there is no victory or defeat window before asking Interaction to continue the mission.

- **Operator may be late to react.** Each role chooses which game events can end its wait. Incoming role messages interrupt waits. Attack reports still arrive. An operation already submitted to the game cannot be taken back. In a Beta 6 test, an attempted retreat reached the Host about 8.5 seconds after the alert. The first group could no longer be selected.
- **A completed command can move the wrong units.** When units overlap, selecting by position and immediately issuing an order can send the wrong group. In one case, workers went through a Nydus Canal instead of combat units.
- **Interaction may give an unrelated reply.** This happened once after a request to resume. The cause and frequency are unknown. Check the handoff message to see whether control has returned.
- **Tactics can keep waiting across ordinary updates.** New resource totals alone no longer invalidate a pending request. A new role message, authority change or stale turn can still interrupt it.

### Limits, cost and data

- **Compatibility.** Mod support is unverified. Build the native bridge and loaders from the same `v69` API revision you use with Host. Older `v68` builds can lack newer observations.
- Three concurrent sessions share account limits. Long games can trigger context compaction or rate-limit waits. Host can pause play to protect the Operator during compaction. There is no reliable fixed cost per mission.
- The game PC sends role inputs, including relevant text and screen content, to the model service. Local history can contain chats, logs and screen captures. By default, the public version of Host starts cleanup at **1,024 MiB** of eligible history. Review **Settings… → History…** on Desktop. Saves, recovery data, knowledge and experience are protected from that cleanup.
- Each role may save and reuse its own scripts. The Host keeps script versions and available public JavaScript calls in `%LOCALAPPDATA%\SCAPI\host-data\script-library`, outside history cleanup. Source can include game details or text embedded in code. No script runs automatically.
- [Local experience search](packaging/RAG_MODELS.md) uses a CPU model on Host. If it is unavailable, keyword search remains available. Voice input is optional. [Whisper Desktop](https://github.com/AtomicError/whisper-desktop/releases/tag/v3.0.1) and its [multilingual model](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-large-v3.bin) transcribe locally on the controller. Review the draft before sending it to Interaction.

### Documentation

- [Player guide](docs/USER_GUIDE.md#english) — Pairing, sign-in, saves, recovery and troubleshooting, including where Host looks for Codex and TinyCC (`SCAPI_TCC`).
- [Build guide for coding assistants](docs/AI_BUILD_GUIDE.md) — Build the API and both Windows apps from source.
- [Windows packaging](packaging/README.md) — Build options, ZIP contents and checks.
- [Local search](packaging/RAG_MODELS.md) — Prepare and verify the Host’s multilingual E5 model.

### Credits

- [lingqi19850821](https://github.com/lingqi19850821) provided the concept, requirements, and product direction. The following models wrote all original project code under the developer’s guidance.
  - **GPT-6 Astra and GPT-6.1 Sol** — Developed the early client and the three-role collaboration workflow.
  - **Gemini 4 Neon and Gemini 4 Carbon** — Refined the architecture, improved game flow control and developed client features.
  - **GPT-6.2 Astra** — Separated the client into its own repository and integrated Host and Desktop.
  - **GPT-6.3 Astra** — Improved client features, localized the Host interface and wrote the client guides.
  - **DeepSeek V4.1 Flash** — Assisted as a subagent with code review, feature development and regression testing.

### License

[AGPL-3.0-only](LICENSE) · [Component notices](NOTICE.md). StarCraft and its assets belong to Blizzard Entertainment.

---

<a id="simplified-chinese"></a>

## 简体中文

三个 AI 角色自主游玩原版《星际争霸》1.05 单人战役，从建设基地到指挥部队都由 AI 完成。你可以用自然语言提出目标、询问进展。

[游戏 API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge) 提供观察战场和操作游戏的接口。**SC Singleplayer AI Bridge Client** 提供运行三个角色的宿主程序 **Host**，以及让你与 AI 对话、查看决策过程的图形界面 **Desktop**。

**同一局域网内的两台 Windows x64 电脑 · 从源码构建。** 你需要自备游戏、API 和可用的 Codex 账号。

### 核心特性

**交流组**与你对话，阅读任务简报，并通过 Computer Use 操作你授权的菜单。**战术组**根据战况制定计划。**操作组**通过游戏 API 移动镜头、选择单位、下达指令并检查结果。

比如，部队刚出发，基地就传来遇袭警报。战术组可能决定暂缓进攻，操作组随即把镜头移到警报位置，调附近的部队回防，再确认援军是否抵达。你可以在 Desktop 的「交流记录」里查看战术组发给操作组的回防指令。

- **用自然语言参与。** 想回顾简报，可以问「这关的任务目标是什么？」想改变优先级，可以说「请转告战术组，先守住基地」。日常对话只留在交流组。 想了解某个决定，可以说「帮我问一下操作组为什么撤退，只问原因，原计划照常执行」。交流组会通过战术组代问。
- **AI 能看到什么？** 警报能指出哪里遇袭，攻击者仍可能藏在战争迷雾中。操作组能查看全图己方单位的名称和位置，也能给已经选中的屏外单位下令。
- **从观察和复盘中学习。** AI 单独选中一个单位，等面板稳定两秒，就能学习可见属性。学习单位能力还需要看到己方单位的常规命令卡。确认胜负后，三个角色分别复盘，可以把各自的经验记下来，供以后对局查阅。
- **存档续玩。** 你可以请交流组存档或读档。如果存档有匹配的 AI 上下文，读档时还能恢复任务简报和近期对话。
- **查看脚本。** Desktop 连接 Host 后，在「存档管理」旁打开「脚本库」，无需创建角色就能按组查看历史记录。

### 让 AI 帮你构建

如果你不熟悉编程，可以把 Client 和 API 两个仓库的源码和[构建指南（英文）](docs/AI_BUILD_GUIDE.md)交给 AI 编程助手。它负责准备软件，游戏里的三个角色稍后再创建。下面这段话可以直接复制给它。

> 请先阅读 Client 仓库里的 `docs/AI_BUILD_GUIDE.md`。检查我的游戏电脑上是否备齐工具，在最终使用的目录编译 API，再构建并检查 Host 和 Desktop 两个压缩包。告诉我 API 目录和两个压缩包的位置、各项检查的结果，以及我还需要做什么。

### 环境与构建

游戏电脑运行 Host 和《星际争霸》，请保持游戏画面可见。你在另一台电脑上用 Desktop 聊天、查阅 AI 学到的资料、管理存档，不用切出游戏。

```text
操作电脑                      游戏电脑
Desktop  ←── 局域网配对 ──→  Host  ←──→  Codex（三个角色）
                              ├─ Computer Use → 菜单和简报
                              └─ 本地 API     → 星际争霸 1.05
```

1. **准备游戏电脑。** 安装原版《星际争霸》1.05（32 位）和原生 `codex.exe`。Codex 需要联网。把 Client 和 API 两个源码目录放在同一父目录下。
2. **编译 API。** 按 [API 接入指南](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/docs/AI_INTEGRATION_GUIDE.md)，用 Python 3.12 x64 和 TinyCC x86 在最终使用的目录编译。请在 API 根目录的 `.tools\tcc` 下保留完整的编译器，跨关、读档和重开时还会用到。
3. **构建两端程序。** 按[构建指南](docs/AI_BUILD_GUIDE.md)准备 Python 依赖、Node.js 24 x64、.NET Framework 的 C# 编译器和 E5 检索模型，生成并检查两个压缩包。将 Host 完整解压到游戏电脑，Desktop 完整解压到操作电脑，保留各自程序旁的 `_internal` 文件夹。

### 快速开始

#### 连接两台电脑

1. 在游戏电脑打开 `SCAPI-Host.exe`，选择实际使用的 `StarCraft.exe` 和同时包含 `scapi`、`tools`、`build/stage5` 的 API 根目录。版本识别结果仅作提示。游戏移到别处后重新选择 EXE 即可。
2. 在 Host 点「双机配对…」，在操作电脑打开 `SCAPI-Desktop.exe`。按[操作手册](docs/USER_GUIDE.md#simplified-chinese)配对，只交换导出的公有证书。两端都填游戏电脑的局域网 IPv4 地址和同一个 TCP 端口（默认 `47631`），然后保存。
3. 如果 Host 尚未启动，点「启动后台」。若防火墙工具询问允许哪台电脑连接，填**操作电脑**的 IPv4 地址。等 Desktop 连上后，按提示登录 ChatGPT。

#### 选择角色配置

在 Desktop 点「刷新可用模型」，为每个角色选择模型和推理强度。下表是开发者实际游玩时用过的搭配，可供参考。请以你的账号当前可选的配置为准。创建角色后，本次会话的配置就会锁定。

| 角色 | 模型 | 推理强度 | 最大上下文窗口 | 选择理由 |
| --- | --- | --- | --- | --- |
| 交流 / 剧情 | `gpt-6.1-terra` | `high` | 关闭 | 需要看懂画面、处理菜单和简报，并与玩家对话。 |
| 战术 | `gpt-6.3-astra` | `xhigh` | 开启 | 需要根据战况摘要权衡取舍、制定计划并随局势调整。 |
| 操作 | `gpt-6.3-astra` | `medium` | 开启 | 反复核对选区并下达命令，中等推理强度兼顾判断和响应速度。 |

![Desktop 角色配置，战术和操作都勾选最大上下文窗口](docs/assets/desktop-zh-Hans.png)

*Desktop 离线示例，连接和登录状态为模拟数据。最大上下文窗口默认关闭。图中战术和操作两组都已勾选（272K → 872K），尚未创建角色。*

#### 试一局人族教学关

1. 在游戏电脑打开《星际争霸》，停在主菜单。在 Desktop 点「按所选配置创建三个角色」，确认交流组的 Computer Use 可用。收到授权请求时，请核对它要操作的是游戏电脑上的哪个程序。
2. 在「交流」里发送「进入人族战役教学关，读完简报后告诉我任务目标，等我确认再开始。」
3. 简报结束后，等「开始本关」按钮可用再点击。Host 会检查战术组和操作组是否就绪。等系统确认 API 已接管，再对照游戏画面和「交流记录」查看 AI 的开局行动。

想暂停时，请交流组打开游戏菜单，等菜单出现并收到确认。要结束会话，点「立即停止」并查看收尾结果。超时或断线时，可能还无法确认 AI 是否已交还控制权。请先检查 Host 和游戏画面，确认停止后再开始新会话。

<a id="known-issues-zh-hans"></a>

### 已知问题 · 0.1.0-beta.8

**存档后要确认暂停。** Beta 7 曾在保存完成后继续运行，倒计时从 4:58 走到 4:43 才重新打开菜单。明确要求保存并暂停时，Beta 8 可在同一次保存操作内重新打开菜单，分别确认存档和暂停。菜单打开前游戏仍可能推进，请核对 Game Menu 和倒计时。

- **从暂停恢复。** 战术读档交接中要求暂停，之后明确要求继续，等操作组就绪和 Host 交接完成。开局和剧情结束后仍需两组就绪。
- **脚本记录。** 读档后返回的完成回执可记回原调用，脚本让出后在后台执行的动作也能计入。多个脚本同时运行而无法确认归属时，计数仍可能不完整。再次下令前请核对游戏结果。
- **等待建筑完工。** 通知名是 `building_completed`。操作组的等待与观察条件也接受旧脚本中的 `construction_completed`，返回的事件名称保持不变。
- **技能反馈。** 配合 API v69，操作组能收到屏内可见的召回（Recall）特效。两端可能外观相同，多处特效也可能重叠。战术组会收到数量和观察时间。错过的静滞力场等短暂效果可在后续摘要中作为过去的观察出现。仅凭特效无法判断施法方或传送是否成功，采样间隔内的短暂特效也可能漏掉。

**关卡中途的剧情结束后**，Beta 6 曾停在 Host 自己打开的菜单。Beta 7 会确认同一关卡仍可继续，等战术和操作两组本次都就绪后，只解除本次 Host 持有的暂停。玩家的暂停仍然保留。画面无法确认时，先检查是否出现胜败窗口，再决定是否要求交流组继续本关。

- **操作组可能错过反应时机。** 两组自行选择哪些战况可以打断等待。彼此来信会中断等待，受击战报继续发送。已经交给游戏的命令不能撤回。Beta 6 曾在受击后约 8.5 秒发起撤退，第一队已无法选中。
- **命令执行成功也可能选错单位。** 多种单位重叠时，按位置选择后立即下令可能调错队伍。实测中曾把工蜂当成作战单位送进坑道。
- **交流组可能答非所问。** 一次请求继续游戏后，交流组回复了一句无关文字。原因和发生频率尚不清楚。操作权是否已交回，请看交接完成提示。
- **战术组可在常规战报更新后继续待命。** 资源数量等普通变化不会单独使申请失效。新组间消息、权限变化和旧回合仍可能中断待命。

### 已知限制、消耗与数据

- **版本兼容。** MOD 兼容性未经验证。请用 Host 所选的 `v69` API 源码编译配套的原生桥和加载器。较早的 `v68` 构建可能缺少新观察能力。
- 三个角色并行使用账号额度。长局可能遇到上下文压缩或限流等待。操作角色压缩上下文期间，Host 可能暂停游戏。每关没有可靠的固定费用估计。
- 游戏电脑会将角色需要的文字、画面等输入发送给模型服务。本地历史可能包含对话、日志和画面截图。公开版 Host 默认在可清理历史达到 **1,024 MiB** 时启动清理。可在 Desktop 的「设置… → 历史记录…」查看。存档、恢复数据、知识和经验不在清理范围内。
- 各角色可自行编写和复用自己的脚本。Host 将脚本版本及可取得的公开 JavaScript 调用原文保存在 `%LOCALAPPDATA%\SCAPI\host-data\script-library`，不随历史清理。代码可能含游戏细节或写入其中的文字。入库不会自动执行。
- [本地经验检索](packaging/RAG_MODELS.md)在 Host 上使用 CPU 模型，模型不可用时仍可用关键词查询。语音输入可选。[Whisper Desktop](https://github.com/AtomicError/whisper-desktop/releases/tag/v3.0.1) 和[多语种模型](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-large-v3.bin)在操作电脑上本地转写。核对草稿后再发给交流角色。

### 文档导航

- [操作手册](docs/USER_GUIDE.md#simplified-chinese)涵盖双机配对、登录、存档续玩和故障恢复，也说明 Host 如何查找 Codex 和 TinyCC（`SCAPI_TCC`）。
- [给编程助手的构建指南（英文）](docs/AI_BUILD_GUIDE.md)从源码开始，逐步编译 API 并构建两端程序。
- [Windows 打包说明（英文）](packaging/README.md)列出构建选项、压缩包内容和检查方法。
- [本地检索说明（英文）](packaging/RAG_MODELS.md)介绍如何准备和验证 Host 的多语种 E5 模型。

### 鸣谢

- 概念、需求和产品方向由 [lingqi19850821](https://github.com/lingqi19850821) 提供。全部原始项目代码由以下模型在开发者指导下编写。
  - **GPT-6 Astra、GPT-6.1 Sol** —— 开发早期客户端，建立三个角色的协作流程。
  - **Gemini 4 Neon、Gemini 4 Carbon** —— 完善客户端架构和游戏流程控制，开发客户端功能。
  - **GPT-6.2 Astra** —— 将客户端拆分为独立仓库，完成 Host 与 Desktop 的集成。
  - **GPT-6.3 Astra** —— 完善客户端功能，完成 Host 界面本地化并编写客户端文档。
  - **DeepSeek V4.1 Flash** —— 作为子代理协助代码审查、功能开发和回归测试。

### 许可证

[AGPL-3.0-only](LICENSE) · [组件声明](NOTICE.md)。StarCraft 及其游戏素材归 Blizzard Entertainment 所有。

---

<a id="traditional-chinese"></a>

## 繁體中文

三個 AI 角色自主遊玩原版《星海爭霸》1.05 單人戰役，從建設基地到指揮部隊都由 AI 負責。你可以用自然語言提出目標、詢問進度。

[遊戲 API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge) 提供觀察戰場和操作遊戲的介面。**SC Singleplayer AI Bridge Client** 提供執行三個角色的主機程式 **Host**，以及讓你與 AI 對話、查看決策過程的圖形介面 **Desktop**。

**同一區域網路內的兩台 Windows x64 電腦 · 從原始碼建置。** 你需要自備遊戲、API 和可用的 Codex 帳號。

### 核心功能

**交流組**和你對話，閱讀任務簡報，並透過 Computer Use 操作你授權的選單。**戰術組**根據戰況制定計畫。**操作組**透過遊戲 API 移動鏡頭、選取單位、下達指令並檢查結果。

例如，部隊剛出發，基地就傳來遇襲警報。戰術組可能決定暫緩進攻，操作組隨即把鏡頭移到警報位置，調附近的部隊回防，再確認援軍是否抵達。你可以在 Desktop 的「交流記錄」裡查看戰術組發給操作組的回防指令。

- **用自然語言參與。** 想回顧簡報，可以問「這關的任務目標是什麼？」想調整優先順序，可以說「請轉告戰術組，先守住基地」。日常對話只留在交流組。 想了解某個決定，可以說「幫我問一下操作組為什麼撤退，只問原因，照原計畫執行」。交流組會透過戰術組代問。
- **AI 能看到什麼？** 警報能指出哪裡遇襲，攻擊者仍可能藏在戰爭迷霧中。操作組能查看全圖己方單位的名稱和位置，也能對已選取但移出畫面的單位下令。
- **從觀察與戰後檢討中學習。** AI 單獨選取一個單位，等面板穩定兩秒，就能學習可見屬性。學習單位能力還需要看到己方單位的一般指令卡。確認勝負後，三個角色分別回顧這場對局，可以把各自的經驗記下來，供日後查閱。
- **存檔續玩。** 你可以請交流組存檔或讀檔。如果存檔有相符的 AI 上下文，讀檔時也能還原任務簡報和近期對話。
- **查看腳本。** Desktop 連線至 Host 後，在「存檔管理」旁開啟「腳本庫」，無需建立角色就能按組查看歷史記錄。

### 讓 AI 幫你建置

如果你不熟悉程式設計，可以把 Client 和 API 兩個儲存庫的原始碼和[建置指南（英文）](docs/AI_BUILD_GUIDE.md)交給 AI 程式設計助手。它負責準備軟體，遊戲裡的三個角色稍後再建立。下面這段話可以直接複製給它。

> 請先閱讀 Client 儲存庫裡的 `docs/AI_BUILD_GUIDE.md`。檢查我的遊戲電腦上是否備齊工具，在最終使用的目錄編譯 API，再建置並檢查 Host 和 Desktop 兩個壓縮檔。告訴我 API 目錄和兩個壓縮檔的位置、各項檢查的結果，以及我還需要做什麼。

### 環境與建置

遊戲電腦執行 Host 和《星海爭霸》，請保持遊戲畫面可見。你在另一台電腦上用 Desktop 聊天、查閱 AI 學到的資料、管理存檔，不用切換遊戲視窗。

```text
操作電腦                      遊戲電腦
Desktop  ←─ 區域網路配對 ─→  Host  ←──→  Codex（三個角色）
                              ├─ Computer Use → 選單和簡報
                              └─ 本機 API     → 星海爭霸 1.05
```

1. **準備遊戲電腦。** 安裝原版《星海爭霸》1.05（32 位元）和原生 `codex.exe`。Codex 需要連上網際網路。把 Client 和 API 兩個原始碼資料夾放在同一個上層目錄下。
2. **編譯 API。** 請依照 [API 整合指南](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/docs/AI_INTEGRATION_GUIDE.md)，用 Python 3.12 x64 和 TinyCC x86 在最終使用的目錄編譯。請在 API 根目錄的 `.tools\tcc` 下保留完整的編譯器，跨關、讀檔和重開時還會用到。
3. **建置兩端程式。** 依照[建置指南](docs/AI_BUILD_GUIDE.md)準備所需的 Python 套件、Node.js 24 x64、.NET Framework 的 C# 編譯器和 E5 搜尋模型，產生並檢查兩個壓縮檔。將 Host 完整解壓縮到遊戲電腦，Desktop 完整解壓縮到操作電腦，保留各自程式旁的 `_internal` 資料夾。

### 快速開始

#### 連接兩台電腦

1. 在遊戲電腦開啟 `SCAPI-Host.exe`，選擇實際使用的 `StarCraft.exe` 和同時包含 `scapi`、`tools`、`build/stage5` 的 API 根目錄。版本辨識結果僅供參考。遊戲移到別處後重新選擇 EXE 即可。
2. 在 Host 按「雙機配對…」，在操作電腦開啟 `SCAPI-Desktop.exe`。依照[操作手冊](docs/USER_GUIDE.md#traditional-chinese)配對，只交換匯出的公開憑證。兩端都填遊戲電腦的區域網路 IPv4 位址和同一個 TCP 連接埠（預設 `47631`），然後儲存。
3. 如果 Host 尚未啟動，按「啟動背景服務」。若防火牆工具詢問允許哪台電腦連線，填**操作電腦**的 IPv4 位址。等 Desktop 連上後，依提示登入 ChatGPT。

#### 選擇角色設定

在 Desktop 按「刷新可用模型」，為每個角色選擇模型和推理強度。下表是開發者實際遊玩時用過的搭配，可供參考。請以你的帳號目前可用的選項為準。建立角色後，這次工作階段的設定就會鎖定。

| 角色 | 模型 | 推理強度 | 最大上下文視窗 | 選擇理由 |
| --- | --- | --- | --- | --- |
| 交流 / 劇情 | `gpt-6.1-terra` | `high` | 關閉 | 需要看懂畫面、處理選單和簡報，並與玩家對話。 |
| 戰術 | `gpt-6.3-astra` | `xhigh` | 開啟 | 需要根據戰況摘要權衡取捨、制定計畫並隨局勢調整。 |
| 操作 | `gpt-6.3-astra` | `medium` | 開啟 | 反覆核對選取的單位並下達命令，中等推理強度兼顧判斷和反應速度。 |

![Desktop 角色設定，戰術和操作都勾選最大上下文視窗](docs/assets/desktop-zh-Hant.png)

*Desktop 離線範例，連線和登入狀態為模擬資料。最大上下文視窗預設關閉。圖中戰術和操作兩組都已勾選（272K → 872K），尚未建立角色。*

#### 試玩人族教學關

1. 在遊戲電腦開啟《星海爭霸》，停在主選單。在 Desktop 按「按所選配置創建三個角色」，確認交流組可以使用 Computer Use。收到授權要求時，請確認它要操作的是遊戲電腦上的哪個程式。
2. 在「交流」裡傳送「進入人族戰役教學關，讀完簡報後告訴我任務目標，等我確認再開始。」
3. 簡報結束後，等「開始本關」按鈕可用再按下。Host 會檢查戰術組和操作組是否就緒。等系統確認 API 已接管，再對照遊戲畫面和「交流記錄」查看 AI 開局時的行動。

想暫停時，請交流組開啟遊戲選單，等選單出現並收到確認。要結束工作階段，按「立即停止」並查看結果。逾時或斷線時，可能還無法確認 AI 是否已交還控制權。請先檢查 Host 和遊戲畫面，確認停止後再開始新的工作階段。

<a id="known-issues-zh-hant"></a>

### 已知問題 · 0.1.0-beta.8

**存檔後請確認暫停。** Beta 7 曾在儲存完成後繼續執行，倒數從 4:58 走到 4:43 才重新開啟選單。明確要求儲存並暫停時，Beta 8 可在同一次儲存操作內重新開啟選單，分別確認存檔和暫停。選單開啟前遊戲仍可能推進，請核對 Game Menu 和倒數。

- **從暫停恢復。** 在戰術讀檔交接中要求暫停，之後明確要求繼續，請等操作組就緒和 Host 完成交接。開局和劇情結束後仍需兩組就緒。
- **腳本記錄。** 讀檔後送回的完成回執可記回原呼叫，腳本讓出後在背景執行的動作也能計入。多個腳本同時執行而無法確認歸屬時，計數仍可能不完整。再次下令前請核對遊戲結果。
- **等待建築完工。** 通知名稱為 `building_completed`。操作組的等待與觀察條件也接受舊腳本中的 `construction_completed`，傳回的事件名稱保持不變。
- **技能回報。** 搭配 API v69，操作組能收到畫面內可見的召回（Recall）特效。兩端可能外觀相同，多處特效也可能重疊。戰術組會收到數量和觀察時間。錯過的靜滯力場等短暫效果可在後續摘要中列為過去的觀察。僅憑特效無法判斷施法方或傳送是否成功，兩次取樣之間的短暫特效也可能漏掉。

**關卡中途的劇情結束後**，Beta 6 曾停在 Host 自己開啟的選單。Beta 7 會確認同一關卡仍可繼續，等戰術和操作兩組本次都就緒後，只解除本次 Host 持有的暫停。玩家的暫停仍然保留。畫面無法確認時，先檢查是否出現勝敗視窗，再決定是否要求交流組繼續本關。

- **操作組可能錯過反應時機。** 兩組自行選擇哪些戰況可以中斷等待。彼此來訊會中斷等待，遇襲報告繼續傳送。已經交給遊戲的命令無法撤回。Beta 6 曾在遇襲後約 8.5 秒發起撤退，第一隊已無法選取。
- **命令執行成功也可能選錯單位。** 多種單位重疊時，按位置選取後立即下令可能調錯隊伍。實測中曾把工蜂當成作戰單位送進坑道。
- **交流組可能答非所問。** 一次請求繼續遊戲後，交流組回覆了一句無關文字。原因和發生頻率尚不清楚。操作權是否已交回，請看交接完成提示。
- **戰術組可在例行戰報更新後繼續待命。** 資源數量等一般變化不會單獨使申請失效。新組間訊息、權限變化和舊回合仍可能中斷待命。

### 已知限制、用量與資料

- **版本相容性。** MOD 相容性未經驗證。請用 Host 所選的 `v69` API 原始碼編譯配套的原生橋接程式和載入器。較早的 `v68` 版本可能缺少新的觀察能力。
- 三個角色同時使用帳號額度。長時間遊玩可能遇到上下文壓縮或流量限制。操作角色壓縮上下文期間，Host 可能會暫停遊戲。每關沒有可靠的固定費用估計。
- 遊戲電腦會將角色需要的文字、畫面等輸入傳送給模型服務。本機歷史記錄可能包含對話、日誌和螢幕擷取畫面。公開版 Host 預設在可清理的歷史記錄達到 **1,024 MiB** 時開始清理。可在 Desktop 的「設定… → 歷史記錄…」查看。存檔、復原資料、知識和經驗不在清理範圍內。
- 各角色可自行編寫和重用自己的指令碼。Host 將指令碼版本及可取得的公開 JavaScript 呼叫原文保存在 `%LOCALAPPDATA%\SCAPI\host-data\script-library`，不隨歷史清理。程式碼可能包含遊戲細節或寫入其中的文字。入庫不會自動執行。
- [本機經驗搜尋](packaging/RAG_MODELS.md)在 Host 上使用 CPU 模型，模型無法使用時仍可用關鍵字查詢。語音輸入為選用功能。[Whisper Desktop](https://github.com/AtomicError/whisper-desktop/releases/tag/v3.0.1) 和[多語言模型](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-large-v3.bin)在操作電腦上進行本機轉錄。核對草稿後再傳給交流角色。

### 文件導覽

- [操作手冊](docs/USER_GUIDE.md#traditional-chinese)涵蓋雙機配對、登入、存檔續玩與疑難排解，也說明 Host 如何尋找 Codex 和 TinyCC（`SCAPI_TCC`）。
- [給程式設計助手的建置指南（英文）](docs/AI_BUILD_GUIDE.md)從原始碼開始，逐步編譯 API 並建置兩端程式。
- [Windows 封裝說明（英文）](packaging/README.md)列出建置選項、壓縮檔內容和檢查方法。
- [本機搜尋說明（英文）](packaging/RAG_MODELS.md)介紹如何準備和驗證 Host 的多語言 E5 模型。

### 鳴謝

- 概念、需求和產品方向由 [lingqi19850821](https://github.com/lingqi19850821) 提供。全部原始專案程式碼由以下模型在開發者指導下撰寫。
  - **GPT-6 Astra、GPT-6.1 Sol** —— 開發早期用戶端，建立三個角色的協作流程。
  - **Gemini 4 Neon、Gemini 4 Carbon** —— 完善用戶端架構和遊戲流程控制，開發用戶端功能。
  - **GPT-6.2 Astra** —— 將用戶端拆分為獨立儲存庫，完成 Host 與 Desktop 的整合。
  - **GPT-6.3 Astra** —— 完善用戶端功能，完成 Host 介面在地化並撰寫用戶端文件。
  - **DeepSeek V4.1 Flash** —— 作為子代理協助程式碼審查、功能開發和回歸測試。

### 授權條款

[AGPL-3.0-only](LICENSE) · [元件聲明](NOTICE.md)。StarCraft 及其遊戲素材歸 Blizzard Entertainment 所有。
