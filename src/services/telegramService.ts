/**
 * Telegram 服务层
 * 封装 GramJS 客户端，处理登录、消息收发
 */
import * as vscode from 'vscode';
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions';
import { NewMessage, NewMessageEvent } from 'telegram/events';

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

export interface ChatDialog {
    id: string;
    name: string;
    unreadCount: number;
    lastMessage?: ChatMessage;
}

const SESSION_KEY = 'telegram-session';
const MAX_CACHED_MESSAGES_PER_CHAT = 200;
const INITIAL_MESSAGE_LIMIT = 50;
const OLDER_MESSAGE_LIMIT = 50;

export class TelegramService {
    private client: TelegramClient | undefined;
    private readonly context: vscode.ExtensionContext;
    private connected = false;
    private messages: ChatMessage[] = [];
    private dialogs: Map<string, ChatDialog> = new Map();
    private messageListeners: (() => void)[] = [];
    private readonly outputChannel: vscode.OutputChannel;
    private loginPromise: Promise<void> | undefined;
    private messageHandler: ((event: NewMessageEvent) => void) | undefined;
    private messageEvent: NewMessage | undefined;

    constructor(context: vscode.ExtensionContext) {
        this.context = context;
        this.outputChannel = vscode.window.createOutputChannel('Telegram Service');
        context.subscriptions.push(this.outputChannel);
    }

    private log(message: string): void {
        const parts = new Intl.DateTimeFormat('en-CA', {
            timeZone: 'Asia/Shanghai',
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
            hourCycle: 'h23',
        }).formatToParts(new Date());
        const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
        const timestamp = `${values.year}-${values.month}-${values.day} ${values.hour}:${values.minute}:${values.second}`;
        const msg = `[${timestamp}] [Service] ${message}`;
        this.outputChannel.appendLine(msg);
    }

    private getCredentials(silent = false): { apiId: number; apiHash: string } | null {
        const config = vscode.workspace.getConfiguration('telegram');
        const apiIdValue = config.get<string>('apiId')?.trim() || '';
        const apiHash = config.get<string>('apiHash')?.trim() || '';

        if (!/^\d+$/.test(apiIdValue)) {
            if (!silent) {
                vscode.window.showErrorMessage('Telegram API ID 必须是纯数字，请检查 telegram.apiId。');
            }
            return null;
        }

        const apiId = Number(apiIdValue);
        if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash) {
            if (!silent) {
                vscode.window.showErrorMessage('请检查 Telegram API ID 和 API Hash 配置。');
            }
            return null;
        }

        return { apiId, apiHash };
    }

    async login(silent = false): Promise<void> {
        if (this.connected && this.client) return;
        if (this.loginPromise) return this.loginPromise;

        this.loginPromise = this.performLogin(silent).finally(() => {
            this.loginPromise = undefined;
        });
        return this.loginPromise;
    }

    private async performLogin(silent: boolean): Promise<void> {
        this.log(`login() 开始, silent=${silent}`);

        const credentials = this.getCredentials(silent);
        if (!credentials) {
            this.log('凭证无效，中止登录');
            return;
        }

        await this.closeClient();
        this.messages = [];
        this.dialogs.clear();

        const savedSession = await this.context.secrets.get(SESSION_KEY);
        this.log(`保存的 session 存在: ${!!savedSession}`);

        let client = this.createClient(savedSession || '', credentials);
        this.client = client;

        if (savedSession) {
            try {
                this.log('尝试连接 Telegram 服务器...');
                await this.connectWithTimeout(client, 15000);
                const me = await client.getMe();

                if (me) {
                    this.connected = true;
                    this.attachMessageHandler(client);
                    this.log(`Session 恢复成功! 用户: ${me.username || me.firstName || 'Unknown'}`);
                    await this.loadDialogs();
                    return;
                }
            } catch (error) {
                this.log(`Session 恢复失败: ${this.formatError(error)}`);
                if (this.isInvalidSessionError(error)) {
                    await this.context.secrets.delete(SESSION_KEY);
                    this.log('已清理失效的 Telegram session');
                }
                await this.closeClient();
            }
        }

        if (silent) {
            this.log('静默模式，跳过交互式登录');
            return;
        }

        client = this.createClient('', credentials);
        this.client = client;

        await client.start({
            phoneNumber: async () => {
                const phone = await vscode.window.showInputBox({
                    prompt: '请输入手机号（含国际区号，如 +86...）',
                    placeHolder: '+86xxxxxxxxxx',
                    validateInput: (value) => /^\+?[\d\s-]{6,20}$/.test(value.trim()) ? undefined : '请输入有效的手机号（需包含国际区号）',
                });
                return phone?.trim() || '';
            },
            password: async () => {
                const password = await vscode.window.showInputBox({
                    prompt: '请输入两步验证密码',
                    password: true,
                    ignoreFocusOut: true,
                });
                return password || '';
            },
            phoneCode: async () => {
                const code = await vscode.window.showInputBox({
                    prompt: '请输入 Telegram 验证码',
                    placeHolder: '12345',
                    validateInput: (value) => /^\d{4,8}$/.test(value.trim()) ? undefined : '验证码应为 4-8 位数字',
                });
                return code?.trim() || '';
            },
            onError: (error) => this.log(`Telegram 登录错误: ${this.formatError(error)}`),
        });

        const sessionString = client.session.save() as unknown as string;
        await this.context.secrets.store(SESSION_KEY, sessionString);
        this.connected = true;
        this.attachMessageHandler(client);
        await this.loadDialogs();
    }

    private createClient(session: string, credentials: { apiId: number; apiHash: string }): TelegramClient {
        return new TelegramClient(
            new StringSession(session),
            credentials.apiId,
            credentials.apiHash,
            { connectionRetries: 3, timeout: 10 },
        );
    }

    private async connectWithTimeout(client: TelegramClient, timeoutMs: number): Promise<void> {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            const timeoutPromise = new Promise<never>((_, reject) => {
                timeout = setTimeout(() => reject(new Error(`连接超时(${timeoutMs / 1000}秒)`)), timeoutMs);
            });
            await Promise.race([client.connect(), timeoutPromise]);
        } finally {
            if (timeout) clearTimeout(timeout);
        }
    }

    private attachMessageHandler(client: TelegramClient): void {
        this.messageEvent = new NewMessage({});
        this.messageHandler = (event: NewMessageEvent) => {
            void this.handleNewMessage(event);
        };
        client.addEventHandler(this.messageHandler, this.messageEvent);
    }

    private async closeClient(): Promise<void> {
        const client = this.client;
        const handler = this.messageHandler;
        const event = this.messageEvent;

        this.client = undefined;
        this.messageHandler = undefined;
        this.messageEvent = undefined;
        this.connected = false;

        if (!client) return;

        if (handler && event) {
            try {
                client.removeEventHandler(handler, event);
            } catch (error) {
                this.log(`移除消息监听器失败: ${this.formatError(error)}`);
            }
        }

        try {
            await client.disconnect();
        } catch (error) {
            this.log(`断开 Telegram 连接失败: ${this.formatError(error)}`);
        }
    }

    async logout(): Promise<void> {
        await this.closeClient();
        await this.context.secrets.delete(SESSION_KEY);
        this.messages = [];
        this.dialogs.clear();
    }

    async disconnect(): Promise<void> {
        await this.closeClient();
    }

    async dispose(): Promise<void> {
        await this.closeClient();
        this.messageListeners = [];
    }

    isConnected(): boolean {
        return this.connected && !!this.client;
    }

    private async loadDialogs(): Promise<boolean> {
        if (!this.client || !this.connected) return false;

        try {
            const dialogs = await this.client.getDialogs({ limit: 50 });
            this.dialogs.clear();

            for (const dialog of dialogs) {
                const chatId = dialog.id?.toString() || '';
                if (!chatId) continue;
                this.dialogs.set(chatId, {
                    id: chatId,
                    name: dialog.title || '未命名对话',
                    unreadCount: dialog.unreadCount || 0,
                });
            }
            this.log(`对话列表加载完成，共 ${this.dialogs.size} 个对话`);
            return true;
        } catch (error) {
            this.log(`加载对话列表失败: ${this.formatError(error)}`);
            return false;
        }
    }

    async loadMessagesForChat(chatId: string): Promise<boolean> {
        return this.loadMessages(chatId, INITIAL_MESSAGE_LIMIT, undefined, true);
    }

    async loadOlderMessagesForChat(chatId: string): Promise<boolean> {
        const existing = this.messages
            .filter((message) => message.chatId === chatId)
            .sort((a, b) => a.date.getTime() - b.date.getTime());
        const oldestId = existing[0]?.id;
        return this.loadMessages(chatId, OLDER_MESSAGE_LIMIT, oldestId, false);
    }

    private async loadMessages(chatId: string, limit: number, offsetId: number | undefined, markRead: boolean): Promise<boolean> {
        if (!this.client || !this.connected) return false;

        let dialog = this.dialogs.get(chatId);
        if (!dialog) {
            try {
                const entity = await this.client.getEntity(chatId);
                dialog = {
                    id: chatId,
                    name: this.getEntityName(entity),
                    unreadCount: 0,
                };
                this.dialogs.set(chatId, dialog);
            } catch (error) {
                this.log(`无法解析对话 ${chatId}: ${this.formatError(error)}`);
                return false;
            }
        }

        try {
            const telegramMessages = await this.client.getMessages(chatId, {
                limit,
                ...(offsetId ? { offsetId } : {}),
            });
            const loadedMessages: ChatMessage[] = [];

            for (const msg of telegramMessages) {
                const text = this.getMessageText(msg);
                if (!text) continue;
                loadedMessages.push({
                    id: msg.id,
                    chatId,
                    chatName: dialog.name,
                    senderId: msg.senderId?.toString() || '',
                    senderName: await this.getSenderName(msg),
                    text,
                    date: new Date((msg.date || Math.floor(Date.now() / 1000)) * 1000),
                    isOutgoing: msg.out || false,
                    unread: false,
                });
            }

            const loadedIds = new Set(loadedMessages.map((message) => message.id));
            const liveMessages = this.messages.filter(
                (message) => message.chatId === chatId && !loadedIds.has(message.id),
            );
            this.messages = this.messages.filter((message) => message.chatId !== chatId || loadedIds.has(message.id));
            for (const message of [...loadedMessages, ...liveMessages]) {
                this.upsertMessage(message);
            }

            if (loadedMessages[0]) dialog.lastMessage = loadedMessages[0];
            if (markRead) await this.markAsRead(chatId);
            this.log(`对话 ${dialog.name} 已加载 ${loadedMessages.length} 条消息`);
            return true;
        } catch (error) {
            this.log(`加载消息失败: ${this.formatError(error)}`);
            return false;
        }
    }

    private getMessageText(msg: Api.Message): string {
        if (typeof msg.message === 'string' && msg.message.length > 0) return msg.message;
        if (msg.media) return '[媒体消息]';
        if (msg.action) return '[服务消息]';
        return '';
    }

    private getEntityName(entity: unknown): string {
        if (!entity || typeof entity !== 'object') return 'Unknown';
        if ('title' in entity && typeof entity.title === 'string' && entity.title.trim()) return entity.title;

        const firstName = 'firstName' in entity && typeof entity.firstName === 'string' ? entity.firstName : '';
        const lastName = 'lastName' in entity && typeof entity.lastName === 'string' ? entity.lastName : '';
        const username = 'username' in entity && typeof entity.username === 'string' ? entity.username : '';
        return `${firstName} ${lastName}`.trim() || (username ? `@${username}` : 'Unknown');
    }

    private async getSenderName(msg: Api.Message): Promise<string> {
        if (!this.client || !msg.senderId) return 'Unknown';

        try {
            return this.getEntityName(await this.client.getEntity(msg.senderId));
        } catch {
            return 'Unknown';
        }
    }

    private async handleNewMessage(event: NewMessageEvent): Promise<void> {
        const msg = event.message;
        const text = this.getMessageText(msg);
        if (!text) return;

        const chatId = msg.chatId?.toString() || '';
        if (!chatId) return;

        let dialog = this.dialogs.get(chatId);
        if (!dialog) {
            dialog = { id: chatId, name: '新对话', unreadCount: 0 };
            this.dialogs.set(chatId, dialog);
        }

        const chatMessage: ChatMessage = {
            id: msg.id,
            chatId,
            chatName: dialog.name,
            senderId: msg.senderId?.toString() || '',
            senderName: await this.getSenderName(msg),
            text,
            date: new Date((msg.date || Math.floor(Date.now() / 1000)) * 1000),
            isOutgoing: msg.out || false,
            unread: !msg.out,
        };

        this.upsertMessage(chatMessage);
        dialog.lastMessage = chatMessage;
        if (!msg.out) dialog.unreadCount += 1;

        this.notifyMessageListeners();
    }

    private upsertMessage(message: ChatMessage): void {
        this.messages = this.messages.filter(
            (current) => current.chatId !== message.chatId || current.id !== message.id,
        );
        this.messages.unshift(message);

        const chatMessages = this.messages
            .filter((current) => current.chatId === message.chatId)
            .sort((a, b) => b.date.getTime() - a.date.getTime());
        const keepIds = new Set(chatMessages.slice(0, MAX_CACHED_MESSAGES_PER_CHAT).map((current) => current.id));
        this.messages = this.messages.filter(
            (current) => current.chatId !== message.chatId || keepIds.has(current.id),
        );
    }

    async sendMessage(chatId: string, text: string): Promise<boolean> {
        if (!this.client || !this.connected) return false;
        const normalizedText = text.trim();
        if (!normalizedText || normalizedText.length > 4096) return false;

        try {
            const sentMessage = await this.client.sendMessage(chatId, { message: normalizedText });
            const dialog = this.dialogs.get(chatId);
            const chatMessage: ChatMessage = {
                id: sentMessage.id,
                chatId,
                chatName: dialog?.name || 'Unknown',
                senderId: sentMessage.senderId?.toString() || '',
                senderName: '我',
                text: normalizedText,
                date: new Date((sentMessage.date || Math.floor(Date.now() / 1000)) * 1000),
                isOutgoing: true,
                unread: false,
            };
            this.upsertMessage(chatMessage);
            if (dialog) dialog.lastMessage = chatMessage;

            this.notifyMessageListeners();
            return true;
        } catch (error) {
            this.log(`发送消息失败: ${this.formatError(error)}`);
            return false;
        }
    }

    getMessages(): ChatMessage[] {
        return [...this.messages];
    }

    getDialogs(): ChatDialog[] {
        return Array.from(this.dialogs.values());
    }

    getUnreadCount(): number {
        return Array.from(this.dialogs.values()).reduce((total, dialog) => total + dialog.unreadCount, 0);
    }

    async markAsRead(chatId: string): Promise<boolean> {
        this.messages
            .filter((message) => message.chatId === chatId)
            .forEach((message) => { message.unread = false; });

        const dialog = this.dialogs.get(chatId);
        if (dialog) dialog.unreadCount = 0;
        if (!this.client || !this.connected) return false;

        try {
            await this.client.markAsRead(chatId);
            return true;
        } catch (error) {
            this.log(`标记对话已读失败: ${this.formatError(error)}`);
            return false;
        }
    }

    onNewMessage(listener: () => void): vscode.Disposable {
        this.messageListeners.push(listener);
        return new vscode.Disposable(() => {
            const index = this.messageListeners.indexOf(listener);
            if (index >= 0) this.messageListeners.splice(index, 1);
        });
    }

    private notifyMessageListeners(): void {
        for (const listener of [...this.messageListeners]) {
            try {
                listener();
            } catch (error) {
                this.log(`消息监听器执行失败: ${this.formatError(error)}`);
            }
        }
    }

    async searchDialogs(query: string): Promise<ChatDialog[]> {
        if (!this.client || !this.connected) return [];
        const normalizedQuery = query.trim();
        if (normalizedQuery.length < 2) return [];

        try {
            const result = await this.client.invoke(
                new Api.contacts.Search({ q: normalizedQuery, limit: 20 }),
            );
            const dialogs: ChatDialog[] = [];
            const seenIds = new Set<string>();

            const addDialog = (id: string, name: string) => {
                if (!id || seenIds.has(id)) return;
                seenIds.add(id);
                const dialog = this.dialogs.get(id) || { id, name, unreadCount: 0 };
                if (!this.dialogs.has(id)) this.dialogs.set(id, dialog);
                dialogs.push({ ...dialog });
            };

            if ('users' in result) {
                for (const user of result.users) {
                    if ('id' in user) addDialog(user.id.toString(), this.getEntityName(user));
                }
            }

            if ('chats' in result) {
                for (const chat of result.chats) {
                    if ('id' in chat) addDialog(chat.id.toString(), this.getEntityName(chat));
                }
            }

            return dialogs;
        } catch (error) {
            this.log(`搜索对话失败: ${this.formatError(error)}`);
            return [];
        }
    }

    private formatError(error: unknown): string {
        return error instanceof Error ? error.message : String(error);
    }

    private isInvalidSessionError(error: unknown): boolean {
        const message = this.formatError(error).toUpperCase();
        return /AUTH_KEY_(INVALID|UNREGISTERED)|SESSION_REVOKED|USER_DEACTIVATED/.test(message);
    }
}
