# Vite + TypeScript 网页模板

**交给 AI**　解压后用编程助手打开整个文件夹，或把源码 ZIP 和下面这段话一起发给它。

> 请先读 AI.md 和 README.md。我的需求是……。请改好应用、更新 app.json、构建并测试，最后交给我可上传的 dist/app.zip 和可编辑的源码。

## 运行示例

使用 Node.js 22.12 或更新的兼容版本。打开含 package.json 的文件夹，在终端执行下列命令。首次安装需能访问 npm 软件源。

```sh
npm install
npm run preview
```

命令会构建发布包并打开有沙箱限制的本地预览，跟随系统深浅色。默认有 8 件工单，选 P1 后有 2 件，继续选「待受理」进入空状态。点「重置筛选」恢复 8 件。按 Ctrl+C 停止预览。

## 修改和发布

1. 用 npm run dev 开发，修改 index.html 的结构、main.ts 的交互和 style.css 的配色。开发服务器提供热更新，最终使用 npm run preview 在受限环境再试一次。
2. 修改 app.json 的 name（1 至 60 字）、description（最多 300 字）、version（1 至 32 字）、releaseNotes（最多 300 字）。其余字段保持原样。应用图标可选，如需图标，在项目根目录放一张静态 icon.png，宽高各不超过 512 像素，最大 64 KiB，并给 app.json 加上 `"icon": "icon.png"`。清单最多 8 KiB。
3. 执行 npm run build。它会检查类型、内联样式和脚本、生成 dist/app.zip。发布包根目录仅有 app.json、index.html 以及可选的 icon.png。不要把 preview.html、源码 ZIP 或整个 dist 文件夹上传。
4. 在「我的应用」中找到原卡片，点击「… → 开发应用 → 上传应用」，选择 dist/app.zip。没有应用时先点「新建应用」。预览后回到「… → 开发应用」发布并共享。平台上的名称、用途和分类独立管理，升级请继续使用原卡片。保管好源码、配置和本地生成的 package-lock.json。
