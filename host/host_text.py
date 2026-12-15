"""Host window text. Entries map Simplified Chinese to English and Traditional Chinese."""


HOST_TEXT = {
    'SCAPI 游戏电脑宿主': ('SCAPI Host', 'SCAPI 遊戲電腦主機'),
    'SCAPI 游戏电脑宿主启动失败': ('SCAPI Host could not start', 'SCAPI 遊戲電腦主機啟動失敗'),
    '无法导入 PySide6：{error}': (
        'Could not load the Host interface (PySide6). {error}',
        '無法載入主機介面（PySide6）。{error}'),
    '界面语言': ('Language', '介面語言'),
    '无法保存语言设置。当前窗口仍会使用所选语言。': (
        'Could not save the language setting. This window will keep using the selected language.',
        '無法儲存語言設定。目前視窗仍會使用所選語言。'),
    '选择文件…': ('Choose file…', '選擇檔案…'),
    '选择文件夹…': ('Choose folder…', '選擇資料夾…'),
    '公开 API 根文件夹': ('Public API root folder', '公開 API 根資料夾'),
    '双机配对…': ('Pair computers…', '雙機配對…'),
    '启动后台': ('Start Host service', '啟動背景服務'),
    '停止后台': ('Stop Host service', '停止背景服務'),
    '关闭窗口': ('Close window', '關閉視窗'),
    '启动后台后等待台式机连接。': (
        'Start the Host service to accept a connection from Desktop.',
        '啟動背景服務後，等待操作電腦連線。'),
    '与已知 1.05 程序特征匹配': (
        'Matches the known StarCraft 1.05 executable.',
        '符合已知的 1.05 版程式特徵'),
    '无法自动确认版本': ('Could not verify the version automatically.', '無法自動確認版本'),
    '选择 StarCraft.exe': ('Choose StarCraft.exe', '選擇 StarCraft.exe'),
    '可执行文件 (*.exe)': ('Executable files (*.exe)', '可執行檔 (*.exe)'),
    '选择公开 API 根文件夹': ('Choose the public API root folder', '選擇公開 API 根資料夾'),
    '请选择名为 StarCraft.exe 的游戏程序。': (
        'Select the game executable named StarCraft.exe.',
        '請選擇名為 StarCraft.exe 的遊戲程式。'),
    '保存路径设置失败，请检查本地用户目录的访问权限。': (
        'Could not save the paths. Check write access to your local user folder.',
        '無法儲存路徑設定，請檢查本機使用者資料夾的存取權限。'),
    '双机配对已保存。': ('Pairing saved.', '雙機配對已儲存。'),
    '请先选择 StarCraft.exe 和公开 API 根文件夹。': (
        'Choose StarCraft.exe and the public API root folder first.',
        '請先選擇 StarCraft.exe 和公開 API 根資料夾。'),
    '请先在「双机配对」中完成身份交换并保存连接设置。': (
        'Open “Pair computers” to exchange identities and save the connection settings first.',
        '請先在「雙機配對」中完成身分交換並儲存連線設定。'),
    '未找到用于后台游戏会话的 Python 解释器。': (
        'No Python interpreter was found for the game session.',
        '找不到遊戲工作階段所需的 Python 直譯器。'),
    '未启动': ('Stopped', '未啟動'),
    '启动中': ('Starting', '啟動中'),
    '等待台式机连接': ('Waiting for Desktop', '等待操作電腦連線'),
    '已连接': ('Connected', '已連線'),
    '收尾中': ('Cleaning up', '收尾中'),
    '失败': ('Failed', '失敗'),
    '正在启动宿主后台。': ('Starting the Host service.', '正在啟動主機背景服務。'),
    '后台状态：{status}': ('Host service status: {status}', '背景服務狀態：{status}'),
    '等待操作电脑连接 {address}:{port}。': (
        'Waiting for Desktop to connect to {address}:{port}.',
        '等待操作電腦連線至 {address}:{port}。'),
    '等待操作电脑连接。': ('Waiting for Desktop to connect.', '等待操作電腦連線。'),
    '台式机已连接。': ('Desktop is connected.', '操作電腦已連線。'),
    '等待后台完成安全收尾。': (
        'Waiting for the Host service to finish cleanup.',
        '正在等待背景服務完成安全收尾。'),
    '后台无法完成操作，请检查本机配置。': (
        'The Host service could not complete the operation. Check the local settings.',
        '背景服務無法完成操作，請檢查本機設定。'),
    '后台收尾超时，正在强制结束进程。': (
        'Cleanup timed out. Forcing the Host service to exit.',
        '背景服務收尾逾時，正在強制結束程序。'),
    '无法发送强制结束请求，等待后台退出。': (
        'Could not send the termination request. Waiting for the Host service to exit.',
        '無法送出強制結束要求，正在等待背景服務結束。'),
    '后台进程未响应强制结束，已关闭窗口。': (
        'The Host service did not respond to forced termination. The window has closed.',
        '背景程序未回應強制結束要求，視窗已關閉。'),
    '无法启动 Node.js；请检查安装或指定 --node。': (
        'Could not start Node.js. Check the installation or specify --node.',
        '無法啟動 Node.js，請檢查安裝或指定 --node。'),
    '无法启动 Node.js。': ('Could not start Node.js.', '無法啟動 Node.js。'),
    '后台已退出；请检查本机配置及是否已有宿主占用端口，然后重试。': (
        'The Host service exited. Check the settings and whether another Host is using the port, then try again.',
        '背景服務已結束。請檢查本機設定以及是否已有主機占用連接埠，然後重試。'),
    '后台已退出，可检查后重试。': (
        'The Host service exited. Check the settings and try again.',
        '背景服務已結束，請檢查後重試。'),
    '后台已停止。': ('The Host service has stopped.', '背景服務已停止。'),
    '端口已被占用，可能已有宿主运行；请检查后重试。': (
        'The port is in use. Check whether another Host is running and try again.',
        '連接埠已被占用，可能已有主機執行中。請檢查後重試。'),
    '找不到 Node.js，请检查本机安装或指定 --node。': (
        'Node.js was not found. Check the local installation or specify --node.',
        '找不到 Node.js，請檢查本機安裝或指定 --node。'),
    '宿主配置文件不存在，请检查配置路径。': (
        'Host configuration file not found. Check the configuration path.',
        '找不到主機設定檔，請檢查設定檔路徑。'),
    '后台启动失败，请检查本机配置。': (
        'The Host service failed to start. Check the local settings.',
        '背景服務啟動失敗，請檢查本機設定。'),
    '监听服务不可用，请检查网络和端口。': (
        'The listener is unavailable. Check the network and port.',
        '監聽服務無法使用，請檢查網路和連接埠。'),
    '后台收尾未确认，请检查后台状态。': (
        'Cleanup could not be confirmed. Check the Host service status.',
        '無法確認背景服務是否已完成收尾，請檢查服務狀態。'),
    '后台收尾超时，请检查后台状态。': (
        'Cleanup timed out. Check the Host service status.',
        '背景服務收尾逾時，請檢查服務狀態。'),
    '无法读取游戏与公开 API 路径设置，请重新选择。': (
        'Could not read the game and public API paths. Select them again.',
        '無法讀取遊戲與公開 API 路徑設定，請重新選擇。'),
    '公开 API 路径无效，请选择包含 scapi 与 tools 的公开 API 根文件夹。': (
        'Invalid public API path. Choose the root folder containing scapi and tools.',
        '公開 API 路徑無效，請選擇包含 scapi 與 tools 的公開 API 根資料夾。'),
    '找不到所选的 StarCraft.exe，请重新选择。': (
        'The selected StarCraft.exe could not be found. Select it again.',
        '找不到所選的 StarCraft.exe，請重新選擇。'),
    '请选择 StarCraft.exe 和公开 API 根文件夹。': (
        'Choose StarCraft.exe and the public API root folder.',
        '請選擇 StarCraft.exe 和公開 API 根資料夾。'),
    '游戏资料目录不能位于公开 API 根文件夹中。': (
        'The game data folder must be outside the public API root folder.',
        '遊戲資料目錄不能位於公開 API 根資料夾內。'),
}
