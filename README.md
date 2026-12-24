# Tern Web Desktop

极简 Electron 桌面壳，用于加载通过 Cloudflare Tunnel / Access 暴露的 Tern Web，提供原生 Chromium WebGPU 支持并彻底消除浏览器快捷键冲突。

## 特性

- **无快捷键冲突**：
  - Windows：完全清空应用菜单栏，`Ctrl+W / T / N / R / Tab / F / P / S`、`F5`、`F11` 等全部直接透传给 Tern 终端。
  - macOS：移除 `Cmd+W / T / N / R / F / K / L / H / M`，仅保留剪贴板角色（保证登录页与输入框 `Cmd+C/V` 正常）与 `Cmd+Q` 退出。
- **首次启动配置域名**：自动保存在系统用户配置目录 `config.json`，支持随时切换服务器，无需重新打包。
- **Cloudflare Access 系统浏览器登录（完整支持 Google / Passkey）**：检测到 Cloudflare Access 登录跳转时，自动使用 Cloudflare 官方 Edge Token Transfer（NaCl 端到端加密）拉起系统默认浏览器完成 Google / Passkey 登录，并自动回传 `CF_Authorization` Cookie 回到应用，彻底解决 Google 拦截内嵌 Electron 登录的问题；同时也保留了一键切换回应用内登录（Email OTP / GitHub）的入口。
- **离线容错**：目标域名连接失败时自动回到配置页并显示错误详情，不会卡死在黑屏。

## 管理热键（不与终端冲突）

| 功能 | macOS | Windows / Linux |
| --- | --- | --- |
| 切换服务器域名 | `Cmd + Option + Shift + ,` | `Ctrl + Alt + Shift + ,` |
| 用系统浏览器重新登录 Access | `Cmd + Option + Shift + L` | `Ctrl + Alt + Shift + L` |
| 刷新页面（Access 过期重登） | `Cmd + Option + Shift + R` | `Ctrl + Alt + Shift + R` |
| 清除登录 Cookie 并重登 | `Cmd + Option + Shift + K` | `Ctrl + Alt + Shift + K` |
| 切换全屏 | `Cmd + Option + Shift + F` | `Ctrl + Alt + Shift + F` |
| 开发者工具 | `Cmd + Option + Shift + I` | `Ctrl + Alt + Shift + I` |

也可以通过命令行或环境变量覆盖域名：

```bash
TERN_URL=https://tern.example.com npm start
# 或强制打开配置页
npm run start:setup
```

## 本地运行与打包

```bash
npm install
npx install-electron # Electron 45 首次本地运行需下载运行时二进制（仅打包可跳过）

# 本地直接启动
npm start

# 打包 macOS (.dmg + .zip)
npm run dist:mac

# 在 Windows 上打包 (.exe 安装包 + 绿色单文件 portable)
npm run dist:win

# 直接在 macOS 上交叉打包 Windows (.exe 安装包 + 绿色单文件 portable，无需 Wine)
npm run dist:win:from-mac
```

> 推送到 `main` 会触发 `.github/workflows/ci.yml` 自动语法检查与测试；推送 `v*` 标签（如 `v1.0.0`）会触发 `.github/workflows/release.yml` 自动构建 macOS（Apple Silicon + Intel）与 Windows（x64 安装包 + 绿色便携版）并发布到 GitHub Releases。
