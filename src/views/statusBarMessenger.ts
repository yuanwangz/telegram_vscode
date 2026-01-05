/**
 * 状态栏消息模式
 * 在VSCode底部状态栏显示最新消息和操作按钮
 */
import * as vscode from 'vscode';
import { TelegramService, ChatMessage, ChatDialog } from '../services/telegramService';

export class StatusBarMessenger {
    private static instance: StatusBarMessenger | undefined;

    // 状态栏项
    private chatNameItem: vscode.StatusBarItem;      // 当前对话名
    private messageItem: vscode.StatusBarItem;        // 最新消息
    private replyItem: vscode.StatusBarItem;          // 回复按钮
    private hideItem: vscode.StatusBarItem;           // 隐藏按钮

    private telegramService: TelegramService;
    private currentChatId: string | undefined;
    private currentChatName: string = '';
    private isHidden: boolean = false;                // 是否隐藏消息内容

    private constructor(telegramService: TelegramService, context: vscode.ExtensionContext) {
        this.telegramService = telegramService;

        // 创建状态栏项（从左到右排列）
        // 对话选择器
        this.chatNameItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            1000
        );
        this.chatNameItem.command = 'telegram.selectChat';
        this.chatNameItem.tooltip = '点击切换对话';
        this.chatNameItem.text = '$(comment-discussion) 点击登录';
        this.chatNameItem.show();

        // 最新消息显示
        this.messageItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            999
        );
        this.messageItem.command = 'telegram.showHistory';
        this.messageItem.tooltip = '点击查看完整历史';
        this.messageItem.text = '';
        this.messageItem.show();

        // 回复按钮
        this.replyItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            997
        );
        this.replyItem.command = 'telegram.reply';
        this.replyItem.tooltip = '发送消息';
        this.replyItem.text = '$(reply)';
        this.replyItem.show();

        // 隐藏按钮
        this.hideItem = vscode.window.createStatusBarItem(
            vscode.StatusBarAlignment.Left,
            996
        );
        this.hideItem.command = 'telegram.toggleHide';
        this.hideItem.tooltip = '隐藏/显示消息内容';
        this.hideItem.text = '$(eye)';
        this.hideItem.show();

        // 监听新消息
        this.telegramService.onNewMessage(() => {
            this.updateMessageDisplay();
        });

        // 添加到订阅
        context.subscriptions.push(
            this.chatNameItem,
            this.messageItem,
            this.replyItem,
            this.hideItem
        );
    }

    /**
     * 获取或创建实例
     */
    static getInstance(telegramService: TelegramService, context: vscode.ExtensionContext): StatusBarMessenger {
        if (!StatusBarMessenger.instance) {
            StatusBarMessenger.instance = new StatusBarMessenger(telegramService, context);
        }
        return StatusBarMessenger.instance;
    }

    /**
     * 显示对话选择器 (公共方法)
     */
    async showChatPicker(): Promise<void> {
        const localDialogs = this.telegramService.getDialogs();

        const items = localDialogs.map(d => ({
            label: d.name,
            description: d.unreadCount > 0 ? `${d.unreadCount} 未读` : '',
            detail: `ID: ${d.id}`,
            chatId: d.id,
        }));

        // 使用带搜索的 QuickPick
        const quickPick = vscode.window.createQuickPick();
        quickPick.items = items;
        quickPick.placeholder = '输入关键词搜索对话（支持搜索机器人）...';
        quickPick.matchOnDescription = true;
        quickPick.matchOnDetail = true;

        // 全局搜索
        let searchTimeout: NodeJS.Timeout | undefined;
        quickPick.onDidChangeValue(async (value) => {
            if (searchTimeout) clearTimeout(searchTimeout);

            if (value.length >= 2) {
                searchTimeout = setTimeout(async () => {
                    quickPick.busy = true;
                    const searchResults = await this.telegramService.searchDialogs(value);

                    const allItems = [
                        ...items,
                        ...searchResults
                            .filter(d => !items.some(i => i.chatId === d.id))
                            .map(d => ({
                                label: `🔍 ${d.name}`,
                                description: '搜索结果',
                                detail: `ID: ${d.id}`,
                                chatId: d.id,
                            }))
                    ];
                    quickPick.items = allItems;
                    quickPick.busy = false;
                }, 500);
            }
        });

        quickPick.onDidAccept(async () => {
            const selected = quickPick.selectedItems[0] as any;
            if (selected) {
                this.currentChatId = selected.chatId;
                this.currentChatName = selected.label.replace('🔍 ', '');
                this.telegramService.markAsRead(selected.chatId);

                // 按需加载该对话的消息
                await this.telegramService.loadMessagesForChat(selected.chatId);

                this.updateChatDisplay();
                this.updateMessageDisplay();
            }
            quickPick.hide();
        });

        quickPick.onDidHide(() => {
            quickPick.dispose();
            if (searchTimeout) clearTimeout(searchTimeout);
        });

        quickPick.show();
    }

    /**
     * 显示历史消息面板 (公共方法)
     */
    async showHistoryPanel(): Promise<void> {
        if (!this.currentChatId) {
            vscode.window.showWarningMessage('请先选择对话');
            return;
        }

        const messages = this.telegramService.getMessages()
            .filter(m => m.chatId === this.currentChatId)
            .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime());

        // 根据ID去重
        const uniqueMessages = messages.filter((msg, index, self) =>
            index === self.findIndex(m => m.id === msg.id)
        ).slice(-30);

        // 使用 QuickPick 展示历史
        const items = uniqueMessages.map(msg => {
            const time = new Date(msg.date).toLocaleTimeString('zh-CN', {
                hour: '2-digit',
                minute: '2-digit'
            });
            const sender = msg.isOutgoing ? '我' : msg.senderName;
            const icon = msg.isOutgoing ? '$(​check)' : '$(​arrow-right)';

            return {
                label: `${icon} [${time}] ${sender}`,
                description: msg.text,
            };
        });

        const quickPick = vscode.window.createQuickPick();
        quickPick.items = items;
        quickPick.title = `${this.currentChatName} - 消息历史`;
        quickPick.placeholder = '消息历史（只读），按 Escape 关闭';
        quickPick.canSelectMany = false;

        // 添加回复按钮
        quickPick.buttons = [
            {
                iconPath: new vscode.ThemeIcon('reply'),
                tooltip: '回复消息',
            }
        ];

        quickPick.onDidTriggerButton((btn) => {
            quickPick.hide();
            this.showReplyInput();
        });

        quickPick.onDidHide(() => quickPick.dispose());
        quickPick.show();
    }

    /**
     * 显示回复输入框 (公共方法)
     */
    async showReplyInput(): Promise<void> {
        if (!this.currentChatId) {
            vscode.window.showWarningMessage('请先选择对话');
            return;
        }

        const text = await vscode.window.showInputBox({
            prompt: `回复给 ${this.currentChatName}`,
            placeHolder: '输入消息内容...',
        });

        if (text && text.trim()) {
            const success = await this.telegramService.sendMessage(this.currentChatId, text.trim());
            if (success) {
                vscode.window.setStatusBarMessage('$(check) 消息已发送', 2000);
            } else {
                vscode.window.showErrorMessage('发送失败');
            }
        }
    }

    /**
     * 设置当前对话 (公共方法)
     */
    setCurrentChat(chatId: string, chatName: string): void {
        this.currentChatId = chatId;
        this.currentChatName = chatName;
        this.updateChatDisplay();
        this.updateMessageDisplay();
    }

    /**
     * 获取当前对话信息 (公共方法)
     */
    getCurrentChat(): { id: string; name: string } | undefined {
        if (this.currentChatId && this.currentChatName) {
            return { id: this.currentChatId, name: this.currentChatName };
        }
        return undefined;
    }

    /**
     * 显示未连接状态
     */
    showNotConnected(): void {
        this.chatNameItem.text = '$(comment-discussion) 点击登录';
        this.messageItem.text = '';
    }

    /**
     * 显示已连接但未选择对话状态
     */
    showSelectChat(): void {
        this.chatNameItem.text = '$(comment-discussion) 选择对话';
        this.messageItem.text = '← 点击选择对话';
    }

    /**
     * 重置状态
     */
    reset(): void {
        this.currentChatId = undefined;
        this.currentChatName = '';
        this.showNotConnected();
    }

    /**
     * 切换隐藏/显示消息内容
     */
    toggleHide(): void {
        this.isHidden = !this.isHidden;
        this.hideItem.text = this.isHidden ? '$(eye-closed)' : '$(eye)';
        this.hideItem.tooltip = this.isHidden ? '显示消息内容' : '隐藏消息内容';
        this.updateMessageDisplay();
    }

    /**
     * 更新对话名显示
     */
    private updateChatDisplay(): void {
        if (this.currentChatName) {
            const unread = this.telegramService.getUnreadCount();
            const badge = unread > 0 ? ` (${unread})` : '';
            this.chatNameItem.text = `$(comment-discussion) ${this.truncate(this.currentChatName, 10)}${badge}`;
        } else {
            this.chatNameItem.text = '$(comment-discussion) 选择对话';
        }
    }

    /**
     * 更新消息显示
     */
    private updateMessageDisplay(): void {
        if (!this.currentChatId) {
            this.messageItem.text = '← 点击选择对话';
            return;
        }

        // 隐藏模式只显示提示
        if (this.isHidden) {
            this.messageItem.text = '$(eye-closed) 消息已隐藏';
            this.messageItem.tooltip = '点击眼睛图标显示消息';
            return;
        }

        const messages = this.telegramService.getMessages()
            .filter(m => m.chatId === this.currentChatId)
            .sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

        // 去重
        const uniqueMessages = messages.filter((msg, index, self) =>
            index === self.findIndex(m => m.id === msg.id)
        );

        if (uniqueMessages.length > 0) {
            const latest = uniqueMessages[0];
            const sender = latest.isOutgoing ? '我' : latest.senderName;
            const preview = this.truncate(latest.text, 30);
            const icon = latest.isOutgoing ? '$(check)' : '$(arrow-right)';

            this.messageItem.text = `${icon} ${sender}: ${preview}`;

            // 合并最近的连续消息（最多5条）显示在tooltip
            const recentMessages = uniqueMessages
                .slice(0, 5)
                .reverse()
                .map(m => {
                    const s = m.isOutgoing ? '我' : m.senderName;
                    return `${s}: ${m.text}`;
                })
                .join('\n');

            this.messageItem.tooltip = `${recentMessages}\n\n点击查看完整历史`;
        } else {
            this.messageItem.text = '$(info) 暂无消息';
        }

        // 同时更新对话显示（可能有新未读）
        this.updateChatDisplay();
    }

    /**
     * 截断文本
     */
    private truncate(text: string, maxLen: number): string {
        if (text.length <= maxLen) return text;
        return text.slice(0, maxLen) + '...';
    }

    /**
     * 初始化显示
     */
    init(): void {
        this.updateChatDisplay();
        this.updateMessageDisplay();
    }

    /**
     * 销毁
     */
    dispose(): void {
        this.chatNameItem.dispose();
        this.messageItem.dispose();
        this.replyItem.dispose();
        StatusBarMessenger.instance = undefined;
    }
}
