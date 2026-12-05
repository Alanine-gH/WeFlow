<p align="center">
  <img src="app.jpg" alt="WeFlow 应用预览" width="90%">
</p>

<h1 align="center">WeFlow</h1>

<p align="center">
  WeFlow 是一个<strong>完全本地</strong>的微信<strong>实时</strong>聊天记录查看、分析与导出工具（独立开源维护版）。<br>
  它可以获取你的微信聊天记录并将其导出，还可以根据你的聊天记录为你生成独一无二的数据与年度报告。
</p>

<p align="center">
  <a href="https://github.com/Alanine-gH/WeFlow/stargazers"><img src="https://img.shields.io/github/stars/Alanine-gH/WeFlow?style=flat&label=Stars&labelColor=2A3B4C&color=60A5FA" alt="Stargazers"></a>
  <a href="https://github.com/Alanine-gH/WeFlow/network/members"><img src="https://img.shields.io/github/forks/Alanine-gH/WeFlow?style=flat&label=Forks&labelColor=2A3B4C&color=60A5FA" alt="Forks"></a>
  <a href="https://github.com/Alanine-gH/WeFlow/releases"><img src="https://img.shields.io/github/downloads/Alanine-gH/WeFlow/total?style=flat&label=Downloads&labelColor=2A3B4C&color=60A5FA" alt="Downloads"></a>
  <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/"><img src="https://img.shields.io/badge/License-CC%20BY--NC--SA%204.0-60A5FA?style=flat&labelColor=2A3B4C" alt="License CC BY-NC-SA 4.0"></a>
</p>

> [!TIP]
> 仅支持微信 **4.0 及以上**版本
>
> 如果导出聊天记录后，想深入分析聊天内容可以试试 [ChatLab](https://chatlab.fun/)

## 独立开源版特性

- **完全本地运行，零上游依赖**：已彻底移除所有闭源过期二进制（`wcdb_api.dll`、`welive.exe`）与上游云控遥测及远程配置上报接口，不向任何外部云控服务器上传设备信息或访问记录。
- **100% 开源数据库解密引擎**：内置开源 SQLCipher 4 / `SQLite3MultipleCiphers`（`better-sqlite3-multiple-ciphers`）数据库解密引擎，无构建过期时间限制，不受上游闭源组件失效或在线服务下线影响。
- **开发与运行体验增强**：内置 Electron 运行时本地缓存加速机制（`scripts/ensure-electron-runtime.cjs`）、Windows MIC 完整性级别自愈机制，以及**全盘自动扫描 `xwechat_files` 数据库目录**。

## 主要功能

- 本地实时查看聊天记录
- 朋友圈图片、视频、**实况**的预览和解密
- 统计分析与群聊画像
- 年度报告与可视化概览
- 导出聊天记录为 HTML 等格式
- HTTP API 接口（面向开发者）
- 查看完整能力清单：[详细功能清单](#详细功能清单)

## 支持平台与设备

| 平台 | 设备/架构 | 安装包 |
|------|----------|--------|
| Windows | Windows 10+、x64 / arm64 | `.exe` |
| macOS | Apple Silicon（M 系列，arm64） | `.dmg` / `.zip` |
| Linux | x64 设备（amd64） | `.AppImage`、`.tar.gz` |

## 快速开始

若你只想使用成品版本，可前往 [Releases](https://github.com/Alanine-gH/WeFlow/releases) 下载对应平台的安装包。

## 详细功能清单

| 功能模块 | 说明 |
|---------|------|
| **聊天** | 解密聊天中的图片、视频、实况；支持**修改**本地消息 |
| **AI 对话** | 集成多角色分析助手（通用/恋爱关系/情感/Crush/工作），支持工具检索本地聊天记录、`/` 技能快捷分析与长期记忆沉淀 |
| **消息防撤回** | 防止其他人发送的消息被撤回 |
| **实时弹窗通知** | 新消息到达时提供桌面弹窗提醒，便于及时查看重要会话，提供黑白名单功能 |
| **私聊分析** | 统计好友间消息数量；分析消息类型与发送比例；查看消息时段分布等 |
| **群聊分析** | 查看群成员详细信息；分析群内发言排行、活跃时段和媒体内容 |
| **年度报告** | 生成按年统计的年度报告或历史报告，内置年度社交人格档案、数字切片与岁月注脚等富文本场景，支持全幕导出长图 |
| **每日复盘与 @我** | 按日或自定义区间统计私聊回复率、待回复名单及群聊 `@我` 明细，支持一键导出 Markdown 日报 |
| **双人报告** | 选择指定好友，基于双方聊天记录生成专属分析报告 |
| **消息导出** | 将微信聊天记录导出为多种格式：JSON、HTML、Markdown、TXT、Excel、CSV、PGSQL、ChatLab 专属格式等 |
| **朋友圈** | 解密朋友圈图片、视频、实况；导出朋友圈内容；拦截朋友圈的删除与隐藏操作 |
| **联系人** | 导出微信好友、群聊、公众号信息；找回部分曾经的好友 |
| **HTTP API 映射** | 将本地消息能力映射为 HTTP API，便于对接外部系统、自动化脚本与二次开发 |

## HTTP API

WeFlow 提供本地 HTTP API 服务，支持通过接口查询消息数据，可用于与其他工具集成或二次开发。

- **启用方式**：设置 → API 服务 → 启动服务
- **默认端口**：5031
- **访问地址**：`http://127.0.0.1:5031`
- **支持格式**：原始 JSON 或 [ChatLab](https://chatlab.fun/) 标准格式

完整接口文档：[点击查看](docs/HTTP-API.md)

## 面向开发者

如果你想从源码运行或构建打包，请遵循以下步骤：

```bash
# 1. 克隆项目到本地
git clone https://github.com/Alanine-gH/WeFlow.git
cd WeFlow

# 2. 安装项目依赖
npm install

# 3. 运行应用（开发模式）
npm run dev

# 4. 构建生产产物
npm run build
```

## 致谢

- [密语 CipherTalk](https://github.com/ILoveBingLu/miyu) 为本项目提供了基础框架
- [WeChat-Channels-Video-File-Decryption](https://github.com/Evil0ctal/WeChat-Channels-Video-File-Decryption) 提供了视频解密相关的技术参考

## 维护与开源协议

- **仓库维护者**：Alanine-KongShuo（[Alanine-gH/WeFlow](https://github.com/Alanine-gH/WeFlow)）
- **开源协议**：本项目基于 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/) 协议开源，仅供个人学习与研究使用，禁止用于任何商业用途。

<div align="center">

---

**请负责任地使用本工具，遵守相关法律法规**

</div>
