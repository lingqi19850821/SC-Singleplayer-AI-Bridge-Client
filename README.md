# SC Singleplayer AI Bridge Client

[English](#english) · [简体中文](#simplified-chinese) · [繁體中文](#traditional-chinese)

<a id="english"></a>

## English

Ask the team to take you to the Terran tutorial. Watch the briefing, choose when to start, then see how the agents coordinate as the mission unfolds. **SC Singleplayer AI Bridge Client** lets you do this with three AI agents in the original *StarCraft* 1.05 single-player campaign.

**Alpha · Windows x64 · Two computers · Build from source.** You supply the game, the [game API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge) and access to Codex. This repository contains the client source. The [AI build guide](docs/AI_BUILD_GUIDE.md) takes a coding assistant from both source checkouts to two local Windows packages.

[Build the client](docs/AI_BUILD_GUIDE.md) · [Player guide](docs/USER_GUIDE.md#english) · [Windows build reference](packaging/README.md)

![Desktop showing the controls for the three roles](docs/assets/desktop-en.png)

*Offline Desktop example with simulated connection and sign-in. All three models are selected. The roles have yet to start.*

### What runs where

```text
Controller PC                         Game PC
Desktop  <------ paired LAN ------>  Host  <------>  Codex (three roles)
                                      ├─ Computer Use → menus and briefing
                                      └─ Local API    → StarCraft 1.05
```

Desktop is where you talk to the team, inspect communications, read learned facts and role notes, and manage saves. Host runs the agents and coordinates game control. Keep the game screen available to Host. Each role can review a mission and keep its own notes for later games. The Operator works with visible terrain, the current selection, your army and permitted alerts. Fog, selection and time spent inspecting a panel matter. A new unit may need about two seconds of stable single selection before its capabilities are known.

### First mission

1. **Build once.** Follow the [build guide](docs/AI_BUILD_GUIDE.md). [Build the API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/docs/AI_INTEGRATION_GUIDE.md) in its final folder on the game PC. Extract the complete Host and Desktop packages you built on their respective PCs. Keep each `_internal` folder. Install Codex on the game PC. Host looks for the native `codex.exe` under `%LOCALAPPDATA%\OpenAI\Codex\bin\*` and then on `PATH`. Host includes Computer Use for menus and briefings. Respond to Computer Use requests in Desktop on the controller PC. Check which app the request would control on the game PC.
2. **Set the two paths.** Open `SCAPI-Host.exe`. Choose the actual `StarCraft.exe` and the API root containing `scapi`, `tools` and `build/stage5`. If you move the game, select the executable again. The version notice is advisory.
3. **Pair the computers.** Choose **Pair computers…** on Host and open `SCAPI-Desktop.exe` on the controller. Create each computer’s identity. Exchange only the exported public `.pem` files. Save the game PC’s LAN IPv4 and the same TCP port (default `47631`) on both.
4. **Connect.** On the game PC, click **Start Host service**. If the bundled firewall tool asks which computer to allow, enter the **controller PC’s** LAN IPv4. Check the displayed program, addresses and port before approval. Reconnect from Desktop if needed. See [pairing and troubleshooting](docs/USER_GUIDE.md#english).
5. **Create the team.** Desktop initializes the connection. Sign in to ChatGPT when prompted, refresh the model list if needed, select a model and reasoning effort for each role, then open StarCraft on the game PC. Leave it at the main menu and click **Create the three roles**. Confirm that Interaction has Computer Use.
6. **Try the tutorial.** In Chat, send *“Take me to the Terran tutorial. Wait for my confirmation after the briefing.”* Once the briefing ends, click **Start mission** when it becomes available. Host waits for Tactics and Operator to be ready. Check the actual game screen and the Communication log for the first actions.

To take a break, ask Interaction to pause and wait for confirmation. To end the session, click **Stop now** and check the cleanup result. A timeout leaves the result unresolved. The [player guide](docs/USER_GUIDE.md#english) covers saving, resuming, role experience, history and recovery.

### Suggested team

A starting point from the developer’s own sessions. Available models and efforts depend on the account. Choose from the live list before creating the team. The selections are locked for that session.

| Role | Model | Effort | Why this choice |
| --- | --- | --- | --- |
| Interaction | `gpt-6.1-terra` | `high` | Reads the screen, handles menus and briefings, and talks to you. |
| Tactics | `gpt-6.3-astra` | `xhigh` | Weighs trade-offs, plans from situation reports and revises the plan. |
| Operator | `gpt-6.2-sol` | `medium` | Repeatedly checks selections and issues orders. A moderate effort balances deliberation with response time. |

<a id="history-on-the-game-computer"></a>

### Limits, cost and data

- The target is unmodified 1.05. MOD compatibility is unverified. Use matching current API source, native bridge and loaders. Older `v63` builds can lack newer observations. Keep the full x86 TinyCC installation in `.tools\tcc` under the selected API root for mission changes, loads and restarts. Host uses an existing executable specified by `SCAPI_TCC` first, then `.tools\tcc\tcc.exe`. A temporary PowerShell setting will not carry over when you later double-click Host in Explorer.
- Three concurrent sessions share account limits. Long games can trigger context compaction or rate-limit waits. Host can pause play to protect the Operator during compaction. There is no reliable fixed cost per mission.
- The game PC sends role inputs, including relevant text and screen content, to the model service. Local history can contain chats, logs and screen captures. Public Host defaults to cleanup at **1,024 MiB** of eligible history. Review **Settings… → History…** on Desktop. Saves, recovery data, knowledge and experience are protected from that cleanup.
- [Local experience search](packaging/RAG_MODELS.md) uses a CPU model on Host. If it is unavailable, keyword search remains available. Voice input is optional. [Whisper Desktop](https://github.com/AtomicError/whisper-desktop/releases/tag/v3.0.1) and its [multilingual model](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-large-v3.bin) transcribe locally on the controller. Review the draft before sending it to Interaction.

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

你可以请 AI 带你进入人族教学关，看完简报，决定何时开局。游戏开始后，你还能从交流记录里看到三个角色如何商量对策。**SC Singleplayer AI Bridge Client** 让三个 AI 角色分工协作，游玩原版《星际争霸》1.05 单人战役。

**Alpha 版 · Windows x64 · 两台电脑 · 从源码构建。** 你需要自备游戏、[游戏 API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge) 和可用的 Codex 账号。本仓库提供客户端源码。把[给 AI 的构建指南](docs/AI_BUILD_GUIDE.md)交给编程助手，它可以按步骤从两个仓库的源码构建两端的 Windows 包。

[源码构建](docs/AI_BUILD_GUIDE.md) · [操作手册](docs/USER_GUIDE.md#simplified-chinese) · [Windows 构建参考](packaging/README.md)

![Desktop 三角色配置界面](docs/assets/desktop-zh-Hans.png)

*Desktop 离线示例。连接和登录状态为模拟数据，已选好三个模型，尚未创建角色。*

### 两台电脑怎样配合

```text
操作电脑                      游戏电脑
Desktop  ←── 局域网配对 ──→  Host  ←──→  Codex（三个角色）
                              ├─ Computer Use → 菜单和简报
                              └─ 本地 API     → 星际争霸 1.05
```

在 Desktop 上，你可以与 AI 对话、查看角色间的交流、查询已学知识和各自的经验、管理存档。Host 负责运行三个角色并协调游戏控制权。请让游戏画面保持可见。各角色可以复盘并把经验留给以后的对局。操作角色根据可见地形、实际选区、己方名单和允许的提醒行动。迷雾和观察时间都会影响判断。例如，遇到陌生单位时，通常要保持单选面板稳定约两秒，才能学到它的能力。

### 快速开始

1. **构建客户端。** 按[构建指南](docs/AI_BUILD_GUIDE.md)操作。在游戏电脑上，把 [API 编译](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/docs/AI_INTEGRATION_GUIDE.md)到最终使用的目录。将生成的 Host 和 Desktop 包分别完整解压到对应电脑，保留各自的 `_internal` 文件夹。在游戏电脑上安装 Codex。Host 先在 `%LOCALAPPDATA%\OpenAI\Codex\bin\*` 下查找原生 `codex.exe`，再查 `PATH`。菜单和简报所需的 Computer Use 随 Host 提供。如果需要授权，请在操作电脑的 Desktop 中确认或拒绝请求。请求访问的程序在游戏电脑上运行。
2. **指定两个路径。** 打开 `SCAPI-Host.exe`，选择实际使用的 `StarCraft.exe`，再选择同时包含 `scapi`、`tools` 和 `build/stage5` 的 API 根文件夹。游戏移到别处后重新选择 EXE 即可。版本识别结果仅作提示。
3. **双机配对。** 在 Host 点「双机配对…」，在操作电脑打开 `SCAPI-Desktop.exe`。两边各自生成本机身份，只交换导出的公有证书 `.pem`。两边都填写游戏电脑的局域网 IPv4 和同一个 TCP 端口（默认 `47631`），然后保存。
4. **建立连接。** 在游戏电脑的 Host 中点「启动后台」。如果内置防火墙工具询问放行哪台电脑，此处填**操作电脑**的局域网 IPv4。核对程序、地址和端口后再批准。必要时在 Desktop 重新连接。详见[配对和排错](docs/USER_GUIDE.md#simplified-chinese)。
5. **创建角色。** Desktop 会初始化连接。按提示登录 ChatGPT，必要时点「刷新可用模型」。为每个角色选择模型和推理强度。在游戏电脑上打开游戏，停在主菜单，再点「按所选配置创建三个角色」。确认交流角色的 Computer Use 可用。
6. **试一局教学关。** 在「交流」里发送「请带我进入人族教学关，简报结束后等我确认。」等简报结束、「开始本关」按钮可用时再点击。Host 会等待战术和操作两个角色就绪。通过实际游戏画面和「交流记录」查看开局进展。

想暂时离开，可请交流角色暂停游戏，等它确认。要结束整个会话，点「立即停止」并查看收尾结果。超时表示结果仍未确认。存档续玩、角色经验、历史记录和故障恢复见[操作手册](docs/USER_GUIDE.md#simplified-chinese)。

### 推荐角色配置

下面这套搭配来自开发者的实际游玩记录，可作为起点。可用型号和推理强度以账号当前返回的列表为准。创建角色前选好配置，本次会话期间配置会锁定。

| 角色 | 模型 | 推理强度 | 选择理由 |
| --- | --- | --- | --- |
| 交流 / 剧情 | `gpt-6.1-terra` | `high` | 需要看懂画面、处理菜单和简报，并与玩家对话。 |
| 战术 | `gpt-6.3-astra` | `xhigh` | 需要根据战况摘要权衡取舍、制定计划并随局势调整。 |
| 操作 | `gpt-6.2-sol` | `medium` | 反复核对选区并下达命令，中等推理强度兼顾判断和响应速度。 |

### 已知限制、消耗与数据

- 面向原版 1.05，MOD 兼容性未经验证。请配套使用当前 API 源码、原生桥和加载器。较早的 `v63` 构建可能缺少新观察能力。为便于跨关、读档和重开，请在所选 API 根目录的 `.tools\tcc` 下保留完整的 x86 TinyCC。Host 优先使用 `SCAPI_TCC` 指向的现有程序，其次查找 `.tools\tcc\tcc.exe`。以后从资源管理器双击启动 Host 时，PowerShell 里的临时设置不会生效。
- 三个角色并行使用账号额度。长局可能遇到上下文压缩或限流等待。操作角色压缩上下文期间，Host 可能暂停游戏。每关没有可靠的固定费用估计。
- 游戏电脑会将角色需要的文字、画面等输入发送给模型服务。本地历史可能包含对话、日志和画面截图。公开版 Host 默认在可清理历史达到 **1,024 MiB** 时启动清理。可在 Desktop 的「设置… → 历史记录…」查看。存档、恢复数据、知识和经验不在清理范围内。
- [本地经验检索](packaging/RAG_MODELS.md)在 Host 上使用 CPU 模型，模型不可用时仍可用关键词查询。语音输入可选。[Whisper Desktop](https://github.com/AtomicError/whisper-desktop/releases/tag/v3.0.1) 和[多语种模型](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-large-v3.bin)在操作电脑上本地转写。核对草稿后再发给交流角色。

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

你可以請 AI 帶你進入人族教學關，看完簡報，決定何時開局。遊戲開始後，還能從交流記錄看到三個角色如何商量對策。**SC Singleplayer AI Bridge Client** 讓三個 AI 角色分工合作，遊玩原版《星海爭霸》1.05 單人戰役。

**Alpha 版 · Windows x64 · 兩台電腦 · 從原始碼建置。** 你需要自備遊戲、[遊戲 API](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge) 和可用的 Codex 帳號。本儲存庫提供用戶端原始碼。把[給 AI 的建置指南](docs/AI_BUILD_GUIDE.md)交給程式設計助手，它可以從兩個儲存庫的原始碼建置兩端的 Windows 套件。

[原始碼建置](docs/AI_BUILD_GUIDE.md) · [操作手冊](docs/USER_GUIDE.md#traditional-chinese) · [Windows 建置參考](packaging/README.md)

![Desktop 三個角色的設定畫面](docs/assets/desktop-zh-Hant.png)

*Desktop 離線範例。連線和登入狀態為模擬資料，已選好三個模型，尚未建立角色。*

### 兩台電腦如何配合

```text
操作電腦                      遊戲電腦
Desktop  ←── 區域網路配對 ──→ Host  ←──→  Codex（三個角色）
                              ├─ Computer Use → 選單和簡報
                              └─ 本機 API     → 星海爭霸 1.05
```

在 Desktop 上，你可以與 AI 對話、查看角色間的交流、查詢已學知識和各自的經驗、管理存檔。Host 負責執行三個角色並協調遊戲控制權。請讓遊戲畫面保持可見。各角色可以回顧這一關，把經驗留給以後的對局。操作角色根據可見地形、實際選取的單位、己方名單和允許的提醒行動。迷霧和觀察時間都會影響判斷。例如，遇到陌生單位時，通常要保持單選面板穩定約兩秒，才能學到它的能力。

### 快速開始

1. **建置用戶端。** 請依照[建置指南](docs/AI_BUILD_GUIDE.md)操作。在遊戲電腦上，把 [API 編譯](https://github.com/lingqi19850821/SC-Singleplayer-AI-Bridge/blob/main/docs/AI_INTEGRATION_GUIDE.md)到最終使用的目錄。將產生的 Host 和 Desktop 套件分別完整解壓縮到對應電腦，保留各自的 `_internal` 資料夾。在遊戲電腦上安裝 Codex。Host 先在 `%LOCALAPPDATA%\OpenAI\Codex\bin\*` 下尋找原生 `codex.exe`，再查 `PATH`。選單和簡報所需的 Computer Use 隨 Host 提供。如需授權，請在操作電腦的 Desktop 中確認或拒絕要求。要求存取的程式在遊戲電腦上執行。
2. **指定兩個路徑。** 開啟 `SCAPI-Host.exe`，選擇實際使用的 `StarCraft.exe`，再選擇同時包含 `scapi`、`tools` 和 `build/stage5` 的 API 根資料夾。遊戲移到別處後重新選擇 EXE 即可。版本辨識結果僅供參考。
3. **雙機配對。** 在 Host 點「雙機配對…」，在操作電腦開啟 `SCAPI-Desktop.exe`。兩端各自產生本機身分，只交換匯出的公開憑證 `.pem`。兩邊都填寫遊戲電腦的區域網路 IPv4 和同一個 TCP 連接埠（預設 `47631`），然後儲存。
4. **建立連線。** 在遊戲電腦的 Host 中點「啟動背景服務」。若內建防火牆工具詢問要允許哪台電腦連線，此處填**操作電腦**的區域網路 IPv4。核對程式、位址和連接埠後再核准。必要時在 Desktop 重新連線。詳見[配對與疑難排解](docs/USER_GUIDE.md#traditional-chinese)。
5. **建立角色。** Desktop 會初始化連線。依提示登入 ChatGPT，必要時點「刷新可用模型」。為每個角色選擇模型和推理強度。在遊戲電腦上啟動遊戲，停在主選單，再點「按所選配置創建三個角色」。確認交流角色可以使用 Computer Use。
6. **試一局教學關。** 在「交流」裡傳送「請帶我進入人族教學關，簡報結束後等我確認。」等簡報結束、「開始本關」按鈕可用時再點選。Host 會等待戰術和操作兩個角色就緒。從實際遊戲畫面和「交流記錄」查看開局進度。

想暫時離開，可以請交流角色暫停遊戲，等它確認。要結束整個工作階段，點「立即停止」並查看收尾結果。逾時表示結果仍未確認。存檔續玩、角色經驗、歷史記錄和故障復原請見[操作手冊](docs/USER_GUIDE.md#traditional-chinese)。

### 建議角色設定

以下搭配來自開發者的實際遊玩記錄，可作為起點。可用型號和推理強度以帳號當下傳回的清單為準。建立角色前選好設定，本次工作階段期間設定會鎖定。

| 角色 | 模型 | 推理強度 | 選擇理由 |
| --- | --- | --- | --- |
| 交流 / 劇情 | `gpt-6.1-terra` | `high` | 需要看懂畫面、處理選單和簡報，並與玩家對話。 |
| 戰術 | `gpt-6.3-astra` | `xhigh` | 需要根據戰況摘要權衡取捨、制定計畫並隨局勢調整。 |
| 操作 | `gpt-6.2-sol` | `medium` | 反覆核對選取的單位並下達命令，中等推理強度兼顧判斷和反應速度。 |

### 已知限制、用量與資料

- 適用於原版 1.05，MOD 相容性未經驗證。請搭配使用目前的 API 原始碼、原生橋接程式和載入器。較早的 `v63` 版本可能缺少新的觀察能力。為方便跨關、讀檔和重開，請在所選 API 根目錄的 `.tools\tcc` 下保留完整的 x86 TinyCC。Host 優先使用 `SCAPI_TCC` 指向的現有程式，其次尋找 `.tools\tcc\tcc.exe`。日後從檔案總管按兩下啟動 Host 時，PowerShell 裡的暫時設定不會生效。
- 三個角色同時使用帳號額度。長時間遊玩可能遇到上下文壓縮或流量限制。操作角色壓縮上下文期間，Host 可能會暫停遊戲。每關沒有可靠的固定費用估計。
- 遊戲電腦會將角色需要的文字、畫面等輸入傳送給模型服務。本機歷史記錄可能包含對話、日誌和螢幕擷取畫面。公開版 Host 預設在可清理的歷史記錄達到 **1,024 MiB** 時開始清理。可在 Desktop 的「設定… → 歷史記錄…」查看。存檔、復原資料、知識和經驗不在清理範圍內。
- [本機經驗搜尋](packaging/RAG_MODELS.md)在 Host 上使用 CPU 模型，模型無法使用時仍可用關鍵字查詢。語音輸入為選用功能。[Whisper Desktop](https://github.com/AtomicError/whisper-desktop/releases/tag/v3.0.1) 和[多語言模型](https://huggingface.co/ggerganov/whisper.cpp/blob/main/ggml-large-v3.bin)在操作電腦上進行本機轉錄。核對草稿後再傳給交流角色。

### 鳴謝

- 概念、需求和產品方向由 [lingqi19850821](https://github.com/lingqi19850821) 提供。全部原始專案程式碼由以下模型在開發者指導下撰寫。
  - **GPT-6 Astra、GPT-6.1 Sol** —— 開發早期用戶端，建立三個角色的協作流程。
  - **Gemini 4 Neon、Gemini 4 Carbon** —— 完善用戶端架構和遊戲流程控制，開發用戶端功能。
  - **GPT-6.2 Astra** —— 將用戶端拆分為獨立儲存庫，完成 Host 與 Desktop 的整合。
  - **GPT-6.3 Astra** —— 完善用戶端功能，完成 Host 介面在地化並撰寫用戶端文件。
  - **DeepSeek V4.1 Flash** —— 作為子代理協助程式碼審查、功能開發和回歸測試。

### 授權條款

[AGPL-3.0-only](LICENSE) · [元件聲明](NOTICE.md)。StarCraft 及其遊戲素材歸 Blizzard Entertainment 所有。
