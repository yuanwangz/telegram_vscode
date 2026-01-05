/**
 * Telegram 摸鱼插件 - 入口文件
 * 状态栏模式：在底部显示最新消息
 */
import * as vscode from 'vscode';
import { TelegramService } from './services/telegramService';
import { StatusBarMessenger } from './views/statusBarMessenger';

// 全局服务实例
let telegramService: TelegramService | undefined;
let statusBarMessenger: StatusBarMessenger | undefined;

// 存储键名
const LAST_CHAT_ID_KEY = 'telegram-last-chat-id';
const LAST_CHAT_NAME_KEY = 'telegram-last-chat-name';

// 日志输出通道
let outputChannel: vscode.OutputChannel;

function log(message: string): void {
    const timestamp = new Date().toLocaleTimeString();
    const msg = `[${timestamp}] ${message}`;
    console.log(msg);
    outputChannel?.appendLine(msg);
}

/**
 * 插件激活入口
 */
export function activate(context: vscode.ExtensionContext) {
    // 创建日志输出通道
    outputChannel = vscode.window.createOutputChannel('Telegram');

    log('=== Telegram Messenger 插件激活 ===');

    // 初始化 Telegram 服务
    telegramService = new TelegramService(context);

    // 创建状态栏（始终显示，不管是否登录）
    statusBarMessenger = StatusBarMessenger.getInstance(telegramService, context);

    // 注册登录命令
    const loginCommand = vscode.commands.registerCommand('telegram.login', async () => {
        if (!telegramService) return;

        try {
            await telegramService.login();
            vscode.window.showInformationMessage('Telegram 已连接');

            // 登录成功后恢复上次对话
            await restoreLastChat(context);
        } catch (error) {
            vscode.window.showErrorMessage(`连接失败: ${error}`);
        }
    });

    // 注册退出登录命令
    const logoutCommand = vscode.commands.registerCommand('telegram.logout', async () => {
        if (!telegramService) return;

        await telegramService.logout();
        statusBarMessenger?.reset();
        vscode.window.showInformationMessage('Telegram 已断开');
    });

    // 注册打开面板/选择对话命令
    const openPanelCommand = vscode.commands.registerCommand('telegram.openPanel', async () => {
        if (!telegramService?.isConnected()) {
            // 尝试自动连接
            try {
                await telegramService?.login();
                await restoreLastChat(context);
            } catch {
                vscode.window.showWarningMessage('请先执行 Telegram: 登录');
                return;
            }
        }
        await vscode.commands.executeCommand('telegram.selectChat');
    });

    // 注册选择对话命令
    const selectChatCmd = vscode.commands.registerCommand('telegram.selectChat', async () => {
        // 未登录时自动执行登录
        if (!telegramService?.isConnected()) {
            try {
                await telegramService?.login();
                if (!telegramService?.isConnected()) {
                    return; // 登录取消或失败
                }
                await restoreLastChat(context);
                statusBarMessenger?.init();
            } catch (error) {
                console.log('Login failed:', error);
                return;
            }
        }
        await statusBarMessenger?.showChatPicker();
        // 保存选中的对话
        const chatInfo = statusBarMessenger?.getCurrentChat();
        if (chatInfo) {
            await context.globalState.update(LAST_CHAT_ID_KEY, chatInfo.id);
            await context.globalState.update(LAST_CHAT_NAME_KEY, chatInfo.name);
        }
    });

    // 注册查看历史命令
    const showHistoryCmd = vscode.commands.registerCommand('telegram.showHistory', async () => {
        if (!telegramService?.isConnected()) {
            vscode.window.showWarningMessage('请先登录');
            return;
        }
        await statusBarMessenger?.showHistoryPanel();
    });

    // 注册回复消息命令
    const replyCmd = vscode.commands.registerCommand('telegram.reply', async () => {
        if (!telegramService?.isConnected()) {
            vscode.window.showWarningMessage('请先登录');
            return;
        }
        await statusBarMessenger?.showReplyInput();
    });

    // 注册隐藏切换命令
    const toggleHideCmd = vscode.commands.registerCommand('telegram.toggleHide', () => {
        statusBarMessenger?.toggleHide();
    });

    context.subscriptions.push(
        loginCommand,
        logoutCommand,
        openPanelCommand,
        selectChatCmd,
        showHistoryCmd,
        replyCmd,
        toggleHideCmd
    );

    // 自动恢复登录状态
    autoReconnect(context);
}

/**
 * 尝试自动重连
 */
async function autoReconnect(context: vscode.ExtensionContext) {
    log('开始自动重连检查...');

    if (!telegramService) {
        log('错误: telegramService 未初始化');
        return;
    }

    try {
        // 检查是否有保存的 session
        const savedSession = await context.secrets.get('telegram-session');
        log(`保存的session存在: ${!!savedSession}`);

        if (savedSession) {
            log('尝试静默登录...');
            await telegramService.login(true);  // 静默模式

            if (telegramService.isConnected()) {
                log('自动重连成功!');
                // 恢复上次对话
                await restoreLastChat(context);
                // 刷新状态栏
                statusBarMessenger?.init();
            } else {
                log('自动重连失败: 未连接');
                statusBarMessenger?.showNotConnected();
            }
        } else {
            log('无保存session,显示登录按钮');
            statusBarMessenger?.showNotConnected();
        }
    } catch (error) {
        log(`自动重连错误: ${error}`);
        statusBarMessenger?.showNotConnected();
    }
}

/**
 * 恢复上次选中的对话
 */
async function restoreLastChat(context: vscode.ExtensionContext) {
    const lastChatId = context.globalState.get<string>(LAST_CHAT_ID_KEY);
    const lastChatName = context.globalState.get<string>(LAST_CHAT_NAME_KEY);

    log(`恢复上次对话: ID=${lastChatId}, Name=${lastChatName}`);

    if (lastChatId && lastChatName) {
        log(`找到上次对话: ${lastChatName}`);

        // 先设置当前对话
        statusBarMessenger?.setCurrentChat(lastChatId, lastChatName);

        // 然后加载该对话的消息
        await telegramService?.loadMessagesForChat(lastChatId);

        // 刷新显示
        statusBarMessenger?.init();
    } else {
        log('未找到上次对话，显示选择提示');
        statusBarMessenger?.showSelectChat();
    }
}

/**
 * 插件停用
 */
export function deactivate() {
    if (telegramService) {
        telegramService.disconnect();
    }
    if (statusBarMessenger) {
        statusBarMessenger.dispose();
    }
}
