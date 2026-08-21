/**
 * Telegram 摸鱼插件 - 入口文件
 * 状态栏模式：在底部显示最新消息
 */
import * as vscode from 'vscode';
import { TelegramService } from './services/telegramService';
import { StatusBarMessenger } from './views/statusBarMessenger';

let telegramService: TelegramService | undefined;
let statusBarMessenger: StatusBarMessenger | undefined;

const LAST_CHAT_ID_KEY = 'telegram-last-chat-id';
const LAST_CHAT_NAME_KEY = 'telegram-last-chat-name';

let outputChannel: vscode.OutputChannel;

function formatTimestamp(date: Date = new Date()): string {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hourCycle: 'h23',
    }).formatToParts(date);
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}:${values.second}`;
}

function formatError(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function log(message: string): void {
    const msg = `[${formatTimestamp()}] ${message}`;
    outputChannel?.appendLine(msg);
}

export function activate(context: vscode.ExtensionContext): void {
    outputChannel = vscode.window.createOutputChannel('Telegram');
    context.subscriptions.push(outputChannel);
    log('=== Telegram Messenger 插件激活 ===');

    telegramService = new TelegramService(context);
    statusBarMessenger = StatusBarMessenger.getInstance(telegramService, context);

    const loginCommand = vscode.commands.registerCommand('telegram.login', async () => {
        if (!telegramService) return;
        if (telegramService.isConnected()) {
            vscode.window.showInformationMessage('Telegram 已经连接。');
            return;
        }

        try {
            await telegramService.login();
            if (!telegramService.isConnected()) return;
            vscode.window.showInformationMessage('Telegram 已连接');
            await restoreLastChat(context);
        } catch (error) {
            vscode.window.showErrorMessage(`连接失败：${formatError(error)}`);
        }
    });

    const logoutCommand = vscode.commands.registerCommand('telegram.logout', async () => {
        if (!telegramService) return;

        try {
            await telegramService.logout();
            statusBarMessenger?.reset();
            vscode.window.showInformationMessage('Telegram 已断开');
        } catch (error) {
            vscode.window.showErrorMessage(`退出登录失败：${formatError(error)}`);
        }
    });

    const openPanelCommand = vscode.commands.registerCommand('telegram.openPanel', async () => {
        if (!telegramService?.isConnected()) {
            try {
                await telegramService?.login();
                if (!telegramService?.isConnected()) return;
                await restoreLastChat(context);
            } catch (error) {
                vscode.window.showWarningMessage(`无法连接 Telegram：${formatError(error)}`);
                return;
            }
        }
        await vscode.commands.executeCommand('telegram.selectChat');
    });

    const selectChatCommand = vscode.commands.registerCommand('telegram.selectChat', async () => {
        if (!telegramService?.isConnected()) {
            try {
                await telegramService?.login();
                if (!telegramService?.isConnected()) return;
                await restoreLastChat(context);
                statusBarMessenger?.init();
            } catch (error) {
                vscode.window.showErrorMessage(`登录失败：${formatError(error)}`);
                return;
            }
        }

        const chatInfo = await statusBarMessenger?.showChatPicker();
        if (chatInfo) {
            await context.globalState.update(LAST_CHAT_ID_KEY, chatInfo.id);
            await context.globalState.update(LAST_CHAT_NAME_KEY, chatInfo.name);
        }
    });

    const showHistoryCommand = vscode.commands.registerCommand('telegram.showHistory', async () => {
        if (!telegramService?.isConnected()) {
            vscode.window.showWarningMessage('请先登录 Telegram。');
            return;
        }
        await statusBarMessenger?.showHistoryPanel();
    });

    const replyCommand = vscode.commands.registerCommand('telegram.reply', async () => {
        if (!telegramService?.isConnected()) {
            vscode.window.showWarningMessage('请先登录 Telegram。');
            return;
        }
        await statusBarMessenger?.showReplyInput();
    });

    const toggleHideCommand = vscode.commands.registerCommand('telegram.toggleHide', () => {
        if (!telegramService?.isConnected()) {
            vscode.window.showWarningMessage('请先登录 Telegram。');
            return;
        }
        statusBarMessenger?.toggleHide();
    });

    context.subscriptions.push(
        loginCommand,
        logoutCommand,
        openPanelCommand,
        selectChatCommand,
        showHistoryCommand,
        replyCommand,
        toggleHideCommand,
    );

    void autoReconnect(context);
}

async function autoReconnect(context: vscode.ExtensionContext): Promise<void> {
    log('开始自动重连检查...');

    if (!telegramService) {
        log('错误：telegramService 未初始化');
        return;
    }

    try {
        const savedSession = await context.secrets.get('telegram-session');
        log(`保存的 session 存在: ${!!savedSession}`);

        if (!savedSession) {
            statusBarMessenger?.showNotConnected();
            return;
        }

        await telegramService.login(true);
        if (!telegramService.isConnected()) {
            log('自动重连失败：未连接');
            statusBarMessenger?.showNotConnected();
            return;
        }

        log('自动重连成功');
        await restoreLastChat(context);
        statusBarMessenger?.init();
    } catch (error) {
        log(`自动重连错误: ${formatError(error)}`);
        statusBarMessenger?.showNotConnected();
    }
}

async function restoreLastChat(context: vscode.ExtensionContext): Promise<void> {
    if (!telegramService) return;

    const lastChatId = context.globalState.get<string>(LAST_CHAT_ID_KEY);
    const lastChatName = context.globalState.get<string>(LAST_CHAT_NAME_KEY);
    log(`恢复上次对话: ID=${lastChatId}, Name=${lastChatName}`);

    if (!lastChatId || !lastChatName) {
        statusBarMessenger?.showSelectChat();
        return;
    }

    const loaded = await telegramService.loadMessagesForChat(lastChatId);
    if (!loaded) {
        await context.globalState.update(LAST_CHAT_ID_KEY, undefined);
        await context.globalState.update(LAST_CHAT_NAME_KEY, undefined);
        statusBarMessenger?.showSelectChat();
        log(`上次对话 ${lastChatName} 已无法恢复`);
        return;
    }

    statusBarMessenger?.setCurrentChat(lastChatId, lastChatName);
}

export async function deactivate(): Promise<void> {
    if (telegramService) await telegramService.dispose();
    statusBarMessenger?.dispose();
}
