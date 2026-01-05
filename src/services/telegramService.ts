/**
 * Telegram 服务层
 * 封装 GramJS 客户端，处理登录、消息收发
 */
import * as vscode from 'vscode';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { NewMessage, NewMessageEvent } from 'telegram/events';

// 消息数据结构
export interface ChatMessage {
    id: number;
    chatId: string;
    chatName: string;
    senderId: string;
    senderName: string;
    text: string;
    date: Date;
    isOutgoing: boolean;
    unread: boolean;
}

// 对话数据结构
export interface ChatDialog {
    id: string;
    name: string;
    unreadCount: number;
    lastMessage?: ChatMessage;
}

export class TelegramService {
    private client: TelegramClient | undefined;
    private context: vscode.ExtensionContext;
    private connected: boolean = false;
    private messages: ChatMessage[] = [];
    private dialogs: Map<string, ChatDialog> = new Map();
    private messageListeners: (() => void)[] = [];
    private outputChannel: vscode.OutputChannel;

    constructor(context: vscode.ExtensionContext) {
        this.context = context;
        this.outputChannel = vscode.window.createOutputChannel('Telegram Service');
    }

    /**
     * 日志输出
     */
    private log(message: string): void {
        const timestamp = new Date().toLocaleTimeString();
        const msg = `[${timestamp}] [Service] ${message}`;
        console.log(msg);
        this.outputChannel.appendLine(msg);
    }

    /**
     * 获取 API 凭证
     */
    private getCredentials(silent: boolean = false): { apiId: number; apiHash: string } | null {
        const config = vscode.workspace.getConfiguration('telegram');
        const apiId = config.get<string>('apiId');
        const apiHash = config.get<string>('apiHash');

        if (!apiId || !apiHash) {
            if (!silent) {
                vscode.window.showErrorMessage(
                    '请先在设置中配置 API ID 和 API Hash (telegram.apiId / telegram.apiHash)'
                );
            }
            console.log('Credentials not configured');
            return null;
        }

        return { apiId: parseInt(apiId), apiHash };
    }

    /**
     * 登录流程（支持静默模式用于自动重连）
     */
    async login(silent: boolean = false): Promise<void> {
        this.log(`login() 开始, silent=${silent}`);

        const credentials = this.getCredentials(silent);
        if (!credentials) {
            this.log('没有凭证，中止登录');
            return;
        }

        // 尝试恢复已保存的 session
        const savedSession = await this.context.secrets.get('telegram-session');
        this.log(`savedSession长度: ${savedSession?.length || 0}`);

        const stringSession = new StringSession(savedSession || '');

        this.client = new TelegramClient(
            stringSession,
            credentials.apiId,
            credentials.apiHash,
            { connectionRetries: 3, timeout: 10 }  // 减少重试次数和超时
        );

        // 如果有保存的session，先尝试直接连接
        if (savedSession) {
            try {
                this.log('尝试连接Telegram服务器...');

                // 添加超时保护
                const connectPromise = this.client.connect();
                const timeoutPromise = new Promise((_, reject) =>
                    setTimeout(() => reject(new Error('连接超时(15秒)')), 15000)
                );

                await Promise.race([connectPromise, timeoutPromise]);
                this.log('连接成功,验证session...');

                // 检查是否真的已登录
                const me = await this.client.getMe();
                if (me) {
                    this.log(`Session恢复成功! 用户: ${me.username || me.firstName}`);
                    this.connected = true;

                    // 监听新消息
                    this.client.addEventHandler(
                        (event: NewMessageEvent) => this.handleNewMessage(event),
                        new NewMessage({})
                    );

                    // 加载对话列表
                    this.log('加载对话列表...');
                    await this.loadDialogs();
                    this.log('对话列表加载完成');
                    return;
                }
            } catch (error) {
                this.log(`Session恢复失败: ${error}`);
            }
        }

        // 静默模式下不执行完整登录流程
        if (silent) {
            this.log('静默模式,跳过交互式登录');
            return;
        }

        // 没有有效session，执行完整登录流程
        await this.client.start({
            phoneNumber: async () => {
                const phone = await vscode.window.showInputBox({
                    prompt: '请输入手机号（含国际区号，如 +86...）',
                    placeHolder: '+86xxxxxxxxxx',
                });
                return phone || '';
            },
            password: async () => {
                const password = await vscode.window.showInputBox({
                    prompt: '请输入两步验证密码',
                    password: true,
                });
                return password || '';
            },
            phoneCode: async () => {
                const code = await vscode.window.showInputBox({
                    prompt: '请输入 Telegram 验证码',
                    placeHolder: '12345',
                });
                return code || '';
            },
            onError: (err) => {
                console.error('Telegram error:', err);
            },
        });

        // 保存 session
        const sessionString = this.client.session.save() as unknown as string;
        await this.context.secrets.store('telegram-session', sessionString);

        this.connected = true;

        // 监听新消息
        this.client.addEventHandler(
            (event: NewMessageEvent) => this.handleNewMessage(event),
            new NewMessage({})
        );

        // 加载初始对话列表
        await this.loadDialogs();
    }

    /**
     * 退出登录
     */
    async logout(): Promise<void> {
        if (this.client) {
            await this.client.disconnect();
        }
        await this.context.secrets.delete('telegram-session');
        this.connected = false;
        this.messages = [];
        this.dialogs.clear();
    }

    /**
     * 断开连接
     */
    async disconnect(): Promise<void> {
        if (this.client) {
            await this.client.disconnect();
        }
        this.connected = false;
    }

    /**
     * 检查是否已连接
     */
    isConnected(): boolean {
        return this.connected;
    }

    /**
     * 加载对话列表（优化版，只加载基本信息）
     */
    private async loadDialogs(): Promise<void> {
        if (!this.client) return;

        try {
            this.log('开始获取对话列表...');
            const dialogs = await this.client.getDialogs({ limit: 30 });  // 减少到30个
            this.log(`获取到 ${dialogs.length} 个对话`);

            for (const dialog of dialogs) {
                const chatId = dialog.id?.toString() || '';
                const chatDialog: ChatDialog = {
                    id: chatId,
                    name: dialog.title || 'Unknown',
                    unreadCount: dialog.unreadCount || 0,
                };
                this.dialogs.set(chatId, chatDialog);
            }
            this.log(`对话列表加载完成，共 ${this.dialogs.size} 个对话`);
        } catch (error) {
            this.log(`加载对话列表失败: ${error}`);
        }
    }

    /**
     * 加载指定对话的消息（按需加载）
     */
    async loadMessagesForChat(chatId: string): Promise<void> {
        if (!this.client) return;

        const dialog = this.dialogs.get(chatId);
        if (!dialog) return;

        try {
            this.log(`加载对话 ${dialog.name} 的消息...`);
            const messages = await this.client.getMessages(chatId, { limit: 20 });

            // 清除该对话的旧消息
            this.messages = this.messages.filter(m => m.chatId !== chatId);

            for (const msg of messages) {
                if (msg.message) {
                    const senderName = await this.getSenderName(msg);
                    this.messages.push({
                        id: msg.id,
                        chatId,
                        chatName: dialog.name,
                        senderId: msg.senderId?.toString() || '',
                        senderName,
                        text: msg.message,
                        date: new Date(msg.date * 1000),
                        isOutgoing: msg.out || false,
                        unread: !msg.out,
                    });
                }
            }
            this.log(`已加载 ${messages.length} 条消息`);
        } catch (error) {
            this.log(`加载消息失败: ${error}`);
        }
    }

    /**
     * 获取发送者名称
     */
    private async getSenderName(msg: Api.Message): Promise<string> {
        if (!this.client || !msg.senderId) return 'Unknown';

        try {
            const entity = await this.client.getEntity(msg.senderId);
            if ('firstName' in entity) {
                return entity.firstName || 'Unknown';
            }
            if ('title' in entity) {
                return entity.title || 'Unknown';
            }
        } catch {
            // 忽略获取失败的情况
        }
        return 'Unknown';
    }

    /**
     * 处理新消息
     */
    private async handleNewMessage(event: NewMessageEvent): Promise<void> {
        const msg = event.message;
        if (!msg.message) return;

        const chatId = msg.chatId?.toString() || '';
        const senderName = await this.getSenderName(msg);

        // 获取对话名称
        let chatName = 'Unknown';
        if (this.dialogs.has(chatId)) {
            chatName = this.dialogs.get(chatId)!.name;
        }

        const chatMessage: ChatMessage = {
            id: msg.id,
            chatId,
            chatName,
            senderId: msg.senderId?.toString() || '',
            senderName,
            text: msg.message,
            date: new Date(msg.date * 1000),
            isOutgoing: msg.out || false,
            unread: !msg.out,
        };

        this.messages.unshift(chatMessage);

        // 更新未读计数
        if (!msg.out) {
            const dialog = this.dialogs.get(chatId);
            if (dialog) {
                dialog.unreadCount++;
            }
        }

        // 通知监听者
        this.messageListeners.forEach((listener) => listener());
    }

    /**
     * 发送消息
     */
    async sendMessage(chatId: string, text: string): Promise<boolean> {
        if (!this.client) return false;

        try {
            await this.client.sendMessage(chatId, { message: text });
            return true;
        } catch (error) {
            console.error('Send message failed:', error);
            return false;
        }
    }

    /**
     * 获取所有消息
     */
    getMessages(): ChatMessage[] {
        return this.messages;
    }

    /**
     * 获取对话列表
     */
    getDialogs(): ChatDialog[] {
        return Array.from(this.dialogs.values());
    }

    /**
     * 获取未读消息总数
     */
    getUnreadCount(): number {
        return this.messages.filter((m) => m.unread && !m.isOutgoing).length;
    }

    /**
     * 标记消息为已读
     */
    markAsRead(chatId: string): void {
        this.messages
            .filter((m) => m.chatId === chatId)
            .forEach((m) => (m.unread = false));

        const dialog = this.dialogs.get(chatId);
        if (dialog) {
            dialog.unreadCount = 0;
        }
    }

    /**
     * 注册新消息监听器
     */
    onNewMessage(listener: () => void): void {
        this.messageListeners.push(listener);
    }

    /**
     * 全局搜索对话（包括未加载的机器人等）
     */
    async searchDialogs(query: string): Promise<ChatDialog[]> {
        if (!this.client) return [];

        try {
            // 使用 Telegram 搜索 API
            const result = await this.client.invoke(
                new Api.contacts.Search({
                    q: query,
                    limit: 20,
                })
            );

            const dialogs: ChatDialog[] = [];

            // 处理用户结果
            if ('users' in result) {
                for (const user of result.users) {
                    if ('id' in user && 'firstName' in user) {
                        const id = user.id.toString();
                        const name = user.firstName + (user.lastName ? ` ${user.lastName}` : '');

                        dialogs.push({
                            id,
                            name,
                            unreadCount: 0,
                        });

                        // 添加到缓存
                        if (!this.dialogs.has(id)) {
                            this.dialogs.set(id, { id, name, unreadCount: 0 });
                        }
                    }
                }
            }

            // 处理聊天/频道结果
            if ('chats' in result) {
                for (const chat of result.chats) {
                    if ('id' in chat && 'title' in chat) {
                        const id = chat.id.toString();
                        const name = chat.title || 'Unknown';

                        dialogs.push({
                            id,
                            name,
                            unreadCount: 0,
                        });

                        // 添加到缓存
                        if (!this.dialogs.has(id)) {
                            this.dialogs.set(id, { id, name, unreadCount: 0 });
                        }
                    }
                }
            }

            return dialogs;
        } catch (error) {
            console.error('Search dialogs failed:', error);
            return [];
        }
    }
}
