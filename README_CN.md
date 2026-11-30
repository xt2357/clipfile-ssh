# ClipFile SSH

在资源管理器或 Finder 里复制文件，切到 VS Code 的远端终端，按 **Ctrl+Alt+V**（macOS 为 **Cmd+Alt+V**），即可上传并在提示符处插入文件路径。在编辑器中按同一快捷键，路径会插入光标所在位置。

[English](https://github.com/xt2357/clipfile-ssh/blob/main/README.md)

## 开始使用

1. 在桌面版 VS Code 1.105 或更高版本的**本地客户端**安装扩展。下载了安装包时，可在命令面板运行 **Extensions: Install from VSIX…**。
2. 通过 Remote-SSH 打开远端文件夹，也可以直接打开本地工作区。
3. 在本机复制一个或多个文件、文件夹，或将截图复制到剪贴板。剪贴板同时含有文件列表与图片时优先上传文件列表。
4. 聚焦编辑器或集成终端并按快捷键，在状态栏查看进度。编辑器中每个顶层条目占一行，终端中各路径用空格分隔，由你按回车执行。复制整个文件夹只插入该文件夹的路径。

例如，在远端工作区 `/home/me/project` 中粘贴 `季度 报告.pdf`，默认会插入 `'/home/me/project/.clipfile-ssh/季度 报告.pdf'`。从命令面板运行 **ClipFile SSH: Upload and Paste Path** 也可上传。若编辑器和终端同时打开，命令会让你选择插入位置。

## 本地剪贴板工具

| 客户端 | 读取方式 |
| --- | --- |
| Windows | 使用系统自带的 Windows PowerShell，在 STA 模式读取文件列表或剪贴板图片。 |
| macOS | 使用系统自带的 JXA 和 AppKit，读取 Finder 文件 URL，并可将截图转为 PNG。 |
| Linux / Wayland | 在本机安装提供 `wl-paste` 的 `wl-clipboard`。Debian/Ubuntu 可用 `sudo apt install wl-clipboard`。 |
| Linux / X11 | 在本机安装 `xclip`。Debian/Ubuntu 可用 `sudo apt install xclip`。 |

扩展运行在本地 UI 扩展宿主，通过 `vscode.workspace.fs` 复用当前 Remote-SSH 连接和凭据。

## 保存位置和清理

文件默认保存在工作区的 `.clipfile-ssh/` 下。多根工作区优先选取编辑器文件或终端报告的工作目录所属的根目录，其余情况使用第一个根目录。远端窗口未打开文件夹时，扩展尝试从活动编辑器或工作区文件确定远端主机，写入 `/tmp/clipfile-ssh/`。无法确定主机时，请先打开远端文件或文件夹。

上传前会核对整批文件的总大小和文件数。递归复制保留空文件夹，跳过符号链接和特殊文件。文件名会过滤非法字符；重名时生成 `foo (1).pdf` 等新名称。截图使用 `screenshot-YYYYMMDD-HHmmss.png` 格式。

请将上传目录专用于剪贴板上传。扩展会维护该目录内的 `.gitignore`。每次粘贴后，清理会按修改时间移除过期条目，并优先移除最旧的超额条目。顶层文件夹计为一项，本次刚粘贴的所有条目都会保留。运行 **ClipFile SSH: Clean Uploaded Files** 并确认目录即可手动清空上传历史，保留 `.gitignore`。

## 配置

在设置中搜索 `@ext:xt2357.clipfile-ssh`。下列配置键统一使用 `clipfile-ssh.` 前缀。

| 配置键 | 默认值 | 含义 |
| --- | --- | --- |
| `maxTotalSizeMb` | `50` | 单次总大小上限，单位 MiB，包含截图。 |
| `maxFilesPerPaste` | `200` | 单次普通文件数上限，包含文件夹内的文件。 |
| `retentionDays` | `30` | 保留天数，设为 `0` 关闭自动清理。 |
| `maxItems` | `200` | 自动清理时保留的顶层条目数，`0` 表示不限数量。 |
| `insertTemplate` | `{path}` | 每个条目的插入模板，支持 `{path}`、`{relativePath}` 和 `{name}`。 |
| `quoteStyle` | `auto` | 对含空格或 shell 特殊字符的路径自动加引号，也可选 `none`、`single`、`double`。 |
| `bracketedPaste` | `true` | 给终端输入加上 bracketed paste 序列。若终端直接显示控制序列，可关闭此项。 |
| `clearClipboardAfterUpload` | `false` | 成功插入路径后清空本地剪贴板。 |
| `showNotification` | `false` | 改用通知显示上传进度和完成提示。 |

若希望插入 `@.clipfile-ssh/diagram.png` 形式的工作区相对路径，可使用以下配置。使用远端临时目录时，`{relativePath}` 会展开为绝对路径。

```json
{
  "clipfile-ssh.insertTemplate": "@{relativePath}",
  "clipfile-ssh.quoteStyle": "none"
}
```

若已自定义 `terminal.integrated.commandsToSkipShell`，请在列表中加入 `clipfile-ssh.pasteTerminal`，让 VS Code 接管终端内的快捷键。[VS Code 终端快捷键说明](https://code.visualstudio.com/docs/terminal/advanced#_keyboard-shortcuts-and-the-shell)

## 开发与发布

使用 Node.js 24 和 npm。

```sh
npm ci
npm run typecheck
npm test
npm run build
npx @vscode/vsce package
```

生成的 `clipfile-ssh-<版本>.vsix` 位于仓库根目录。扩展打包为单个 JavaScript 文件，运行时零依赖。

在 GitHub 仓库配置有权向 `xt2357` 发布的 `VSCE_PAT`。如需同步到 Open VSX，再为同名命名空间配置 `OVSX_PAT`。更新版本号、锁文件和更新记录后，推送与版本匹配的 tag（如 `v0.1.0`）即可触发三平台检查、打包、GitHub Release 和市场发布。[Marketplace 发布文档](https://code.visualstudio.com/api/working-with-extensions/publishing-extension) · [Open VSX 发布文档](https://github.com/eclipse-openvsx/openvsx/wiki/Publishing-Extensions)

[MIT 许可证](https://github.com/xt2357/clipfile-ssh/blob/main/LICENSE)
