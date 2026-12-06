# 0-1 · iOS 版

把安卓那个 App 原样搬到 iPhone 上：**一个 WKWebView + 一个只监听 127.0.0.1 的本地 HTTP 服务**。
不是「网页存到主屏幕」那种快捷方式 —— 装完是一个独立 App，有图标、有名字、断网也在，
行情靠自己转发。

```
ios/
├─ Package.swift          路线 A：xtool / SwiftPM（Windows+WSL、Linux、macOS 都能用）
├─ xtool.yml              路线 A 的 Bundle ID / 版本
├─ project.yml            路线 B：XcodeGen → .xcodeproj（Mac、或 CI 的 macOS runner）
├─ scripts/sync-assets.js 构建前把根目录的 index.html / data.js / media 同步进来
└─ Sources/Alpha/
   ├─ App.swift           SwiftUI 壳 + WKWebView（UA 挂 AlphaIOS/1.0，左边缘右滑 = 返回）
   ├─ LocalServer.swift   本地 HTTP 服务（BSD socket，bind 127.0.0.1:0）
   ├─ ApiProxy.swift      /api/* 全部路由（对应 android 的 ApiProxy.java）
   ├─ Http.swift          上游请求（UA / Referer / GBK 解码 / 重试）
   ├─ KLine.swift         日 K 与 5 日均量缓存
   ├─ Assets.swift        www 资源定位 + 配置存储（store.json / secrets.json）
   └─ Resources/          www（同步生成）、preset-*.json、AppIcon
```

## 为什么非得跑一个本地服务

页面里全是 `fetch('/api/...')` 的相对路径，而这些数据源的坑不在渲染层：

| 问题 | 只靠 WKWebView 直连 | 有本地服务 |
|---|---|---|
| 东财 / 新浪跨域 | 被 CORS 挡死 | 原生层转发，没有 CORS 这回事 |
| 新浪要求 `Referer: finance.sina.com.cn` | 浏览器里改不了 | 原生层随便加 |
| 财联社要 `sign=md5(sha1(排序参数))` | 签名密钥逻辑外泄、还要处理 CORS | 服务端算，页面无感 |
| 新浪板块榜是 **GBK** | `TextDecoder('gbk')` 在 WebKit 上不可靠 | 原生按 GB18030 解 |
| `file://` 下的 localStorage | origin 是 opaque，配置每次重开都丢 | `http://127.0.0.1` 是正常 origin |

所以本地服务和安卓版是一一对应的：`LocalServer.swift` ≈ `LocalServer.java`，
`ApiProxy.swift` ≈ `ApiProxy.java`，连返回的 JSON 字段名都没动 —— `index.html` 一行不用改。

## 三条构建路线，选一条

编译 iOS 二进制这一步绕不开苹果的 SDK/编译器，只有下面三种方式拿得到（第三条是纯 Windows）。

### 路线 A · xtool（视频里那套；Windows 走 WSL）

```bash
# 前置：WSL2 + Ubuntu、Swift 6.4 工具链、usbmuxd、Xcode.xip（约 10 GB，苹果官网登录后下）
sudo apt-get install -y usbmuxd
curl -fL "https://github.com/xtool-org/xtool/releases/latest/download/xtool-$(uname -m).AppImage" -o xtool
chmod +x xtool && sudo mv xtool /usr/local/bin/

xtool setup          # 选 Password 登录（免费 Apple ID 也能用），指向 Xcode.xip
xtool sdk list       # 能看到 darwin 就成了

node ios/scripts/sync-assets.js
cd ios && xtool new . --skip-setup 2>/dev/null || true
xtool dev            # 编译 → 注册设备 → 建证书/描述文件 → 签名 → 装机
```

Windows 上还要用 `usbipd` 把手机的 USB 透传进 WSL（`usbipd bind --busid X-Y` → `usbipd attach --wsl`）。
装完第一次要在手机上：设置 → 隐私与安全性 → **开发者模式** 打开，再 设置 → 通用 → **VPN 与设备管理**
里信任你的 Apple ID。

> Windows 的坑：`AFCClient.Error.muxError` 基本都是 USB 透传没接上，官方 issue 里的解法是
> 先让 Windows 的「Apple 设备 / iTunes」认到手机，再 attach。

### 路线 B · 任意一台 Mac（最稳）

```bash
node ios/scripts/sync-assets.js
cd ios && brew install xcodegen && xcodegen generate
open Alpha.xcodeproj    # 选自己的 Team，插手机，Run
```
Xcode 会自动签名。这一步产出的 .app 也能直接打成 ipa 给别人签（见下一节）。

### 路线 C · GitHub Actions（不用 Mac、不用 WSL，只要一个 GitHub 仓库）

`.github/workflows/ios.yml` 已经写好：macOS runner 上 `xcodegen` + `xcodebuild` 出
**未签名 ipa**，作为 artifact 下载。**这条路已经跑通**（2026-11-08），一次构建约 30 秒。

机型写的是 `macos-15`。别改回去：`macos-13` 于 2025-12-04 退役、`macos-14` 于 2026-11-02
退役，用这两个标签会永远排队（24 小时后自动取消）或者直接报「机型不支持」。

推之前先去仓库 **Settings → Secrets and variables → Actions** 添三个变量：

| Secret | 必填 | 作用 |
|---|---|---|
| `FUYAO_KEY` | 是 | 扶摇 Key，组合模式的主源 |
| `TDX_KEY` | 否 | TdxQuant（iOS 上走不到，填了只是显示「已配置」） |
| `DEEPSEEK_KEY` | 否 | 不填就不带 AI Key，包里的 AI 面板要用户自己填 |

前两个都没配的话，workflow 第一步 `sync-assets.js` 会直接失败并提示 ——
省得编号出来才发现打开全是「未配置」。仓库里始终不放明文 Key，
构建机上由 Secrets 注入，产物打进包里。

```bash
git init && git add -A && git commit -m "ios"
git remote add origin https://github.com/<你>/<仓库>.git && git push -u origin main
# 仓库 → Actions → ios-ipa → Run workflow → 跑完在 Artifacts 里下 Alpha-unsigned-ipa
```
public 仓库不扣分钟；private 每月 2000 分钟（macOS 按 10 倍计），一次构建 3~5 分钟。

> 本地跑 `node ios/scripts/sync-assets.js` 默认就把本机 `android/…/preset-*.json`
> 里的 Key 打进包；加 `--scrub` 才输出空 Key 版本（用于把工程公开出去）。

## Windows 上怎么签名（这是重点）

ipa 拿到手（路线 A 直接装完了，B/C 需要签）之后，**签名和装机完全不需要 Mac**：

| 工具 | 开源 | 干什么 | 什么时候用 |
|---|---|---|---|
| **iloader** `github.com/nab138/iloader` | MIT，3.3k★ | 图形界面，登 Apple ID → 自动建证书/App ID → 签任意 ipa → 装进手机 | **首选**。Windows/macOS/Linux 都有 |
| **zsign** `github.com/zhlynn/zsign` | 开源 | 纯命令行重签名（需要自己准备 .p12 + .mobileprovision） | 批量、CI、脚本化 |
| **AltStore / SideStore** | AGPL | 侧载全家桶，SideStore 能在手机上自己续签 | 想长期用、每周自动续签 |
| **Sideloadly** | 闭源免费 | 一键签装，最省事 | 不在乎开源时 |
| **TrollStore** | 开源 | 永久签名（利用系统漏洞），不过期 | 系统版本在支持范围内才行 |

### 用 iloader 的具体步骤

1. 装 **iTunes**（或微软商店的「Apple 设备」）—— 它提供 usbmuxd，没这个认不到手机。
2. 数据线连 iPhone，手机上点「信任」。
3. 打开 iloader → LOGIN → 填 Apple ID（**建议用小号**，免费账号走的是苹果私有接口）。
4. `Import IPA` 选 `Alpha-unsigned.ipa` → `Install`。
5. 手机上：设置 → 通用 → VPN 与设备管理 → 信任 `<你的 Apple ID>`。

### 免费 Apple ID 的三个硬限制

- **7 天过期**：到期 App 打不开。用 SideStore/AltStore 挂着可以自动续签；否则每 7 天重装一次。
- **最多 3 个自签 App**（同时有效），**每个 Apple ID 每周 10 个 App ID**。
- **Bundle ID 会被加前缀**：免费账号不能复用别人的 App ID，工具会自动改成 `XTL-xxxx.com.shenxiandao.alpha`
  之类，装到手机上名字和图标不变，只影响开发者后台里那一串。

想一劳永逸只有两条路：TrollStore（看系统版本）或 99 美元/年的开发者账号（证书一年有效）。

## 巨魔（TrollStore）：能签，但有版本红线

巨魔走的是 CoreTrust 漏洞（CVE-2023-41991）：系统遇到「多签名者」的二进制会跳过校验，
巨魔用假根证书重签就能骗过去。所以它装出来的 App **永久有效、不要证书、不要 Apple ID**。

代价是**只有特定系统版本有这个漏洞**：

| iOS / iPadOS | 能不能用巨魔 |
|---|---|
| 14.0 beta 2 ~ **16.6.1** | ✅ |
| **16.7 RC**（构建号 `20H18`） | ✅ |
| 16.7.x 其他版本 | ❌ 永远不会 |
| **17.0** | ✅ 仅初始版 |
| 17.0.1 及以上 | ❌ 漏洞已修 |
| iOS 18 / 26 | ❌ |

装法：手机先在支持范围内装好 TrollStore（本身要一次签名或漏洞安装器），
之后把 `Alpha-unsigned.ipa` 丢进 TrollStore 的 `+` 就行 —— **未签名 ipa 正是它最喜欢的形态**，
它会自己用假证书重签。本 App 没申请任何特殊 entitlement（只用网络），假签名足够，不会闪退。

> 注意：巨魔省的是「证书」这一步，**省不了「编译」**。ipa 还是得用苹果的工具链编出来。

## 分发给别人

iOS 上**没有「发个链接点一下就装」的免费方案**。三条路，按门槛排：

| 方式 | 门槛 | 体验 |
|---|---|---|
| 发 ipa 文件 + 说明 | 0 元 | 对方有巨魔 → 永久；没有 → 用自己 Apple ID 签，7 天 |
| TestFlight | 99 美元/年 | **真·公开链接**，10000 人，每个构建 90 天，首次要过 Beta 审核 |
| 企业证书 / Ad Hoc | 299 美元 / 100 台 UDID | 前者常被封，后者要收集 UDID，都不划算 |

打包发人的一条命令（ipa 有了之后）：

```bash
node tools/pack-share.js      # → dist/Alpha-体验包.zip（含 Alpha-unsigned.ipa + 安装说明.txt）
```

完整说明见 `docs/分享给别人.md`，压缩包里那份纯文本是 `docs/安装说明-iOS.txt`。

## 和安卓版的差异（已知，不是 bug）

| 项 | 说明 |
|---|---|
| 通达信 TdxQuant | 走原生 TCP + 本机 Python 桥调 DLL，手机上（含安卓）都没有；`/api/tdx` 直接回 `ok:false`，行业/五档由扶摇 + 东财顶 |
| DeepSeek 浏览器窗口 | 桌面版是独立窗口，手机版没有；`/api/deepseek` 回 `ok:false`，去设置里填 API |
| 同花顺板块页 | 要解析 GBK 表格，手机版没做，板块榜走新浪兜底 |
| 返回键 | 没有实体键：**左边缘往右滑** 触发页面的 `appBack()`，页面里的关闭按钮照旧 |
| 状态栏 | 固定浅色字（App 深色优先）。页面切到浅色主题时状态栏字会看不清 |

## 排错

| 现象 | 先看这里 |
|---|---|
| 白屏 / 一直转圈 | 本地服务没起来。Xcode 控制台看 `本地服务起不来`；再确认 www 有没有同步（`ls ios/Sources/Alpha/Resources/www`） |
| 页面能开但没数据 | 抓 `/api/ping` 是否 200；再看 `/api/fuyao` 返回的 `X-Upstream-Status` / `X-Fuyao-Code` |
| 全站行情空、提示东财不可达 | 跟安卓同一个结论：`push2*.eastmoney.com` 按出口 IP 掐，换网络；已做熔断 |
| 装完闪退 | 签名用的 entitlement 不对（免费账号不支持某些 capability）。本项目没开任何 capability，正常不会 |
| 7 天后打不开 | 正常，免费证书过期，重签一次 |

## 改了网页之后

```bash
node ios/scripts/sync-assets.js      # 必须在构建前跑，否则打进去的还是旧页面
```
这点跟安卓 `build.gradle.kts` 里的 `preBuild` 同步是同一个道理：改完 `index.html`
直接打包、跑的还是上一版 —— 这种坑最难查，所以两边都做成强制的。
