# Telegram for VSCode

在 VSCode 状态栏中收发 Telegram 消息。

## 功能

- 📍 状态栏显示当前对话和最新消息
- 🔍 搜索并切换对话（支持机器人）
- 💬 查看消息历史
- ↩️ 快速回复消息
- 👁 一键隐藏/显示消息内容
- 支持媒体和服务消息占位提示
- 支持加载更早的历史消息

## 安装

1. 获取 API 凭证：访问 https://my.telegram.org 创建应用
2. 在 VSCode 设置中配置：
   - `telegram.apiId` - API ID
   - `telegram.apiHash` - API Hash
3. 执行命令 `Telegram: 登录`

## 快捷键

| 快捷键 | 功能 |
|--------|------|
| `Cmd+Option+T` | 选择对话 |
| `Cmd+Option+H` | 隐藏/显示消息 |

## 状态栏操作

| 元素 | 点击效果 |
|------|---------|
| 💬 对话名 | 切换对话 |
| 消息预览 | 查看最近消息和更早历史 |
| ↩️ | 回复消息 |
| 👁 | 隐藏/显示消息 |

## 构建

```bash
npm install
npm run compile
npm run typecheck
npm run package  # 生成 .vsix 文件
```

## GitHub Action

推送标签 `v*` 会自动编译并发布 Release。
