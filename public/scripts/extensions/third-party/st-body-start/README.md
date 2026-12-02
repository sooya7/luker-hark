# 回到正文开头

发送栏右侧操作区增加一个 **↑ 顶线箭头** 按钮，放在继续/发送按钮前面。读长回复时，点一下就回到当前正在阅读的那条回复的正文开头。

- 以聊天视野上方的阅读位置判断当前消息；读旧回复时也会回到旧回复，不会跳到最新回复。
- 当多条短消息同时可见时，选择覆盖视野上方阅读位置的消息。
- 滚动到 `.mes_text` 正文开头，避开头像、名字和消息工具栏。
- 保留输入框草稿和焦点；鼠标、触屏、键盘 Enter / 空格均可操作。
- 尊重系统“减少动态效果”设置。没有轮询、外部请求或后台服务。

## 安装

### 从仓库安装

打开酒馆的扩展管理，点击“安装扩展”或“从 URL 安装”，填入：

```text
https://github.com/sooya7/st-body-start
```

安装完成后刷新页面。如果当前版本没有从 URL 安装入口，可以使用下面的手动安装方法。

### 手动安装

解压后，把整个 `st-body-start` 文件夹放到扩展目录，确保目录里直接包含 `manifest.json`、`index.js` 和 `style.css`，然后刷新酒馆页面。

**TauriTavern（Windows 默认数据目录）**：

```text
%APPDATA%\com.tauritavern.client\data\extensions\third-party\st-body-start
```

**SillyTavern**：

```text
SillyTavern\data\default-user\extensions\st-body-start
```

如果使用自定义数据目录或多个用户，放到对应用户的 `extensions` 目录下。停用可在扩展管理中关闭后刷新；卸载只需删除本扩展文件夹。

扩展管理里的“从 URL 安装”使用上面的 Git 仓库地址；ZIP 文件用于手动解压安装。

## 兼容范围

依赖 SillyTavern 的标准 `#chat`、`.mes_text`、`#rightSendForm` 节点。TauriTavern 或其他分支需要保留这些标准节点；深度改写发送栏、把正文放进 iframe 的主题或插件不在此版本范围内。

## 验证

在本机真实 SillyTavern 1.18.0 的独立测试数据目录里完成 9 项浏览器行为检查：自动加载、旧回复与最新回复定位、草稿与焦点保留、键盘操作、减少动态效果、重复点击、390px 紧凑发送栏模拟触屏、空聊天以及聊天 DOM 重建。浏览器页面错误为 0。

桌面和手机宽度截图已实际查看。未验收 TauriTavern 实机界面，也未使用实体手机。
