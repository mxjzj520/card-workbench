# 写卡工作台（SillyTavern 扩展）

在独立工作台中编写角色卡、世界书和 Chat Completion 预设，并与当前酒馆读取、写入。通过扩展打开时，助手调用酒馆当前主模型；工作台本地保存仍由浏览器 IndexedDB 管理。

## 安装

1. 将本目录中的文件放到独立 GitHub 仓库的根目录，确保根目录可直接看到 `manifest.json`、`index.js`、`style.css`、`settings.html` 和 `workbench.html`。
2. 在 SillyTavern 的“扩展 → 安装扩展”粘贴 Git 仓库地址（通常为 `https://github.com/你的账号/card-workbench`）。填仓库地址，不填 GitHub Pages、文件详情页或 ZIP 地址。酒馆服务端会克隆仓库并读取根目录清单。
3. 安装后按酒馆提示刷新并启用“写卡工作台”，再从扩展设置点“打开写卡工作台”。`workbench.html` 也可单独打开使用，但只有从酒馆扩展打开时才接入当前酒馆的内容和主模型。

也可将本目录复制到酒馆用户的 `data/<用户>/extensions/card-workbench` 目录，重启酒馆后启用。

## 手机网页

仓库首页可通过 GitHub Pages 发布：在仓库的 Settings → Pages 选择 Deploy from a branch，选 `main` 和 `/ (root)`。根目录 `index.html` 会打开 `workbench.html`。Pages 网址用于手机直接访问，Git 仓库网址用于酒馆安装。发布目录只包含应用文件，不包含你的本地资料；手机网页、桌面本地文件和酒馆内的数据不会自动互通，可通过内容仓库导出和导入备份。

## 预设分组

导入和写回 Chat Completion 预设时会保留提示词、多个 `prompt_order`、运行时槽位及其他扩展字段。提示词分组按“预设缝合”使用的 `extensions.baibaiToolkit.presetPromptGroups` 格式读写；酒馆核心不会单独显示分组，需由兼容该结构的预设分组扩展呈现。编辑页提供“写入酒馆”，同名预设会先询问是否覆盖。


预设分组支持折叠 / 展开与独立的分组状态。普通编辑列表提供分组状态开关；它只记录分组自身状态，不会改变组内条目的启用开关，也不会改写任何 `prompt_order`。分组状态保存在 `extensions.baibaiToolkit.presetPromptGroups.groups[].enabled` 中，并随导入、导出保留。沉浸模式将分组用于收纳和跳转，并用较轻的小字显示分组状态与组内条目启用数，不提供容易与条目开关混淆的分组开关。

## 兼容边界

该扩展不修改 SillyTavern 本体。助手通过酒馆公开的 `generateQuietPrompt` 扩展 API 请求当前主模型；角色卡 PNG、世界书与预设使用已接入的酒馆读写接口。此处仅涵盖上述功能，不代表工作台适配了酒馆所有内部接口。当前功能已完成离线结构核对，但尚未在真实酒馆实例进行主模型请求或读写联调。通过 GitHub 安装时，酒馆服务器必须能访问仓库；私有仓库还需服务器侧具备相应凭据。

## 自动更新

- 网页端通过 `site.webmanifest` 和 `sw.js` 安装为手机桌面应用。Service Worker 会在联网打开工作台或重新回到前台时检查新版本；更新只替换页面程序文件，不读取或缓存 IndexedDB。已保存内容继续保留，更新会在下一次打开页面时生效，不会强制中断正在编辑的内容。
- 酒馆端的 `manifest.json` 已启用 `auto_update`。酒馆启动时会按全局设置检查并拉取 GitHub 仓库的新提交。需要在酒馆全局设置中开启第三方扩展自动更新；如果关闭，则只能收到更新提示或手动更新。
- 两种更新都只更新程序文件，不会上传、删除或覆盖本地角色卡、世界书、预设和 IndexedDB 数据。