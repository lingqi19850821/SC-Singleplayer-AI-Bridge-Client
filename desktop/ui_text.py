"""Desktop application strings. Payloads and editable content stay in their original language."""
import re


_language = "en"


def set_language(language):
    global _language
    _language = language


def translate(source):
    pair = CATALOG.get(source)
    if pair is None or _language == "zh-Hans":
        return source
    return pair[0] if _language == "en" else pair[1]


def _page_label(match):
    current, total, more = match.groups()
    result = f"Page {current} / {total}" if _language == "en" else f"第 {current} / {total} 頁"
    return result + (translate("（后面还有）") if more else "")


_PAGE = re.compile(r"第 (\d+) / (\d+) 页(（后面还有）)?")
_COUNT = re.compile(r"共 (\d+) 个上下文存档|原档已删 (\d+) 个|快照 (\d+) 个")
_CU_STATUS = re.compile(r"交流 Computer Use：(可用|未就绪) · 控制主机：交流 Agent 所在端(（笔记本）|（本机）)")
_PREFIXES = (
    "后台协议错误：", "后台进程退出：exit_code=", "后台退出，", "语音失败：", "停止窗口调度：",
    "停止结果：", "停止提示：", "停止时存档快照未确认：", "切换知识库模式未确认：",
    "确认开始本关未通过：", "进入下一关未通过：", "人工接管已进入：", "进入人工接管未通过：",
    "人工接管已结束：", "结束人工接管未通过：", "绑定成功：已绑定至 ", "已绑定至 ",
    "绑定失败：未找到所选存档或可用自动上下文（", "绑定自动上下文失败：", "绑定未确认（状态：",
    "自动上下文状态读取失败：", "自动上下文状态请求未发送：", "删除未完成（",
    "远程连接断开：reason=", "最近结束对局：", "任务：", "简报：", "绑定状态：已绑定至 ",
    "连接设置未完成（",
)
_SUFFIXES = (
    "）。请检查身份文件后重试。", "）；请刷新存档列表后重试", "）；列表保持不变",
    "；游戏及停止状态请在笔记本核实。", "结果未确认",
)


def _label_part(source):
    if source in CATALOG:
        return translate(source)
    if match := _PAGE.fullmatch(source):
        return _page_label(match)
    if match := _CU_STATUS.fullmatch(source):
        ready, host = match.groups()
        return (translate("交流 Computer Use：") + translate(ready) +
                translate(" · 控制主机：交流 Agent 所在端") + translate(host))
    if match := _COUNT.fullmatch(source):
        total, missing, snapshots = match.groups()
        if total is not None:
            return f"{total} save contexts" if _language == "en" else f"共 {total} 個上下文存檔"
        if missing is not None:
            return f"{missing} originals deleted" if _language == "en" else f"原檔已刪 {missing} 個"
        return f"{snapshots} snapshots" if _language == "en" else f"快照 {snapshots} 個"
    for prefix in _PREFIXES:
        if source.startswith(prefix):
            tail = source[len(prefix):]
            for suffix in _SUFFIXES:
                if tail.endswith(suffix):
                    return translate(prefix) + tail[:-len(suffix)] + translate(suffix)
            return translate(prefix) + tail
    return source


def localize(source):
    """Translate known labels and application-generated captions."""
    if not source or _language == "zh-Hans":
        return source
    translated = _label_part(source)
    if translated != source:
        return translated
    if source.startswith(("第 ", "共 ", "最近结束对局：")) or "\n最近结束对局：" in source:
        lines = source.split("\n")
        return "\n".join(" · ".join(_label_part(part) for part in line.split(" · ")) for line in lines)
    if "；正在取消登录…" in source:
        reason, ending = source.rsplit("；", 1)
        return _label_part(reason) + " · " + translate(ending)
    return source


_OUTCOME_READY = "剧情结束，战术和操作均已就绪，已恢复 API 控制。"
_OUTCOME_RESUMED = "终局核查恢复完成，操作组已就绪并恢复 API 控制。"
_OUTCOME_UNCONFIRMED = "终局核查未确认当前画面：{reason}。保留当前暂停，等待明确指令。"
_SCRIPT_RECEIPTS = {
    "running": "脚本运行中",
    "yielded": "脚本已返回中间状态，等待最终结果",
    "completed": "脚本已完成",
    "failed": "脚本执行失败",
    "interrupted": "脚本已中断",
}


_SAVE_PAUSE = {
    (True, True): "已确认保存「{name}」并暂停游戏。等待你的继续指令。",
    (True, False): "已确认存档「{name}」写入。游戏暂停未确认。未自动重复输入。",
    (False, True): "尚未确认存档「{name}」写入。游戏已暂停。未自动重复输入。",
    (False, False): "尚未确认存档「{name}」写入。游戏暂停未确认。未自动重复输入。",
}


def localize_outcome_notice(body, save_pause=None):
    """Only match the supervisor's exact templates. Preserve the supplied failure reason."""
    if _language == "zh-Hans" or not isinstance(body, str):
        return body
    if isinstance(save_pause, dict):
        name = save_pause.get("save_name")
        saved, paused = save_pause.get("save_confirmed"), save_pause.get("pause_confirmed")
        if isinstance(name, str) and name.strip() and type(saved) is bool and type(paused) is bool:
            template = _SAVE_PAUSE[saved, paused]
            if body == template.format(name=name):
                return translate(template).format(name=name)
    if body in (_OUTCOME_READY, _OUTCOME_RESUMED):
        return translate(body)
    start, end = _OUTCOME_UNCONFIRMED.split("{reason}")
    if body.startswith(start) and body.endswith(end):
        reason = body[len(start):-len(end)]
        if reason:
            if reason == "画面不明":
                reason = translate(reason)
            return translate(_OUTCOME_UNCONFIRMED).format(reason=reason)
    return body


def localize_script_receipt(detail):
    return translate(_SCRIPT_RECEIPTS[detail]) if detail in _SCRIPT_RECEIPTS else detail


def localize_review(body, parts):
    """Localize Host status phrases only. Retain the Host text on version mismatch."""
    if _language == "zh-Hans" or not isinstance(body, str) or not isinstance(parts, list) or not parts:
        return body
    original, rendered = [], []
    for part in parts:
        if not isinstance(part, list) or len(part) not in (1, 2):
            return body
        phrase = part[0]
        fields = part[1] if len(part) == 2 else {}
        if not isinstance(phrase, str) or phrase not in REVIEW_TEXT or not isinstance(fields, dict):
            return body
        values = {}
        for key, value in fields.items():
            if (key == "episode" and isinstance(value, str)) or type(value) is int:
                values[key] = value
            elif isinstance(value, str) and value in CATALOG:
                values[key] = translate(value)
            else:
                return body
        try:
            original.append(phrase.format(**fields))
            rendered.append(translate(phrase).format(**values))
        except (KeyError, TypeError, ValueError):
            return body
    return "".join(rendered).strip() if "".join(original) == body else body


# Simplified Chinese source -> (English, Traditional Chinese)
REVIEW_TEXT = {
    "本局": ("This mission", "本局"),
    "前一局": ("Previous mission", "上一局"),
    "胜利": ("victory", "勝利"),
    "失败": ("defeat", "失敗"),
    "前一局（{outcome}，{episode}）": ("Previous mission ({outcome}, {episode})", "上一局（{outcome}，{episode}）"),
    "已确认本局{outcome}。三个角色正在后台复盘并保存可复用经验，请暂勿关闭软件或游戏，结果确认后会再次通知。": (
        "Mission result confirmed ({outcome}). All three roles are reviewing the mission and saving lessons. Keep the app and game open until the next update.",
        "已確認本局{outcome}。三個角色正在背景復盤並儲存可重用的經驗，請暫勿關閉軟體或遊戲，結果確認後會再次通知。"),
    "交流组和战术组": ("Interaction and Tactics", "交流組和戰術組"),
    "交流组和操作组": ("Interaction and Operator", "交流組和操作組"),
    "战术组和操作组": ("Tactics and Operator", "戰術組和操作組"),
    "交流组已完成复盘，{waiting}仍在复盘并核对经验，请稍候。": (
        "Interaction finished. Review and storage checks are still in progress for {waiting}. Please wait.",
        "交流組已完成復盤，{waiting}仍在復盤並核對經驗，請稍候。"),
    "{where}{role}{status}。{problem}。": ("{where} — {role} {status}. {problem}. ", "{where}{role}{status}。{problem}。"),
    "{waiting}仍在复盘。": ("Review still in progress for {waiting}. ", "{waiting}仍在復盤。"),
    "此时接管可能中断复盘。": ("Taking control now may interrupt the review.", "此時接管可能中斷復盤。"),
    "复盘遇到问题": ("had a review problem", "復盤遇到問題"),
    "这次写入缺少复盘编号，未保存，可在本回合补交": (
        "This entry lacked the review ID and was not saved. The role can resubmit it in the same turn",
        "這次寫入缺少復盤編號，未儲存，可在本回合補交"),
    "先前的写入缺少复盘编号，尚未确认补交成功": (
        "The earlier entry lacked the review ID. A corrected save has not been confirmed", "先前的寫入缺少復盤編號，尚未確認補交成功"),
    "经验写入失败": ("An experience write failed", "經驗寫入失敗"),
    "经验写入结果未确认": ("An experience write remains unconfirmed", "經驗寫入結果未確認"),
    "经验读取失败": ("An experience read failed", "經驗讀取失敗"),
    "复盘请求未能送达": ("The review request could not be delivered", "復盤請求未能送達"),
    "该角色的会话已结束": ("The role’s session ended", "該角色的工作階段已結束"),
    "角色不可用": ("The role is unavailable", "角色無法使用"),
    "复盘回合未正常完成": ("The review turn ended prematurely", "復盤回合未正常完成"),
    "已完成复盘": ("finished the review", "已完成復盤"),
    "复盘失败": ("failed the review", "復盤失敗"),
    "复盘中断": ("was interrupted during the review", "復盤中斷"),
    "无法复盘": ("could not review the mission", "無法復盤"),
    "复盘已完成，确认保存 {written} 项经验变更。": (
        " — Review complete. Confirmed saves total {written}. ", "復盤已完成，確認儲存 {written} 項經驗變更。"),
    "复盘已完成，没有新增或修改经验。": (
        " — Review complete. No experience changes. ", "復盤已完成，沒有新增或修改經驗。"),
    "复盘仅部分完成，确认保存 {written} 项经验变更。": (
        " — Review partially complete. Confirmed saves total {written}. ", "復盤僅部分完成，確認儲存 {written} 項經驗變更。"),
    "{failed} 项写入失败。": ("Failed writes · {failed}. ", "{failed} 項寫入失敗。"),
    "{unknown} 项写入结果未确认。": ("Unconfirmed writes · {unknown}. ", "{unknown} 項寫入結果未確認。"),
    "{role}{status}，已保存 {written} 项。": ("{role} {status}. Saved {written}. ", "{role}{status}，已儲存 {written} 項。"),
    "有 {missing} 项因缺少复盘编号未保存，尚无补交成功回执。": (
        "Missing review ID · {missing} rejected. No corrected save confirmed. ",
        "有 {missing} 項因缺少復盤編號未儲存，尚無補交成功回執。"),
    "{problem}。": ("{problem}. ", "{problem}。"),
    "现在可以安全关闭，或进入下一关。": ("You can close safely or start the next mission.", "現在可以安全關閉，或進入下一關。"),
    "现在可以安全关闭。": ("You can close safely now.", "現在可以安全關閉。"),
    "现在可以进入下一关。": ("You can start the next mission now.", "現在可以進入下一關。"),
}


CATALOG = {
    **REVIEW_TEXT,
    _SAVE_PAUSE[True, True]: (
        "Saved “{name}” and paused the game. Waiting for you to resume.",
        "已確認儲存「{name}」並暫停遊戲。等待你的繼續指令。"),
    _SAVE_PAUSE[True, False]: (
        "Save confirmed for “{name}”. Pause unconfirmed. No automatic retry.",
        "已確認存檔「{name}」寫入。遊戲暫停未確認。未自動重複輸入。"),
    _SAVE_PAUSE[False, True]: (
        "Save unconfirmed for “{name}”. Game paused. No automatic retry.",
        "尚未確認存檔「{name}」寫入。遊戲已暫停。未自動重複輸入。"),
    _SAVE_PAUSE[False, False]: (
        "Save unconfirmed for “{name}”. Pause unconfirmed. No automatic retry.",
        "尚未確認存檔「{name}」寫入。遊戲暫停未確認。未自動重複輸入。"),
    _OUTCOME_READY: (
        "The cutscene has ended. Tactics and Operator are ready. API control has resumed.",
        "劇情結束，戰術和操作均已就緒，已恢復 API 控制。"),
    _OUTCOME_RESUMED: (
        "Recovery after the end-of-mission check is complete. Operator is ready and has resumed API control.",
        "終局核查恢復完成，操作組已就緒並恢復 API 控制。"),
    _OUTCOME_UNCONFIRMED: (
        "The end-of-mission check could not confirm the current screen ({reason}). The game remains paused until you give an explicit instruction.",
        "終局核查未確認目前畫面：{reason}。保留目前暫停，等待明確指令。"),
    "画面不明": ("unidentified screen", "畫面不明"),
    "脚本运行中": ("Script running", "腳本執行中"),
    "脚本已返回中间状态，等待最终结果": ("Script yielded, final result pending", "腳本已回傳中間狀態，等待最終結果"),
    "脚本已完成": ("Script completed", "腳本已完成"),
    "脚本执行失败": ("Script failed", "腳本執行失敗"),
    "脚本已中断": ("Script interrupted", "腳本已中斷"),
    "【系统提示】{role}的模型服务已满载，正在等待重试。": (
        "[System] {role} is waiting to retry because the model is at capacity.",
        "【系統提示】{role}的模型服務已滿載，正在等待重試。"),
    "【系统提示】{role}触发了 HTTP 429。": (
        "[System] {role} received HTTP 429.", "【系統提示】{role}觸發了 HTTP 429。"),
    "【系统提示】{role}的回复换行过多（{breaks} 个换行，{characters} 个正文字符）。": (
        "[System] {role} sent more line breaks than text characters ({breaks} vs. {characters}).",
        "【系統提示】{role}的回覆換行過多（{breaks} 個換行，{characters} 個正文字元）。"),
    "交流组": ("Interaction", "交流組"),
    "战术组": ("Tactics", "戰術組"),
    "操作组": ("Operator", "操作組"),
    "{role}：429 已拒绝 {count} 次，持续 {seconds} 秒": ("{role}: 429 rejected {count} times, elapsed {seconds} s", "{role}：429 已拒絕 {count} 次，持續 {seconds} 秒"),
    "未指定角色": ("Unassigned role", "未指定角色"),
    "交流 / 剧情": ("Interaction / story", "交流 / 劇情"),
    "战术": ("Tactics", "戰術"),
    "操作": ("Operator", "操作"),
    "人工接管中（局外）": ("Manual control active outside gameplay", "人工接管中（局外）"),
    "交流记录": ("Communication log", "交流記錄"),
    "角色交流": ("Role communication", "角色交流"),
    "后台尚未运行。请先初始化。": ("Connect to the host first.", "后臺尚未運行。請先初始化。"),
    "后台协议错误：": ("Backend protocol error: ", "后臺協議錯誤："),
    "后台进程退出：exit_code=": ("Backend exited: exit_code=", "后臺進程退出：exit_code="),
    "后台退出，": ("Backend exited; ", "后臺退出，"),
    "结果未确认": (" outcome unconfirmed", "結果未確認"),
    "Whisper Desktop 设置": ("Whisper Desktop settings", "Whisper Desktop 設定"),
    "Desktop 程序": ("Whisper Desktop program", "Desktop 程式"),
    "本地模型": ("Local model", "本地模型"),
    "Whisper 模型 (*.bin)": ("Whisper model (*.bin)", "Whisper 模型 (*.bin)"),
    "选择": ("Browse…", "選擇"),
    "自动识别": ("Detect automatically", "自動識別"),
    "中文": ("Chinese", "中文"),
    "英语": ("English", "英語"),
    "识别语言": ("Speech language", "識別語言"),
    "选择本地文件": ("Choose a local file", "選擇本地檔案"),
    "初始化后台": ("Initialize backend", "初始化后臺"),
    "ChatGPT 登录": ("Sign in to ChatGPT", "ChatGPT 登錄"),
    "刷新可用模型": ("Refresh model list", "刷新可用模型"),
    "立即停止": ("Stop now", "立即停止"),
    "未初始化 · 未启动模型或游戏": ("Disconnected · Models and game are idle", "未初始化 · 未啟動模型或游戲"),
    "交流 Computer Use：未就绪 · 控制主机：交流 Agent 所在端（远程模式为笔记本）": ("Interaction Computer Use is unavailable · Runs on the game host", "交流 Computer Use：未就緒 · 控制主機：交流 Agent 所在端（遠程模式為遊戲電腦）"),
    "打开设备授权网页": ("Open device authorization page", "打開設備授權網頁"),
    "请选择模型": ("Select a model", "請選擇模型"),
    "请选择推理强度": ("Select reasoning effort", "請選擇推理強度"),
    "最大上下文窗口": ("Max context", "最大上下文視窗"),
    "有效输入": ("Input", "有效輸入"),
    "请选择支持扩展窗口的模型。若缺少窗口信息，请刷新可用模型。": (
        "Select a model with an expandable context window. Refresh the model list if details are missing.",
        "請選擇支援擴展視窗的模型。若缺少視窗資訊，請重新整理可用模型。"),
    "使用此模型的最大上下文窗口。较长的对话可能增加用量和响应时间。": (
        "Use this model’s maximum context window. Longer conversations may increase usage and response time.",
        "使用此模型的最大上下文視窗。較長的對話可能增加用量和回應時間。"),
    "等待此角色的首份窗口用量回执。": ("Waiting for this role’s first context window report.", "等待此角色的首份視窗用量回報。"),
    "有效输入窗口": ("Effective input window", "有效輸入視窗"),
    "已确认": ("Confirmed", "已確認"),
    "待确认": ("Pending", "待確認"),
    "窗口不符": ("Mismatch", "視窗不符"),
    "已回报": ("Reported", "已回報"),
    "未创建": ("Not created", "未創建"),
    "空闲": ("Idle", "閒置"),
    "接收信息": ("Receiving", "接收訊息"),
    "等待模型响应": ("Waiting for model", "等待模型回應"),
    "推理中": ("Reasoning", "推理中"),
    "执行脚本": ("Running script", "執行腳本"),
    "执行游戏操作": ("Game action", "執行遊戲操作"),
    "等待游戏条件": ("Waiting for game", "等待遊戲條件"),
    "压缩中": ("Compacting", "壓縮中"),
    "恢复中": ("Recovering", "恢復中"),
    "角色不可用": ("Unavailable", "角色無法使用"),
    "{seconds} 秒": ("{seconds} s", "{seconds} 秒"),
    "查看此角色的公开脚本和历史": ("View this role’s public scripts and history", "查看此角色的公開腳本與歷史"),
    "脚本库": ("Script library", "腳本庫"),
    "连接主机后可查看脚本库。": ("Connect to the Host to view the script library.", "連線至主機後即可查看腳本庫。"),
    "当前脚本": ("Current script", "目前腳本"),
    "调用历史": ("Call history", "呼叫歷史"),
    "已保存函数": ("Saved functions", "已儲存函式"),
    "所有版本": ("All versions", "所有版本"),
    "刷新脚本": ("Refresh", "重新整理"),
    "查看引用函数": ("View dependency", "查看引用函式"),
    "加载后续源码": ("Load more code", "載入後續原始碼"),
    "公开脚本（只读）": ("Public scripts (read-only)", "公開腳本（唯讀）"),
    "正在读取脚本…": ("Loading scripts…", "正在讀取腳本…"),
    "脚本读取未确认，请刷新重试。": ("Could not load the script. Refresh to retry.", "無法確認腳本讀取結果，請重新整理再試。"),
    "当前没有公开脚本。": ("No public script is running.", "目前沒有公開腳本。"),
    "脚本可能包含敏感信息，主机已隐藏内容。": (
        "The host hid this script because it may contain sensitive information.",
        "腳本可能包含敏感資訊，主機已隱藏內容。"),
    "脚本元数据过大，无法显示。": (
        "The script metadata is too large to display.", "腳本中繼資料過大，無法顯示。"),
    "选择记录查看源码": ("Select a record to view its source", "選擇記錄查看原始碼"),
    "没有相关记录。": ("No records found.", "沒有相關記錄。"),
    "只读快照，刷新可查看最新状态。调用记录不代表执行成功。": (
        "Read-only snapshot. Refresh for updates. A recorded call does not confirm success.",
        "唯讀快照，重新整理可查看最新狀態。呼叫記錄不代表執行成功。"),
    "已淘汰": ("Retired", "已淘汰"),
    "来源": ("Source", "來源"),
    "回执": ("Receipt", "回執"),
    "说明": ("Description", "說明"),
    "按所选配置创建三个角色": ("Create the three roles", "按所選配置創建三個角色"),
    "开始本关": ("Start mission", "開始本關"),
    "进入下一关": ("Next mission", "進入下一關"),
    "人工接管(局外)": ("Manual control (outside gameplay)", "人工接管(局外)"),
    "结束接管并同步": ("End manual control and sync", "結束接管并同步"),
    "独立知识库 Scope（自制/魔改地图隔离，不读写官方标准库）": ("Isolated knowledge for custom maps and mods", "獨立知識庫 Scope（自制/魔改地圖隔離，不讀寫官方標準庫）"),
    "远程模式 · 将按实际加载画面自动准备本轮 API": ("Remote mode · The API prepares automatically when the game loads", "遠程模式 · 將按實際加載畫面自動準備本輪 API"),
    "将按实际加载画面自动准备本轮 API": ("The API prepares automatically when the game loads", "將按實際加載畫面自動準備本輪 API"),
    "输入离散消息；支持多行，点击发送后交给交流角色。": ("Write a message to the Interaction role. Multiline messages are supported.", "輸入離散消息；支持多行，點擊發送后交給交流角色。"),
    "录音": ("Record", "錄音"),
    "取消语音": ("Cancel voice input", "取消語音"),
    "转录只进入草稿，修改后手动发送": ("Review and edit the transcript before sending.", "轉寫只進入草稿，修改后手動發送"),
    "发送给交流角色": ("Send to Interaction", "發送給交流角色"),
    "交流": ("Chat", "交流"),
    "程序诊断；与玩家聊天分开显示。": ("Application diagnostics", "程式診斷；與玩家聊天分開顯示。"),
    "正在连接笔记本": ("Connecting to the game host", "正在連接遊戲電腦"),
    "已连接笔记本 · 游戏 API 将按实际加载画面自动准备": ("Connected to the game host · The API prepares when the game loads", "已連接遊戲電腦 · 游戲 API 將按實際加載畫面自動準備"),
    "已连接笔记本 · 正在检查 ChatGPT 登录状态": ("Connected to the game host · Checking ChatGPT sign-in", "已連接遊戲電腦 · 正在檢查 ChatGPT 登錄狀態"),
    "后台已初始化 · 正在检查登录状态；尚未启动模型或游戏": ("Backend ready · Checking sign-in", "后臺已初始化 · 正在檢查登錄狀態；尚未啟動模型或游戲"),
    "笔记本后台初始化未确认；请查看程序诊断": ("Host initialization unconfirmed. See diagnostics.", "遊戲電腦后臺初始化未確認；請查看程式診斷"),
    "新会话未建立；旧会话保持停止，可重试。": ("The new session could not start. The previous session remains stopped. Retry when ready.", "新會話未建立；舊會話保持停止，可重試。"),
    "新会话已建立，请刷新模型并选择角色配置": ("New session ready. Refresh models and configure the roles.", "新會話已建立，請刷新模型并選擇角色配置"),
    "ChatGPT 已登录": ("Signed in to ChatGPT", "ChatGPT 已登錄"),
    "已连接笔记本 · 尚未登录，请点击「ChatGPT 登录」": ("Connected to the game host · Sign in to ChatGPT to continue", "已連接遊戲電腦 · 尚未登錄，請點擊「ChatGPT 登錄」"),
    "尚未登录 ChatGPT": ("Signed out of ChatGPT", "尚未登錄 ChatGPT"),
    "正在发起 ChatGPT 登录…": ("Starting ChatGPT sign-in…", "正在發起 ChatGPT 登錄…"),
    "登录请求失败": ("Sign-in request failed", "登錄請求失敗"),
    "远程登录未返回有效的设备授权信息": ("The host returned invalid device authorization details", "遠程登錄未返回有效的設備授權資訊"),
    "请在台式机浏览器打开下方链接并输入一次性码；完成本人授权后等待账号核实": ("Open the link below and enter the one-time code, then wait for account verification.", "請在臺式機瀏覽器打開下方鏈接并輸入一次性碼；完成本人授權后等待賬號核實"),
    "浏览器链接：": ("Browser link: ", "瀏覽器鏈接："),
    "\n一次性码：": ("\nOne-time code: ", "\n一次性碼："),
    "登录未返回可用的浏览器地址": ("Sign-in did not return a browser URL", "登錄未返回可用的瀏覽器地址"),
    "请在浏览器完成 ChatGPT 登录；关闭网页后可点击取消登录重试": ("Finish ChatGPT sign-in in the browser. Cancel sign-in to retry if you closed the page.", "請在瀏覽器完成 ChatGPT 登錄；關閉網頁后可點擊取消登錄重試"),
    "无法打开登录浏览器，请重试": ("Could not open the sign-in page. Try again.", "無法打開登錄瀏覽器，請重試"),
    "无法打开浏览器，请复制上方链接到台式机浏览器；或取消后重试": ("Could not open the browser. Paste the link into your browser or cancel and retry.", "無法打開瀏覽器，請復制上方鏈接到臺式機瀏覽器；或取消后重試"),
    "正在取消登录…": ("Canceling sign-in…", "正在取消登錄…"),
    "取消登录未确认": ("Sign-in cancellation unconfirmed", "取消登錄未確認"),
    "登录失败，请重试": ("Sign-in failed. Try again.", "登錄失敗，請重試"),
    "尚未登录 ChatGPT，可重新登录": ("Signed out of ChatGPT. You can sign in again.", "尚未登錄 ChatGPT，可重新登錄"),
    "正在核实 ChatGPT 账号…": ("Verifying your ChatGPT account…", "正在核實 ChatGPT 賬號…"),
    "账号登录尚未确认，请重试": ("Sign-in unconfirmed. Try again.", "賬號登錄尚未確認，請重試"),
    "已创建": ("Created", "已創建"),
    "你：": ("You: ", "你："),
    "消息未确认送达；不会自动重发。原消息仍保留在聊天显示中。": ("Delivery unconfirmed. Your message remains in chat and can be resent manually.", "消息未確認送達；不會自動重發。原消息仍保留在聊天顯示中。"),
    "登录操作已停止": ("Sign-in stopped", "登錄操作已停止"),
    "正在停止；等待后台确认收尾": ("Stopping · Waiting for the backend", "正在停止；等待后臺確認收尾"),
    "后台未运行；语音已停止": ("Backend is offline · Voice input stopped", "后臺未運行；語音已停止"),
    "停止窗口调度：": ("Stop window scheduling: ", "停止窗口調度："),
    "停止结果：": ("Stop result: ", "停止結果："),
    "停止提示：": ("Stop notice: ", "停止提示："),
    "已停止；游戏收尾已确认，非关键提示见诊断": ("Stopped. Game cleanup confirmed. See diagnostics for notices.", "已停止；游戲收尾已確認，非關鍵提示見診斷"),
    "已停止，可点击「开始新会话」重新配置角色": ("Stopped. Start a new session to reconfigure the roles.", "已停止，可點擊「開始新會話」重新配置角色"),
    "已收到停止回执；当前后台不支持新会话入口，游戏收尾以停止结果为准": ("Stop receipt received. See its result for cleanup details. Restart the client to start a new session.", "已收到停止回執；當前后臺不支持新會話入口，游戲收尾以停止結果為準"),
    "已停止；后台未提供新会话入口，游戏收尾以停止结果为准": ("Stopped. See the stop result for cleanup details. Restart the client to start a new session.", "已停止；后臺未提供新會話入口，游戲收尾以停止結果為準"),
    "停止未确认；后台报告失败，请查看停止结果": ("Stop unconfirmed. The backend reported a failure. See the stop result.", "停止未確認；后臺報告失敗，請查看停止結果"),
    "停止尚未确认；请查看后台停止结果": ("Stop unconfirmed. See the backend stop result.", "停止尚未確認；請查看后臺停止結果"),
    "角色会话已停止；游戏收尾尚未确认，请查看停止结果": ("Role sessions stopped. Game cleanup remains unconfirmed. See the stop result.", "角色會話已停止；游戲收尾尚未確認，請查看停止結果"),
    "停止时存档快照未确认：": ("Save snapshot during stop unconfirmed: ", "停止時存檔快照未確認："),
    "停止回执超时；停止结果未确认": ("Stop receipt timed out. The result is unconfirmed.", "停止回執超時；停止結果未確認"),
    "停止请求尚未取得回执；不会把超时当作已停止。可重试立即停止以读取后台结果。": ("No stop receipt yet. Click Stop now again to request the backend result.", "停止請求尚未取得回執；不會把超時當作已停止。可重試立即停止以讀取后臺結果。"),
    "Whisper Desktop 已配置；录音后转录到草稿": ("Whisper Desktop configured. Your recording will appear as a draft.", "Whisper Desktop 已配置；錄音后轉寫到草稿"),
    "结束录音并转录": ("Stop and transcribe", "結束錄音并轉寫"),
    "正在转录…": ("Transcribing…", "正在轉寫…"),
    "正在录音 · 最长2分钟": ("Recording · Up to 2 minutes", "正在錄音 · 最長2分鐘"),
    "Whisper Desktop 本地转录中": ("Transcribing locally with Whisper Desktop", "Whisper Desktop 本地轉寫中"),
    "转录已加入草稿，请检查改字后手动发送": ("Transcript added. Review and edit the draft before sending.", "轉寫已加入草稿，請檢查改字后手動發送"),
    "语音失败：": ("Voice input failed: ", "語音失敗："),
    "录音已达到2分钟，正在转录已有内容": ("Recording reached 2 minutes. Transcribing the audio.", "錄音已達到2分鐘，正在轉寫已有內容"),
    "切换知识库模式未确认：": ("Knowledge mode change unconfirmed: ", "切換知識庫模式未確認："),
    "切换知识库模式请求未发送；已恢复当前模式": ("Could not send the knowledge mode request. Restored the current mode.", "切換知識庫模式請求未發送；已恢復當前模式"),
    "已确认开始本关，等待战术与操作角色就绪": ("Mission start confirmed. Waiting for Tactics and Operator.", "已確認開始本關，等待戰術與操作角色就緒"),
    "确认开始本关未通过：": ("Mission start failed: ", "確認開始本關未通過："),
    "确认开始本关请求未发送；按钮已恢复": ("Could not send the mission start request. You can retry.", "確認開始本關請求未發送；按鈕已恢復"),
    "已确认进入下一关，正在收尾旧局并导航": ("Next mission confirmed. Finishing the previous mission and navigating.", "已確認進入下一關，正在收尾舊局并導航"),
    "进入下一关未通过：": ("Could not advance to the next mission: ", "進入下一關未通過："),
    "进入下一关请求未发送；按钮已恢复": ("Could not send the next mission request. You can retry.", "進入下一關請求未發送；按鈕已恢復"),
    "正在进入局外人工接管…": ("Entering manual control outside gameplay…", "正在進入局外人工接管…"),
    "已进入人工接管（局外）": ("Manual control active outside gameplay", "已進入人工接管（局外）"),
    "人工接管已进入：": ("Entered manual control: ", "人工接管已進入："),
    "进入人工接管未确认；可重试": ("Manual control unconfirmed. You can retry.", "進入人工接管未確認；可重試"),
    "进入人工接管未通过：": ("Could not enter manual control: ", "進入人工接管未通過："),
    "进入人工接管请求未发送；请先初始化后台": ("Could not request manual control. Initialize the backend first.", "進入人工接管請求未發送；請先初始化后臺"),
    "正在结束人工接管并同步…": ("Ending manual control and syncing…", "正在結束人工接管并同步…"),
    "已结束人工接管并同步，可重新开始本关": ("Manual control ended and synced. You can start the mission.", "已結束人工接管并同步，可重新開始本關"),
    "人工接管已结束：": ("Manual control ended: ", "人工接管已結束："),
    "结束人工接管未确认；请重试": ("End of manual control unconfirmed. Try again.", "結束人工接管未確認；請重試"),
    "结束人工接管未通过：": ("Could not end manual control: ", "結束人工接管未通過："),
    "结束接管请求未发送；请先初始化后台": ("Could not send the request. Initialize the backend first.", "結束接管請求未發送；請先初始化后臺"),
    "本次会话已结束，请重新启动客户端建立新会话": ("This session has ended. Restart the client to begin a new session.", "本次會話已結束，請重新啟動客戶端建立新會話"),
    "第 0 / 0 页": ("Page 0 / 0", "第 0 / 0 頁"),
    "（后面还有）": (" (more available)", "（后面還有）"),
    "超大单条记录按连续片段显示；点击下一页查看后续，正文未截断": ("This long record spans multiple pages. Use Next to continue reading.", "超大單條記錄按連續片段顯示；點擊下一頁查看后續，正文未截斷"),
    "超大单条记录的最后片段；全部片段可依次查看": ("Final page of this long record. Use Previous to read earlier pages.", "超大單條記錄的最后片段；全部片段可依次查看"),
    "最新消息在上，每页最多32条": ("Newest first, up to 32 messages per page", "最新訊息在上，每頁最多32條"),
    "显示详细信息": ("Show details", "顯示詳細資訊"),
    "有更新，刷新可回到最新消息": ("Updates available. Refresh to see the latest.", "有更新，重新整理可回到最新訊息"),
    "交流记录更新失败，请手动刷新": ("Could not update the communication log. Refresh to retry.", "交流記錄更新失敗，請手動重新整理"),
    "排队中": ("Queued", "排隊中"),
    "已送达": ("Delivered", "已送達"),
    "回执超时": ("Receipt timed out", "回執逾時"),
    "送达未确认": ("Delivery unconfirmed", "送達未確認"),
    "未刷新": ("Not loaded", "未刷新"),
    "刷新交流记录": ("Refresh communication log", "刷新交流記錄"),
    "上一页": ("Previous", "上一頁"),
    "下一页": ("Next", "下一頁"),
    "按页查看角色之间的完整交流记录；每页32条。": ("Browse messages between roles, 32 per page.", "按頁查看角色之間的完整交流記錄；每頁32條。"),
    "新关卡已开始，交流记录已重置": ("A new mission started. The communication log was reset.", "新關卡已開始，交流記錄已重置"),
    "交流记录游标仍失效，已停止自动重试，请手动刷新": ("The communication page expired again. Refresh manually.", "交流記錄游標仍失效，已停止自動重試，請手動刷新"),
    "交流记录游标再次失效；已停止自动重试，避免无限刷新。": ("The communication page expired again. Automatic retries stopped.", "交流記錄游標再次失效；已停止自動重試，避免無限刷新。"),
    "刷新已学习对象": ("Refresh learned objects", "刷新已學習對象"),
    "学习资料": ("Learning", "學習資料"),
    "已识别对象": ("Known objects", "已識別對象"),
    "全部笔记": ("All notes", "全部筆記"),
    "全局通用": ("Global", "全局通用"),
    "本关临时": ("Current mission", "本關臨時"),
    "刷新此角色经验": ("Refresh role experience", "刷新此角色經驗"),
    "角色经验": ("Role experience", "角色經驗"),
    "绑定目标 .sng 存档：": ("Target .sng save: ", "綁定目標 .sng 存檔："),
    "绑定到所选存档": ("Bind to selected save", "綁定到所選存檔"),
    "刷新存档列表": ("Refresh saves", "刷新存檔列表"),
    "删除选中上下文": ("Delete selected context", "刪除選中上下文"),
    "选择左侧存档上下文查看详情。": ("Select a save context to see its details.", "選擇左側存檔上下文查看詳情。"),
    "存档管理": ("Save management", "存檔管理"),
    "暂无最近结束对局的自动上下文": ("No automatic context from a recently ended mission", "暫無最近結束對局的自動上下文"),
    "正常结束": ("Completed", "正常結束"),
    "异常中断": ("Interrupted", "異常中斷"),
    "结束状态未知": ("Unknown outcome", "結束狀態未知"),
    "时间未知": ("Unknown time", "時間未知"),
    "最近结束对局：": ("Most recent mission: ", "最近結束對局："),
    "角色已关闭": ("Roles closed", "角色已關閉"),
    "任务：": ("Mission: ", "任務："),
    "简报：": ("Briefing: ", "簡報："),
    "绑定状态：已绑定至 ": ("Bound to ", "綁定狀態：已綁定至 "),
    "绑定状态：未绑定": ("Unbound", "綁定狀態：未綁定"),
    "修改时间未知": ("Unknown modification time", "修改時間未知"),
    "已有上下文（将覆盖）": ("Existing context will be replaced", "已有上下文（將覆蓋）"),
    "无上下文": ("No context", "無上下文"),
    "暂无可用 .sng 存档": ("No .sng saves available", "暫無可用 .sng 存檔"),
    "所选存档": ("Selected save", "所選存檔"),
    "确认将最近结束对局的自动上下文绑定到以下星际争霸 .sng 存档？": ("Bind the last mission’s automatic context to the following StarCraft .sng save?", "確認將最近結束對局的自動上下文綁定到以下星際爭霸 .sng 存檔？"),
    "警告：所选目标已有上下文存档，绑定后会覆盖该上下文存档。": ("The selected save already has a context. Binding will replace it.", "警告：所選目標已有上下文存檔，綁定后會覆蓋該上下文存檔。"),
    "所选目标尚无上下文存档，将新增一份 Agent 上下文存档。": ("Binding will create an agent context for the selected save.", "所選目標尚無上下文存檔，將新增一份 Agent 上下文存檔。"),
    "本操作不会修改或删除星际争霸 .sng 存档文件（.sng 原档不会被修改）；所有磁盘读写都由后台执行。": ("The host will write the separate agent context and leave the StarCraft .sng file untouched.", "本操作不會修改或刪除星際爭霸 .sng 存檔檔案（.sng 原檔不會被修改）；所有磁盤讀寫都由后臺執行。"),
    "确认绑定？": ("Confirm binding?", "確認綁定？"),
    "绑定自动上下文": ("Bind automatic context", "綁定自動上下文"),
    "绑定失败：所选存档缺少 save_key": ("Binding failed. The selected save has no save_key.", "綁定失敗：所選存檔缺少 save_key"),
    "已取消绑定；未发送绑定请求": ("Binding canceled", "已取消綁定；未發送綁定請求"),
    "正在绑定自动上下文到所选存档…": ("Binding automatic context to the selected save…", "正在綁定自動上下文到所選存檔…"),
    "绑定成功：已绑定至 ": ("Bound successfully to ", "綁定成功：已綁定至 "),
    "已绑定至 ": ("Bound to ", "已綁定至 "),
    "绑定失败：未找到所选存档或可用自动上下文（": ("Binding failed. The save or context could not be found (", "綁定失敗：未找到所選存檔或可用自動上下文（"),
    "）；请刷新存档列表后重试": ("). Refresh saves and retry.", "）；請刷新存檔列表后重試"),
    "绑定失败（not_found）：未找到所选存档或可用自动上下文；列表保持不变": ("Binding failed (not_found). The save or context could not be found.", "綁定失敗（not_found）：未找到所選存檔或可用自動上下文；列表保持不變"),
    "绑定自动上下文失败：": ("Could not bind automatic context: ", "綁定自動上下文失敗："),
    "绑定失败：后台请求失败；详细原因见程序诊断": ("The backend rejected the binding request. See diagnostics.", "綁定失敗：后臺請求失敗；詳細原因見程式診斷"),
    "绑定失败；列表保持不变": ("Binding failed", "綁定失敗；列表保持不變"),
    "绑定未确认（状态：": ("Binding unconfirmed (status: ", "綁定未確認（狀態："),
    "）；列表保持不变": (")", "）；列表保持不變"),
    "绑定未确认；列表保持不变": ("Binding unconfirmed", "綁定未確認；列表保持不變"),
    "绑定请求未发送；请先初始化后台": ("Could not send the binding request. Initialize the backend first.", "綁定請求未發送；請先初始化后臺"),
    "[原档已删]": ("[Original deleted]", "[原檔已刪]"),
    "[有效]": ("[Valid]", "[有效]"),
    "[状态未知]": ("[Unknown]", "[狀態未知]"),
    "未命名存档": ("Unnamed save", "未命名存檔"),
    "列表最多显示 200 个": ("The list shows up to 200 saves", "列表最多顯示 200 個"),
    "自动上下文状态读取失败：": ("Could not read automatic context status: ", "自動上下文狀態讀取失敗："),
    "自动上下文状态请求未发送：": ("Could not request automatic context status: ", "自動上下文狀態請求未發送："),
    "正在刷新存档列表…": ("Refreshing saves…", "正在刷新存檔列表…"),
    "刷新失败；请查看程序诊断后重试": ("Refresh failed. Check diagnostics and retry.", "刷新失敗；請查看程式診斷后重試"),
    "刷新请求未发送；请先初始化后台": ("Could not send the refresh request. Initialize the backend first.", "刷新請求未發送；請先初始化后臺"),
    "所选上下文": ("Selected context", "所選上下文"),
    "删除 Agent 上下文存档": ("Delete agent context", "刪除 Agent 上下文存檔"),
    "仅删除 Agent 上下文存档（不会删除星际原版 .sng 存档），确认删除？\n\n": ("Delete the selected agent context? The original .sng save will be kept.\n\n", "僅刪除 Agent 上下文存檔（不會刪除星際原版 .sng 存檔），確認刪除？\n\n"),
    "所选存档缺少 save_key，无法删除": ("The selected save has no save_key. Deletion is unavailable.", "所選存檔缺少 save_key，無法刪除"),
    "已取消删除；未发送删除请求": ("Deletion canceled", "已取消刪除；未發送刪除請求"),
    "正在删除所选上下文存档…": ("Deleting the selected context…", "正在刪除所選上下文存檔…"),
    "已删除所选上下文存档；正在刷新列表…": ("Context deleted. Refreshing the list…", "已刪除所選上下文存檔；正在刷新列表…"),
    "已删除所选上下文存档": ("Context deleted", "已刪除所選上下文存檔"),
    "删除失败；列表保持不变": ("Deletion failed", "刪除失敗；列表保持不變"),
    "删除未完成（": ("Deletion incomplete (", "刪除未完成（"),
    "删除未完成；列表保持不变": ("Deletion incomplete", "刪除未完成；列表保持不變"),
    "删除请求未发送；请先初始化后台": ("Could not send the delete request. Initialize the backend first.", "刪除請求未發送；請先初始化后臺"),
    "远程连接已断开": ("Host disconnected", "遠程連接已斷開"),
    "远程连接断开：未完成命令结果未知；连接进程退出后可手动重连": ("Host disconnected. Pending results are unknown. You can reconnect after the connection process exits.", "遠程連接斷開：未完成命令結果未知；連接進程退出后可手動重連"),
    "远程连接断开：reason=": ("Host disconnected: reason=", "遠程連接斷開：reason="),
    "；游戏及停止状态请在笔记本核实。": (". Verify game and stop status on the host.", "；游戲及停止狀態請在遊戲電腦核實。"),
    "交流：": ("Interaction: ", "交流："),
    "本轮交接已确认，战术和操作已接管": ("Handoff confirmed. Tactics and Operator are in control.", "本輪交接已確認，戰術和操作已接管"),
    "本轮游戏接管发生故障，请查看程序诊断": ("Game handoff failed. See diagnostics.", "本輪游戲接管發生故障，請查看程式診斷"),
    "本次会话已结束；游戏停止/撤权结果以后台诊断为准，请用新客户端会话继续": ("Session ended. See diagnostics for game cleanup before starting a new client session.", "本次會話已結束；游戲停止/撤權結果以后臺診斷為準，請用新客戶端會話繼續"),
    "交流 Computer Use：未就绪 · 会话已停止或断开": ("Interaction Computer Use unavailable · Session stopped or disconnected", "交流 Computer Use：未就緒 · 會話已停止或斷開"),
    "Computer Use 应用授权信息不完整，已取消该请求。": ("Computer Use app approval was canceled because details were missing.", "Computer Use 應用授權資訊不完整，已取消該請求。"),
    "交流 Agent 的 Computer Use 应用授权": ("Interaction role Computer Use app approval", "交流 Agent 的 Computer Use 應用授權"),
    "控制主机：交流 Agent 所在端": ("Control runs where the Interaction role is hosted", "控制主機：交流 Agent 所在端"),
    "（笔记本，并非台式机）": (" (game host)", "（遊戲電腦，并非臺式機）"),
    "\n\n允许仅用于本次会话；未选择永久授权。": ("\n\nApproval applies to this session only.", "\n\n允許僅用于本次會話；未選擇永久授權。"),
    "允许": ("Allow", "允許"),
    "拒绝": ("Decline", "拒絕"),
    "取消": ("Cancel", "取消"),
    "保存": ("Save", "儲存"),
    "Computer Use 授权格式暂不受支持，已取消该请求。": ("The Computer Use approval format is unsupported. Request canceled.", "Computer Use 授權格式暫不受支持，已取消該請求。"),
    "交流 Agent 的 Computer Use 授权": ("Interaction role Computer Use approval", "交流 Agent 的 Computer Use 授權"),
    "工具：": ("Tool: ", "工具："),
    "授权类型：": ("Approval type: ", "授權類型："),
    "未提供": ("Unspecified", "未提供"),
    "风险等级：": ("Risk: ", "風險等級："),
    "（必填）": (" (required)", "（必填）"),
    "请按字段要求填写有效值。": ("Enter valid values in the required fields.", "請按字段要求填寫有效值。"),
    "重新连接笔记本": ("Reconnect to game host", "重新連接遊戲電腦"),
    "笔记本连接已断开": ("Game host disconnected", "遊戲電腦連接已斷開"),
    "正在建立新会话…": ("Starting a new session…", "正在建立新會話…"),
    "开始新会话": ("Start new session", "開始新會話"),
    "已连接笔记本": ("Connected to game host", "已連接遊戲電腦"),
    "正在连接笔记本…": ("Connecting to game host…", "正在連接遊戲電腦…"),
    "连接笔记本": ("Connect to game host", "連接遊戲電腦"),
    "正在发起登录…": ("Starting sign-in…", "正在發起登錄…"),
    "取消登录": ("Cancel sign-in", "取消登錄"),
    "正在核实账号…": ("Verifying account…", "正在核實賬號…"),
    "取消未确认": ("Cancellation unconfirmed", "取消未確認"),
    "登录窗口正在关闭": ("Sign-in window is closing", "登錄窗口正在關閉"),
    "正在请求后台收尾并退出；窗口保持响应。": ("Waiting for the backend to clean up and exit.", "正在請求后臺收尾并退出；窗口保持響應。"),
    "后台尚未确认退出。窗口保留；不会强杀或声称游戏已安全撤权。可立即停止后重试关闭。": ("The backend has not confirmed exit. Click Stop now, then try closing again.", "后臺尚未確認退出。窗口保留；不會強殺或聲稱游戲已安全撤權。可立即停止后重試關閉。"),
    "后台已退出": ("Backend exited", "后臺已退出"),
    "远程前端已退出：未完成命令结果未知，游戏状态请在笔记本核实": ("Remote frontend exited. Pending results are unknown. Verify game status on the host.", "遠程前端已退出：未完成命令結果未知，游戲狀態請在遊戲電腦核實"),
    "后台已退出，模型/游戏状态须依据后台诊断核对": ("Backend exited. See diagnostics for model and game status.", "后臺已退出，模型/游戲狀態須依據后臺診斷核對"),
    "OpenAI 服务状态": ("OpenAI service status", "OpenAI 服務狀態"),
    "设置…": ("Settings…", "設定…"),
    "历史记录…": ("History…", "歷史記錄…"),
    "主机历史记录": ("Host history", "主機歷史記錄"),
    "内部测试版 · 默认关闭自动清理": ("Internal test build · Automatic cleanup is off by default", "內部測試版 · 預設關閉自動清理"),
    "公开版 · 默认开启自动清理": ("Public build · Automatic cleanup is on by default", "公開版 · 預設開啟自動清理"),
    "自动清理历史记录": ("Clean up history automatically", "自動清理歷史記錄"),
    "容量上限": ("Storage limit", "容量上限"),
    "保存到主机": ("Save to Host", "儲存至主機"),
    "默认上限为 1024 MiB（1 GiB），只计算可清理的记录。启用后，每次会话开始或完整退出时，若达到上限，就先清理最早结束的会话。": (
        "The default limit is 1024 MiB (1 GiB) of eligible history. When enabled, cleanup checks this limit at session start and after a full session exit. Once reached, it deletes the oldest sessions first.",
        "預設上限為 1024 MiB（1 GiB），只計入可清理的記錄。啟用後，每次工作階段開始或完整結束時，若達到上限，就先清理最早結束的工作階段。"),
    "仅清理已完整结束的会话记录。保留正在使用和状态不明的记录、存档、知识与经验。": (
        "Only history from fully closed sessions can be deleted. Active sessions, records of unknown status, saves, knowledge and experience are kept.",
        "僅清理已完整結束的工作階段記錄。保留使用中和狀態不明的記錄、存檔、知識與經驗。"),
    "刷新状态": ("Refresh status", "重新整理狀態"),
    "预览清理…": ("Preview cleanup…", "預覽清理…"),
    "确认永久删除": ("Delete permanently", "確認永久刪除"),
    "关闭": ("Close", "關閉"),
    "请先连接主机，再刷新状态。未完成的操作结果未知。": (
        "Connect to the Host and refresh. The outcome of any pending operation is unknown.",
        "請先連線至主機，再重新整理狀態。未完成的操作結果未知。"),
    "正在等待主机响应…": ("Waiting for the Host…", "正在等待主機回應…"),
    "操作结果未确认。请刷新状态，清理前需重新预览。": (
        "The result is unconfirmed. Refresh the status and preview again before deleting.",
        "操作結果未確認。請重新整理狀態，清理前需重新預覽。"),
    "历史记录已变化，预览已失效。请刷新状态并重新预览。": (
        "History changed. The preview expired. Refresh and preview again.", "歷史記錄已變更，預覽已失效。請重新整理並再次預覽。"),
    "历史总占用 {size:,} 字节（含受保护的记录）。": (
        "Total history including protected records: {size:,} bytes.", "歷史總用量 {size:,} 位元組（含受保護的記錄）。"),
    "可清理 {count} 个会话，共 {size:,} 字节。跳过 {skip} 项。": (
        "Sessions to delete: {count}. Total: {size:,} bytes. Skipped: {skip}.",
        "可清理 {count} 個工作階段，共 {size:,} 位元組。略過 {skip} 項。"),
    "部分历史记录或设置无法读取，已保留受影响的数据。": (
        "Some history or settings could not be read. Affected data has been kept.",
        "部分歷史記錄或設定無法讀取，已保留受影響的資料。"),
    "清理未全部完成。部分文件可能已删除，请刷新状态。": (
        "Cleanup was incomplete. Some files may have been deleted. Refresh the status.",
        "清理未全部完成。部分檔案可能已刪除，請重新整理狀態。"),
    "已清理 {count} 个会话，共 {size:,} 字节。": (
        "Sessions deleted: {count}. Freed {size:,} bytes.", "已清理 {count} 個工作階段，共 {size:,} 位元組。"),
    "设置已保存到主机。": ("Settings saved on the Host.", "設定已儲存至主機。"),
    "永久删除以上全部可清理记录？此操作无法撤销。": (
        "Delete all eligible history shown above? This cannot be undone.", "永久刪除以上全部可清理記錄？此操作無法復原。"),
    "没有可清理的历史记录。": ("There is no eligible history to delete.", "沒有可清理的歷史記錄。"),
    "设置": ("Settings", "設定"),
    "界面与聊天": ("Interface and chat", "界面與聊天"),
    "界面语言": ("Interface language", "界面語言"),
    "界面字号": ("Interface font size", "界面字號"),
    "聊天字号": ("Chat font size", "聊天字號"),
    "发送快捷键": ("Send shortcut", "發送快捷鍵"),
    "选字时回车只用于输入法确认。": ("Enter confirms the candidate while using an input method.", "選字時回車只用于輸入法確認。"),
    "无法保存设置。": ("Could not save settings.", "無法儲存設定。"),
    "无法打开浏览器，请访问 https://status.openai.com/ 。": ("Could not open the browser. Visit https://status.openai.com/ for OpenAI service status.", "無法打開瀏覽器，請訪問 https://status.openai.com/ 。"),
    "：": (": ", "："),
    "未就绪": ("Unavailable", "未就緒"),
    "可用": ("Available", "可用"),
    "交流 Computer Use：": ("Interaction Computer Use: ", "交流 Computer Use："),
    " · 控制主机：交流 Agent 所在端": (" · Runs on the Interaction host", " · 控制主機：交流 Agent 所在端"),
    "（笔记本）": (" (game host)", "（遊戲電腦）"),
    "（本机）": (" (this PC)", "（本機）"),
    "无法找到此 Windows 用户的本地应用目录。请正常登录 Windows 后重试。": ("The Windows local application directory is unavailable.", "無法找到此 Windows 用戶的本地應用程式目錄。請正常登錄 Windows 后重試。"),
    "请输入笔记本的局域网 IPv4 地址，例如 192.168.1.20。": ("Enter the game host’s private IPv4 address, such as 192.168.1.20.", "請輸入遊戲電腦的局域網 IPv4 地址，例如 192.168.1.20。"),
    "端口须为 1024 到 65535 之间的整数。": ("Enter a port from 1024 to 65535.", "端口須為 1024 到 65535 之間的整數。"),
    "所选文件含私钥，请改选笔记本导出的公有身份文件。": ("The selected file contains a private key. Select the host’s exported public certificate.", "所選檔案含私鑰，請改選遊戲電腦導出的公有身份檔案。"),
    "请选择笔记本导出的公有身份文件（.pem）。": ("Select the host’s exported public .pem certificate.", "請選擇遊戲電腦導出的公有身份檔案（.pem）。"),
    "身份文件无法读取，请重新导出并传送。": ("The certificate could not be read. Export and transfer it again.", "身份檔案無法讀取，請重新導出并傳送。"),
    "身份文件已过期或尚未生效。请检查两台电脑的日期和时间。": ("The certificate is expired or not yet valid. Check both computers’ clocks.", "身份檔案已過期或尚未生效。請檢查兩臺電腦的日期和時間。"),
    "这是此台式机自己的身份文件，请选择笔记本的文件。": ("This certificate belongs to the current PC. Select the host’s certificate.", "這是此臺式機自己的身份檔案，請選擇遊戲電腦的檔案。"),
    "此台式机已配对另一份笔记本身份。请保留原文件并联系维护者处理。": ("This PC is paired to another host. Keep the existing files and contact the maintainer.", "此臺式機已配對另一份遊戲電腦身份。請保留原檔案并聯系維護者處理。"),
    "本机身份文件不完整。请保留现有文件并联系维护者处理。": ("This PC’s identity is incomplete. Keep the existing files and contact the maintainer.", "本機身份檔案不完整。請保留現有檔案并聯系維護者處理。"),
    "身份目录已有其他文件。请保留现有文件并联系维护者处理。": ("The identity directory already has files. Keep them and contact the maintainer.", "身份目錄已有其他檔案。請保留現有檔案并聯系維護者處理。"),
    "本机身份文件的 Windows 访问权限不符合要求，请联系维护者处理。": ("This PC’s identity files have incompatible Windows permissions. Contact the maintainer.", "本機身份檔案的 Windows 訪問權限不符合要求，請聯系維護者處理。"),
    "Windows 未能完成本机身份准备。请检查系统日期及当前用户权限后重试。": ("Windows could not generate the identity. Check the clock and user permissions.", "Windows 未能完成本機身份準備。請檢查系統日期及當前用戶權限后重試。"),
    "本机身份文件无法读取。请保留现有文件并联系维护者处理。": ("This PC’s identity files could not be read. Keep them and contact the maintainer.", "本機身份檔案無法讀取。請保留現有檔案并聯系維護者處理。"),
    "本机身份文件不匹配。请保留现有文件并联系维护者处理。": ("This PC’s identity files do not match. Keep them and contact the maintainer.", "本機身份檔案不匹配。請保留現有檔案并聯系維護者處理。"),
    "请先完成此台式机身份准备和笔记本身份文件导入。": ("Generate this PC’s identity and import the host’s certificate first.", "請先完成此臺式機身份準備和遊戲電腦身份檔案導入。"),
    "请先生成此台式机的身份。": ("Generate this PC’s identity first.", "請先生成此臺式機的身份。"),
    "所选文件不是 SCAPI Beta 的设备身份，请选择笔记本导出的文件。": ("Select the identity certificate exported by the game host.", "所選檔案不是 SCAPI Beta 的設備身份，請選擇遊戲電腦導出的檔案。"),
    "请选择 .pem 格式的公有身份文件。": ("Select a public certificate in .pem format.", "請選擇 .pem 格式的公有身份檔案。"),
    "目标文件已存在。请另选名称保存，避免覆盖原身份文件。": ("The file already exists. Save the certificate under a different name.", "目標檔案已存在。請另選名稱儲存，避免覆蓋原身份檔案。"),
    "找不到所选文件。请确认文件仍在原位置后重试。": ("The selected file could not be found. Check its location and retry.", "找不到所選檔案。請確認檔案仍在原位置后重試。"),
    "无法访问所选文件或目录。请换到当前 Windows 用户可以访问的位置。": ("Choose a file or folder accessible to the current Windows user.", "無法訪問所選檔案或目錄。請換到當前 Windows 用戶可以訪問的位置。"),
    "操作超时，已停止本地准备程序。请重试。": ("The local pairing helper timed out and was stopped. Try again.", "操作超時，已停止本地準備程式。請重試。"),
    "请等待当前操作完成。": ("Wait for the current operation to finish.", "請等待當前操作完成。"),
    "不支持的连接设置操作。": ("Unsupported pairing operation.", "不支持的連線設定操作。"),
    "本地身份目录无效。": ("Invalid local identity directory.", "本地身份目錄無效。"),
    "无法启动本地准备程序。请重新完整解压 SCAPI Beta。": ("Could not start the local pairing helper. Extract the full Desktop package again.", "無法啟動本地準備程式。請重新完整解壓 SCAPI Beta。"),
    "本地准备程序返回的数据过大，操作已停止。": ("The pairing helper returned too much data. The operation was stopped.", "本地準備程式返回的數據過大，操作已停止。"),
    "连接设置未完成（": ("Pairing did not complete (", "連線設定未完成（"),
    "）。请检查身份文件后重试。": ("). Check the certificate and try again.", "）。請檢查身份檔案后重試。"),
    "操作未完成，请检查选择的身份文件后重试。": ("Check the selected certificate and try again.", "操作未完成，請檢查選擇的身份檔案后重試。"),
    "本地准备程序未正常完成。请重新完整解压 SCAPI Beta 后重试。": ("The pairing helper failed. Extract the full Desktop package again.", "本地準備程式未正常完成。請重新完整解壓 SCAPI Beta 后重試。"),
    "SCAPI Beta · 连接设置": ("SCAPI · Pairing", "SCAPI Beta · 連線設定"),
    "首次使用，请按顺序将此台式机与笔记本配对。\n只传身份文件，不传私钥。": ("Pair this PC with the game host.\nExchange only the public certificates.", "首次使用，請按順序將此臺式機與遊戲電腦配對。\n只傳身份檔案，不傳私鑰。"),
    "1  生成此台式机的身份": ("1  Generate this PC’s identity", "1  生成此臺式機的身份"),
    "2  导出身份文件，交给笔记本": ("2  Export this PC’s certificate for the host", "2  導出身份檔案，交給遊戲電腦"),
    "3  导入笔记本的身份文件": ("3  Import the game host’s certificate", "3  導入遊戲電腦的身份檔案"),
    "例如 192.168.1.20": ("Example: 192.168.1.20", "例如 192.168.1.20"),
    "4  笔记本的局域网 IPv4 地址": ("4  Game host private IPv4 address", "4  遊戲電腦的局域網 IPv4 地址"),
    "端口": ("Port", "端口"),
    "原连接设置已失效，请核对身份文件和笔记本地址后重新保存。": ("The saved settings are invalid. Check the host address and certificates, then save again.", "原連線設定已失效，請核對身份檔案和遊戲電腦地址后重新儲存。"),
    "保存连接设置": ("Save connection", "儲存連線設定"),
    "1  此台式机的身份已就绪": ("1  This PC’s identity is ready", "1  此臺式機的身份已就緒"),
    "3  笔记本身份文件已导入": ("3  Game host certificate imported", "3  遊戲電腦身份檔案已導入"),
    "正在本机准备，请稍候…": ("Preparing the local identity…", "正在本機準備，請稍候…"),
    "连接设置没有保存成功，请重试。": ("Connection settings were not saved. Try again.", "連線設定沒有儲存成功，請重試。"),
    "此台式机身份已准备好。请导出身份文件并交给笔记本。": ("This PC’s identity is ready. Export its public certificate to the host.", "此臺式機身份已準備好。請導出身份檔案并交給遊戲電腦。"),
    "身份文件已导出。请在笔记本导入，然后取得笔记本的身份文件。": ("Certificate exported. Import it on the host and export the host’s own certificate.", "身份檔案已導出。請在遊戲電腦導入，然后取得遊戲電腦的身份檔案。"),
    "笔记本身份文件已导入。填写其局域网地址后保存。": ("Host certificate imported. Enter the host’s private IPv4 address and save.", "遊戲電腦身份檔案已導入。填寫其局域網地址后儲存。"),
    "导出台式机身份文件": ("Export this PC’s public certificate", "導出臺式機身份檔案"),
    "SCAPI-台式机身份.pem": ("SCAPI-desktop-certificate.pem", "SCAPI-臺式機身份.pem"),
    "身份文件 (*.pem)": ("Public certificate (*.pem)", "身份檔案 (*.pem)"),
    "选择笔记本身份文件": ("Select the host’s public certificate", "選擇遊戲電腦身份檔案"),
    "SCAPI 台式机启动失败": ("SCAPI Desktop could not start", "SCAPI 臺式機啟動失敗"),
    "运行文件不完整，请重新解压台式端。": ("Some Desktop files are missing. Extract the full package again.", "運行檔案不完整，請重新解壓臺式端。"),
    "没有找到有效的配对配置，请打开连接设置。": ("No valid pairing was found. Open connection settings.", "沒有找到有效的配對配置，請打開連線設定。"),
    "更新连接设置": ("Edit connection settings", "更新連線設定"),
    "The selected Whisper Desktop installation does not exist.": ("The selected Whisper Desktop installation does not exist.", "找不到選定的 Whisper Desktop 安裝。"),
    "The selected local speech model file does not exist.": ("The selected local speech model file does not exist.", "找不到選定的本機語音模型檔案。"),
    "Local speech recognition failed. Check the Whisper Desktop installation and model.": ("Local speech recognition failed. Check the Whisper Desktop installation and model.", "本機語音辨識失敗。請核對 Whisper Desktop 安裝和模型。"),
    "stopped": ("Stopped", "已停止"),
    "ready": ("Ready", "已就緒"),
    "running": ("Running", "執行中"),
}
