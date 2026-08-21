/**
 * 状态栏消息模式
 * 在 VS Code 底部状态栏显示最新消息和操作按钮
 */
import * as vscode from 'vscode';
import { TelegramService, ChatMessage, ChatDialog } from '../services/telegramService';

interface ChatQuickPickItem extends vscode.QuickPickItem {
    chatId: string;
    chatName: string;
}

export class StatusBarMessenger {
    private static instance: StatusBarMessenger | undefined;

    private readonly chatNameItem: vscode.StatusBarItem;
    private readonly messageItem: vscode.StatusBarItem;
    private readonly replyItem: vscode.StatusBarItem;
    private readonly hideItem: vscode.StatusBarItem;
    private readonly telegramService: TelegramService;
    private currentChatId: string | undefined;
    private currentChatName = '';
    private isHidden = false;

    private constructor(telegramService: TelegramService, context: vscode.ExtensionContext) {
        this.telegramService = telegramService;

        this.chatNameItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
        this.chatNameItem.command = 'telegram.selectChat';
        this.chatNameItem.show();

        this.messageItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 999);
        this.messageItem.command = 'telegram.showHistory';

        this.replyItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 997);
        this.replyItem.command = 'telegram.reply';
        this.replyItem.text = '$(reply)';

        this.hideItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 996);
        this.hideItem.command = 'telegram.toggleHide';
        this.hideItem.text = '$(eye)';

        context.subscriptions.push(
            this.chatNameItem,
            this.messageItem,
            this.replyItem,
            this.hideItem,
            this.telegramService.onNewMessage(() => this.updateMessageDisplay()),
        );

        this.showNotConnected();
    }

    static getInstance(telegramService: TelegramService, context: vscode.ExtensionContext): StatusBarMessenger {
        if (!StatusBarMessenger.instance) {
            StatusBarMessenger.instance = new StatusBarMessenger(telegramService, context);
        }
        return StatusBarMessenger.instance;
    }

    async showChatPicker(): Promise<{ id: string; name: string } | undefined> {
        const localDialogs = this.telegramService.getDialogs();
        const baseItems: ChatQuickPickItem[] = localDialogs.map((dialog) => ({
            label: dialog.name,
            description: dialog.unreadCount > 0 ? `${dialog.unreadCount} 条未读` : undefined,
            detail: '点击打开对话',
            chatId: dialog.id,
            chatName: dialog.name,
        }));

        const quickPick = vscode.window.createQuickPick<ChatQuickPickItem>();
        quickPick.items = baseItems;
        quickPick.title = '选择 Telegram 对话';
        quickPick.placeholder = '输入至少 2 个字符搜索对话或机器人';
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;
        quickPick.ignoreFocusOut = true;

        let searchTimeout: ReturnType<typeof setTimeout> | undefined;
        let searchSerial = 0;
        let disposed = false;
        let accepted = false;
        let selectionCancelled = false;
        let promiseSettled = false;

        return new Promise((resolve) => {
            const resolveOnce = (value: { id: string; name: string } | undefined) => {
                if (promiseSettled) return;
                promiseSettled = true;
                resolve(value);
            };

            quickPick.onDidChangeValue((value) => {
                if (accepted) return;
                searchSerial += 1;
                const serial = searchSerial;
                if (searchTimeout) clearTimeout(searchTimeout);

                const query = value.trim();
                if (query.length < 2) {
                    quickPick.items = baseItems;
                    quickPick.busy = false;
                    return;
                }

                searchTimeout = setTimeout(async () => {
                    if (disposed || serial !== searchSerial) return;
                    quickPick.busy = true;
                    const results = await this.telegramService.searchDialogs(query);
                    if (disposed || serial !== searchSerial) return;

                    const localIds = new Set(baseItems.map((item) => item.chatId));
                    const searchItems: ChatQuickPickItem[] = results
                        .filter((dialog) => !localIds.has(dialog.id))
                        .map((dialog) => ({
                            label: `$(search) ${dialog.name}`,
                            description: '搜索结果',
                            detail: '点击打开对话',
                            chatId: dialog.id,
                            chatName: dialog.name,
                        }));
                    quickPick.items = [...baseItems, ...searchItems];
                    quickPick.busy = false;
                }, 500);
            });

            quickPick.onDidAccept(async () => {
                if (accepted) return;
                const selected = quickPick.selectedItems[0];
                if (!selected) return;

                accepted = true;
                quickPick.busy = true;
                const loaded = await this.telegramService.loadMessagesForChat(selected.chatId);
                if (selectionCancelled) return;

                quickPick.busy = false;
                if (!loaded) {
                    vscode.window.showErrorMessage(`无法加载对话“${selected.chatName}”，请稍后重试。`);
                    resolveOnce(undefined);
                    quickPick.hide();
                    return;
                }

                this.currentChatId = selected.chatId;
                this.currentChatName = selected.chatName;
                this.updateChatDisplay();
                this.updateMessageDisplay();
                resolveOnce({ id: selected.chatId, name: selected.chatName });
                quickPick.hide();
            });

            quickPick.onDidHide(() => {
                disposed = true;
                if (searchTimeout) clearTimeout(searchTimeout);
                quickPick.dispose();

                if (accepted && !promiseSettled) {
                    selectionCancelled = true;
                    resolveOnce(undefined);
                } else if (!accepted) {
                    resolveOnce(undefined);
                }
            });

            quickPick.show();
        });
    }

    async showHistoryPanel(): Promise<void> {
        const chatId = this.currentChatId;
        const chatName = this.currentChatName;
        if (!chatId) {
            vscode.window.showWarningMessage('请先选择对话。');
            return;
        }

        const quickPick = vscode.window.createQuickPick();
        quickPick.title = `${chatName} · 最近消息`;
        quickPick.placeholder = '显示最近 200 条已缓存消息，可加载更早消息';
        quickPick.canSelectMany = false;

        const replyButton = { iconPath: new vscode.ThemeIcon('reply'), tooltip: '回复消息' };
        const olderButton = { iconPath: new vscode.ThemeIcon('history'), tooltip: '加载更早消息' };
        quickPick.buttons = [replyButton, olderButton];
        let loadingOlder = false;

        const updateItems = () => {
            const messages = this.telegramService.getMessages()
                .filter((message) => message.chatId === chatId)
                .sort((a, b) => a.date.getTime() - b.date.getTime());
            const uniqueMessages = messages.filter((message, index, all) =>
                index === all.findIndex((item) => item.id === message.id),
            );

            if (uniqueMessages.length === 0) {
                quickPick.items = [{ label: '$(info) 暂无消息', description: '该对话暂时没有可显示的文字或媒体消息' }];
                return;
            }

            quickPick.items = uniqueMessages.slice(-200).map((message) => {
                const time = new Intl.DateTimeFormat('zh-CN', {
                    hour: '2-digit',
                    minute: '2-digit',
                }).format(message.date);
                const sender = message.isOutgoing ? '我' : message.senderName;
                const icon = message.isOutgoing ? '$(check)' : '$(arrow-right)';
                return {
                    label: `${icon} [${time}] ${sender}`,
                    description: this.truncate(this.singleLine(message.text), 100),
                    detail: message.text,
                };
            });
        };

        updateItems();
        quickPick.onDidTriggerButton(async (button) => {
            if (button === replyButton) {
                quickPick.hide();
                await this.showReplyInput();
                return;
            }

            if (button === olderButton) {
                if (loadingOlder) return;
                loadingOlder = true;
                quickPick.busy = true;
                const loaded = await this.telegramService.loadOlderMessagesForChat(chatId);
                quickPick.busy = false;
                loadingOlder = false;
                if (!loaded) {
                    vscode.window.showErrorMessage('加载更早消息失败，请检查网络后重试。');
                    return;
                }
                updateItems();
            }
        });

        quickPick.onDidHide(() => quickPick.dispose());
        quickPick.show();
    }

    async showReplyInput(): Promise<void> {
        if (!this.currentChatId || !this.telegramService.isConnected()) {
            vscode.window.showWarningMessage('请先登录并选择对话。');
            return;
        }

        const text = await vscode.window.showInputBox({
            prompt: `回复给 ${this.currentChatName}`,
            placeHolder: '输入消息内容（最多 4096 个字符）...',
            ignoreFocusOut: true,
            validateInput: (value) => {
                const length = Array.from(value.trim()).length;
                if (!length) return '消息内容不能为空';
                return length > 4096 ? '消息不能超过 4096 个字符' : undefined;
            },
        });

        if (text === undefined) return;
        const success = await this.telegramService.sendMessage(this.currentChatId, text);
        if (success) {
            vscode.window.setStatusBarMessage('$(check) 消息已发送', 2000);
        } else {
            vscode.window.showErrorMessage('消息发送失败，请检查连接后重试。');
        }
    }

    setCurrentChat(chatId: string, chatName: string): void {
        this.currentChatId = chatId;
        this.currentChatName = chatName;
        this.updateChatDisplay();
        this.updateMessageDisplay();
    }

    showNotConnected(): void {
        this.chatNameItem.text = '$(comment-discussion) 点击登录';
        this.chatNameItem.tooltip = '登录 Telegram';
        this.messageItem.text = '';
        this.messageItem.tooltip = undefined;
        this.chatNameItem.show();
        this.messageItem.hide();
        this.replyItem.hide();
        this.hideItem.hide();
    }

    showSelectChat(): void {
        this.chatNameItem.text = '$(comment-discussion) 选择对话';
        this.chatNameItem.tooltip = '点击选择 Telegram 对话';
        this.messageItem.text = '← 点击选择对话';
        this.messageItem.tooltip = '点击对话名称选择聊天';
        this.chatNameItem.show();
        this.messageItem.show();
        this.replyItem.hide();
        this.hideItem.hide();
    }

    reset(): void {
        this.currentChatId = undefined;
        this.currentChatName = '';
        this.isHidden = false;
        this.hideItem.text = '$(eye)';
        this.hideItem.tooltip = '隐藏消息内容';
        this.showNotConnected();
    }

    toggleHide(): void {
        this.isHidden = !this.isHidden;
        this.hideItem.text = this.isHidden ? '$(eye-closed)' : '$(eye)';
        this.hideItem.tooltip = this.isHidden ? '显示消息内容' : '隐藏消息内容';
        this.updateMessageDisplay();
    }

    private updateChatDisplay(): void {
        if (this.currentChatName) {
            const unread = this.telegramService.getUnreadCount();
            const badge = unread > 0 ? `（${unread} 条未读）` : '';
            this.chatNameItem.text = `$(comment-discussion) ${this.truncate(this.currentChatName, 14)}${badge}`;
            this.chatNameItem.tooltip = `${this.currentChatName} · 点击切换对话`;
        } else {
            this.chatNameItem.text = '$(comment-discussion) 选择对话';
            this.chatNameItem.tooltip = '点击选择 Telegram 对话';
        }
        this.updateActionVisibility();
    }

    private updateMessageDisplay(): void {
        if (!this.currentChatId) {
            this.showSelectChat();
            return;
        }

        this.updateActionVisibility();
        if (this.isHidden) {
            this.messageItem.text = '$(eye-closed) 消息已隐藏';
            this.messageItem.tooltip = '点击眼睛图标显示消息内容';
            this.updateChatDisplay();
            return;
        }

        const messages = this.telegramService.getMessages()
            .filter((message) => message.chatId === this.currentChatId)
            .sort((a, b) => b.date.getTime() - a.date.getTime());
        const uniqueMessages = messages.filter((message, index, all) =>
            index === all.findIndex((item) => item.id === message.id),
        );

        if (uniqueMessages.length === 0) {
            this.messageItem.text = '$(info) 暂无消息';
            this.messageItem.tooltip = '该对话暂无可显示消息';
        } else {
            const latest = uniqueMessages[0];
            const sender = latest.isOutgoing ? '我' : latest.senderName;
            const preview = this.truncate(this.singleLine(latest.text), 36);
            const icon = latest.isOutgoing ? '$(check)' : '$(arrow-right)';
            this.messageItem.text = `${icon} ${sender}: ${preview}`;

            const recentMessages = uniqueMessages
                .slice(0, 5)
                .reverse()
                .map((message) => `${message.isOutgoing ? '我' : message.senderName}: ${message.text}`)
                .join('\n');
            this.messageItem.tooltip = `${recentMessages}\n\n点击查看消息历史`;
        }

        this.updateChatDisplay();
    }

    private updateActionVisibility(): void {
        const canInteract = this.telegramService.isConnected() && !!this.currentChatId;
        if (canInteract) {
            this.messageItem.show();
            this.replyItem.show();
            this.hideItem.show();
        } else if (this.telegramService.isConnected()) {
            this.messageItem.show();
            this.replyItem.hide();
            this.hideItem.hide();
        } else {
            this.messageItem.hide();
            this.replyItem.hide();
            this.hideItem.hide();
        }
    }

    private truncate(text: string, maxLen: number): string {
        const characters = Array.from(text);
        return characters.length <= maxLen ? text : `${characters.slice(0, maxLen).join('')}...`;
    }

    private singleLine(text: string): string {
        return text.replace(/\s+/g, ' ').trim();
    }

    init(): void {
        if (!this.telegramService.isConnected()) {
            this.showNotConnected();
            return;
        }
        if (!this.currentChatId) {
            this.showSelectChat();
            return;
        }
        this.updateChatDisplay();
        this.updateMessageDisplay();
    }

    dispose(): void {
        this.chatNameItem.dispose();
        this.messageItem.dispose();
        this.replyItem.dispose();
        this.hideItem.dispose();
        StatusBarMessenger.instance = undefined;
    }
}
