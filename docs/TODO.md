# 交接：0-1 待办清单

> 生成时间：2026-11-09 11:44 · 页面 **v1.5.63**（逻辑日志降噪）
> · 桌面 `dist/0-1.exe` / `dist/0-1-A.exe`（v1.5.63）
> · 安卓 / iOS 仍是上一版 `1.5.58`（用户要求「其他不动」）：`dist/0-1-android-1.5.58.apk`（versionCode 27）、`dist/0-1-ios-1.5.58.ipa`
> · 给下一个接手的人 / 模型看。

## 0. 环境与命令

| 事项 | 命令 / 路径 |
|---|---|
| 页面（唯一产品文件） | `index.html`（约 1.24 MB，`<style>` + 一个 `<script>`，1.72 万行） |
| 行情适配层 | `data.js`（`window.AlphaData`） |
| 桌面本地服务 | `PORT=5399 node server.js`（5173 是 exe 默认端口，开发别抢） |
| 打包 exe | `node build-exe.js` / `node build-exe.js --a` → `dist/0-1.exe`、`dist/0-1-A.exe` |
| iOS 工程 | `ios/`（Swift，WKWebView + 本地服务），构建前必须跑 `node ios/scripts/sync-assets.js` |
| iOS 构建路线 | A `xtool dev`（WSL）/ B XcodeGen+Xcode（Mac）/ C `.github/workflows/ios.yml`（GitHub Actions） |
| Windows 签名 ipa | iloader（`nab138/iloader`，开源 GUI）或 zsign；详见 `ios/README.md` |
| 打包安卓 | `cd android && JAVA_HOME="D:/AndroidStudio/android-studio/jbr" ./gradlew assembleRelease --offline` |
| 安卓产物 | `android/app/build/outputs/apk/release/app-release.apk` |
| 页面 → 安卓 assets | **构建时自动**（`app/build.gradle.kts` 的 `preBuild` 挂 `syncWebAssets`），不用手动 cp |
| 手机视口回归 | `PP_BASE=http://127.0.0.1:5399 node tools/mob-check.js` |
| 玄学面板回归 | `node tools/xy-hc.js`（手机全链路）/ `node tools/xy-desk.js`（桌面）/ `node tools/xy-misc.js`（回看） |
| 全站扫溢出 | `node tools/sweep.js 390x844` / `node tools/sweep.js 1440x900` |
| 模拟盘回归 | `PP_BASE=http://127.0.0.1:5399 node tools/pp-logic.js` / `pp-test.js` / `pp-viewports.js` / `pp-init.js`（本金） |
| 自动交易引擎 | `node tools/auto-test.js`（**必须 `node server.js` 跑，别打 exe**：exe 里 JS 被混淆，`autoTick` 取不到；脚本自己起服务也行，`AUTO_TEST=1`） |
| 自动交易面板 | `PP_BASE=http://127.0.0.1:5403 node tools/auto-ui.js`（要带 `AUTO_TEST=1 ALPHA_NOOPEN=1` 的服务） |
| exe 端自动交易 | `EXE_BASE=http://127.0.0.1:5400 node tools/exe-auto.js`（只查 DOM，exe 上唯一可行的写法） |
| 弹层对比度 | `PP_BASE=http://127.0.0.1:5399 node tools/pp-modal-theme.js`（建账户弹层 × 3 主题） |
| 打包版自检 | `node tools/exe-ver.js`（读侧栏版本号 / 顶栏本金 / ＋ 按钮；exe 里 JS 混淆过，取不到内部函数） |
| 换 ipa 里的网页 | `node tools/ipa-patch.js <in.ipa> <out.ipa> <本地文件>:<包内路径> [...]` |

**跑内部函数类测试（`pp-logic` / `pp-test` / `pp-init`）必须用 `node server.js`，不能打 exe**
—— exe 里的脚本经过混淆，`ppBuy` / `ppLoad` 这些名字全被改掉，一取就 `is not defined`。
exe 只适合查「用户看得见的东西」（DOM 文本、布局）。

改完页面**必须**做一次语法检查（没有构建步骤兜底）：

```bash
node -e "const fs=require('fs');const s=fs.readFileSync('index.html','utf8');
const m=[...s.matchAll(/<script>([\s\S]*?)<\/script>/g)];let ok=true;
m.forEach((x,i)=>{try{new Function(x[1])}catch(e){ok=false;console.log('FAIL',e.message)}});
console.log(ok?'OK':'BAD')"
```

发版三件套（漏一个就卡校验）：`APP_VER` + `VER_ORDER` 追加 + `VER_TTL` 登记。
安卓侧同步 `android/app/build.gradle.kts` 的 `versionCode` / `versionName`。

---

## 0.5 正在做（iOS）

- [x] **iOS 版编译通过，出包了**（2026-11-08 22:52）：GitHub Actions + `macos-15`，产物
      `dist/Alpha-unsigned.ipa`（4.2 MB，`com.shenxiandao.alpha` / 1.6.0 / arm64 / 最低 iOS 15），
      体验包 `dist/Alpha-体验包.zip`。仓库 <https://github.com/huangJUN6666/alpha-selector>（私有）。

      **两个坑，下次别再踩**：
      1. `runs-on: macos-13` 已于 2025-12-04 退役、`macos-14` 于 2026-11-02 退役 ——
         前者会**永远排队**（24 小时后自动取消，看起来像卡死），后者直接报「机型不支持」。
         现在用 `macos-15`，一推就有机器。
      2. workflow 带 env 跑一次 `sync-assets.js`、xcodebuild 的 preBuild 又**不带 env** 跑一次，
         第二次拿 `ci/` 的脱敏版把刚注入的 Key 冲成空串。脚本里已加「目标已带 Key 就不覆盖」。

      首轮编译只报 4 个错（`??` 的优先级比 `>` 高 / `.upper()` 不存在 / `CFStringEncodings`
      里没有 ISO-8859-1 这一项），改完一次过。装机步骤见 `ios/README.md`。

- [x] **修「装了新包还是没历史」**（2026-11-08 23:24）：根因是 `Store.seed()` 只在
      `store.json` **不存在**时才铺 preset —— 装过一次之后，包里再怎么改配置都不生效。
      这条对所有「往包里塞数据」的改动都成立，不只是历史。
      现在 preset 带一个 `_presetVer` 指纹（内容 + 合并算法版本），`Store.init()` 里比对，
      不一样就把新增的补进来；`storeApi` 的写入口也走同一套合并，防止页面补录超时后
      把刚并进来的冲掉。**改合并规则必须同时改指纹里的算法版本号**，否则装过中间版的人
      不会重跑，旧的坏记录会一直留着。

- [x] **首启配置改为「内置 Key、打开就能用」**（2026-11-08 21:58）：`ios/scripts/sync-assets.js`
      默认把 `android/…/preset-*.json` 里的真 Key 打进包，`--scrub` 才输出空 Key 版；
      构建机走 `FUYAO_KEY` / `TDX_KEY` / `DEEPSEEK_KEY` 三个 Secret 注入，仓库里不放明文。
      有 Key 时顺手把 `alpha.datasource.type` 置 `multi` —— 默认值是 `sina`，不置的话装完
      还得手动点一次组合模式，违背「打开就能用」。DeepSeek 的 Key 不进包（按量计费，
      发出去等于替别人付钱），地址和模型留着，用户填个 Key 就能问。详见 `docs/iOS-内置说明.md`。

- [x] **首启配置瘦身 + 保证数据实时**：剔掉 `alpha.history`（策略历史）、`alpha.b2store`（复盘记录）、
      `alpha.namemap`（旧版遗留的行情缓存，页面早就不读），preset 从 374 KB 降到 2 KB。
      装的人打开看到的是当下盘面，不是上一手留下的快照。

- [x] **去模板化注释**（提交 `b424b55`）：6 个 Swift 文件全部重写注释，删掉大段设计说明、
      星号对齐全角排版、教程口吻，只在不显然的地方留一两句短注。用 tree-sitter 剥掉注释后
      逐字节比对，代码零改动（只有两句用户可见的报错文案措辞微调）。

- [x] **分发/装机文档**：`docs/分享给别人.md`（巨魔版本对照 + 免费签名 + TestFlight 三条路）、
      `docs/安装说明-iOS.txt`（塞进压缩包给朋友看的纯文本）、`tools/pack-share.js`
      （`node tools/pack-share.js` → `dist/Alpha-体验包.zip`，含 ipa + 说明，已用假 ipa 跑通）。
- [x] **GitHub 网络恢复了**（2026-11-08 21:20 实测 `github.com`/`api.github.com` 均 200，
      早先是超时）—— 路线 C 因此可行，是当前最快的出 ipa 方式。本机无 git 身份、无 gh CLI、
      无凭据，推送需要用户自己的仓库/账号。

## 1. 已做完（v1.5.51 ~ v1.5.63，别重复修）

- [x] **v1.5.63：逻辑日志降噪**。原来一轮写 5 行（轮询 + 每只持仓 + 建仓），一天两千多行，`TRACE_MAX=800` 的内存窗口会把早上「为什么买」挤掉。改成：持仓只在浮盈相对上次记录动 1.5 个百分点 / 涨停·可卖·加仓·持有天数变了 / 安静 10 分钟时写；轮询 5 分钟一条；同一句话 10 分钟内连着重复只留第一条。面板加「只看决策」（`TRACE_DEC` 白名单 + `?only=dec`）。**坑**：第一版按 `Math.floor(gain)` 分档，价格在 0% 附近抖会 -0.03/+0.06 反复跨档，8 轮写 17 行，改成差值 1.5 个百分点后 6 行。详见 `docs/notes.md` 第 98 节。

- [x] **v1.5.62：自动账户并入模拟盘**。引擎在服务端记账（`data/auto.json`），
      模拟盘读的是 localStorage，两套账 → 顶栏「自动 3/3」亮着、持仓区却是「空仓」。
      把服务端那份镜像成一个只读账户挂进账户下拉（`id='auto'`，排最前），
      形状对得上，`ppPositions/ppTotals/ppRenderLog/ppCurveSvg` 一行没改。
      只读靠四处闸门：`ppSave` / `ppRollover` / `ppBuy` / `ppReset` 见 auto 就返回。
      **坑**：`ppLoadAcc` 里「activeId 不存在就回退」要查 `PP_ACC_LIST()` 而不是
      `PP_ACC.accounts`，否则切过去会被踢回主账户；`ppRenderAccBar` 原来只在初始化画一次，
      要在 `auRefresh()` 里重画，且 `PAPER` 得换成新镜像。详见 `docs/notes.md` 第 97 节。

- [x] **v1.5.61：今日破例买入 + 逻辑日志**。用户 11 点才开软件，想过窗口当天建仓。
      标记存 `AUTO.force`（**日期字符串**，不是布尔）—— 一开始挂 `AUTO.day.force`，
      被 `autoRollDay` 重建 day 时吞掉了；顶层 + 日期比对，天然「只限今天」。
      `POST /api/auto/force` 设完清 `AUTO.last` 再跑一轮（绕开 45 秒节流）；
      面板底部琥珀色按钮只在「开着 + 有空位 + 已过窗口」时出现。
      应急不改代码的办法：临时把 `buyTo` 改成 `14:57`，买完改回 `10:00`。
      逻辑日志 `autoTrace()`：持仓状态 / 候选股逐个死因 / 命中哪条卖出规则，
      内存 800 行 + 按天落盘 `data/trace/YYYY-MM-DD.log`，`GET /api/auto/trace`，
      面板「逻辑日志」折叠区展开才拉。详见 `docs/notes.md` 第 96 节。

- [x] **v1.5.60：连接诊断重试 + 人话提示**。用户问「为什么有两个不可达」——
      前两条其实是同一个域名 `push2.eastmoney.com`（行情列表 / 板块），一起被掐。
      实测：TLS 握手成功、请求发出后被 RST，Node 报 `socket hang up`；同一 URL
      每 25 秒打一次，成功率约 1/3，失败成簇出现，等 2 分钟自己恢复。换 UA / Referer /
      TLS 版本 / 密码套件 / HTTP2 / 镜像域名全试过，一样被掐 —— 是对方按频率限制。
      `/api/probe` 改成连打三发（间隔 700ms，单发超时 4.5s），任一发通即可达；
      返回多 `tries` / `hint` 两个字段，页面把 `socket hang up` 翻成
      「对方直接断开连接（风控/限流），重试 3 次都没通」，重试才通的标「（第 2 次才通）」。
      `data.js` 本来就有十分钟熔断，东财被掐不影响使用（行情走新浪、板块走同花顺）。
      详见 `docs/notes.md` 第 95 节。

- [x] **v1.5.59：模拟盘自动交易（服务端引擎 + 面板）**。引擎写在 `server.js` 里
      （`autoTick`，买入窗口 15 秒一轮、其余 45 秒），**页面关掉照跑**；六爻榜单由页面
      `auXYTop()` 算好 `POST /api/auto/plan` 推给服务端（断卦代码只在 `index.html`，
      不抄第二份）。规则：AB/AC/AD 各选一只、前五里挑第一个当日涨幅没摸过 5% 的；
      100 万三只平分；跌 5% 加仓 20 万（同日同股一次）；涨停且 ≥7% 卖、不涨停 ≥9% 卖、
      涨停但只赚 5% 留到次日 10:30 前没封板就卖、持满 3 个交易日第 4 日 9:40 清仓；
      卖掉当天补一只，保证一直 3 只。**两个坑**：`built` 要把昨天留下的仓位算进去
      （否则卖完补不回来）、`day.sold` 防止清仓后前脚卖后脚买回。
      `node tools/auto-test.js` 10 段 0 错误；`tools/auto-ui.js` 7 段 0 错误；
      新增 `tools/exe-auto.js` 查 exe 上的 DOM，两个 exe 都 0 错误。
      只出 `dist/0-1.exe`（`48f1c3c6…`）与 `dist/0-1-A.exe`（`54feef67…`），
      安卓 / iOS 按用户要求不动。详见 `docs/notes.md` 第 94 节。

- [x] **v1.5.58：模拟账户可自定义本金**。默认本金 10 万 → **200 万**；`＋` 不再弹
      `prompt()` 问名字，改成一个弹层同时填「账户名 + 本金」，带 6 个常用档位
      （10 / 50 / 100 / 200 / 500 / 1000 万）和 1 千 ~ 10 亿的校验；「重置」也走同一弹层
      （reset 模式，只问本金，顺带清空持仓成交）。顶栏和总资产卡片的「初始」改成读
      账户自己的 `init`，多账户各自独立。
      `node tools/pp-init.js` 12 段全绿；新增 `node tools/pp-modal-theme.js` 查弹层三套
      主题对比度（36 项，最低 3.58，全过）；`pp-logic` / `pp-test` / `pp-viewports` /
      `mob-check` 全部 0 错误。三端同版：exe / apk（versionCode 27）/ ipa 都已出包并验过
      包内 `index.html` 与根目录 md5 一致。详见 `docs/notes.md` 第 93 节。

- [x] **v1.5.58：新增 `tools/ipa-patch.js`**。本机没有 macOS / Xcode，改完网页想立刻拿到
      能装的 ipa，只能把 ipa 当 zip 拆开替换 `Payload/Alpha.app/www/` 再写回去。
      自己实现 zip 读写（零依赖），自带逐字节回读校验。**关键坑：写回必须用
      `zlib.deflateRawSync`**，用 `deflateSync` 会带 zlib 头，每个条目读回来都是
      `invalid stored block lengths`（而条目边界是对的，特别容易误判成偏移算错）。
      `python zipfile.testzip()` 现在返回 `None`。

- [x] **v1.5.57：安卓图标换成跟 iOS 一样的那张**。素材只认 `ios/.../AppIcon.appiconset/icon-1024.png`，
      生成 `ic_launcher` / `ic_launcher_round` / `ic_launcher_foreground` 三套共 15 个文件
      （`node tools/make-android-icon.js --preview`），`colors.xml` 底色对齐成 `#0E121F`。
      `node tools/icon-check.js` 7 段全绿（含 APK 内 15 张图标像素比对）。桌面 exe / 页面未动。
      详见 `docs/notes.md` 第 92 节。

- [x] **v1.5.56：给 iOS 壳认门牌**。`index.html` 顶部加 `IS_IOS = /AlphaIOS/.test(navigator.userAgent)`，
      与 `IS_ANDROID` 合成 `IS_APP`；原来 4 处 `IS_ANDROID` 判断 + 1 处 `mob` 正则改成认 `AlphaIOS`。
      安卓侧行为一字未变（`AlphaAndroid` 仍然命中），改完已重打 APK 并验过 versionCode 25。

- [x] 安卓 `/api/cls`（财联社）：`ApiProxy.cls()` 补签名路由；此前手机上 `fetch('/api/cls')` 一直 404。
- [x] 快讯面板 Tab 被裁：`.j10-tabs{order:-1}`、`.j10-pop-hd{order:-2}`。
- [x] 手机字号：选股列表 14/14.5、板块中心 13.5/14、策略池芯片 12.5。
- [x] 自选页工具栏收紧（汇总 53→35px 单行）、图标条 `order` 错位、分组 `×` 常显。
- [x] 分组改名：520ms 长按（手机上双击不可靠）。
- [x] 安卓端不再自动弹新手引导（桌面保留）。
- [x] 个股详情抽屉 88vh（主页面早就是 88，安卓包是旧 assets 导致 44）。
- [x] **快讯面板卡死**（v1.5.52）：`.j10-pop` 缺 `overflow:hidden`、`.j10-cols` 缺
      `min-height:0` + `grid-template-rows:minmax(0,1fr)` → 24 条快讯 1803px 全糊在
      面板外面且不能滚。详见 `docs/notes.md` 第 86 节。
- [x] **「怎么用」整格从 APP 抽屉删掉**（v1.5.52）：`data-guide-entry` + `IS_PHONE`；
      `guideInit()` 也改判 `IS_PHONE`（局域网手机浏览器同样不弹）。
- [x] **iOS 工程从零搭起来**（v1.6.0-ios）：`ios/` 下 Swift 源码（WKWebView 壳 + 本地 HTTP 服务 +
      全部 /api 路由 + 日K缓存）、SPM/xtool/XcodeGen 三个构建入口、GitHub Actions workflow、
      图标与首启配置同步脚本。`index.html` 只加了 `IS_IOS`/`IS_APP` 判断（安卓行为不变）。
- [x] **玄学面板吸顶表头「穿模」**（v1.5.55）：`.xy-head` 底色原来是
      `linear-gradient(--panel-2 72%, rgba(--ink,.9))`，最后 28% 只有 90% 不透明，
      滚过去的行从那里透出来；`.xy-body` 的 padding 又在表头上方留了一条缝
      （滚动容器里内容在 padding 区照样画）。表头改成两个实色渐变、body 上 padding 归零。
      详见 `docs/notes.md` 第 90 节。
- [x] **三法合参三颗 / D1 D2 D3 点不动**（v1.5.55）：它们原来一个 `<span>` 一个 `<div>`，
      纯展示。现在三颗带 `data-hcsys`（点了换这一只票的体系，加了一条「只重断一只、
      不重算整榜」的快路径 + `XY.sysDirty` 回榜单重排），日卡改 `<button data-xydc>`
      （点了滚到那一屏）。
- [x] **手机上单击榜单行等于没反应**（v1.5.55）：底部详情抽屉 z 78 被玄学面板 z 80
      压住，单击只改了行底色。手机改成单击直接进详情（桌面仍是单击联动右侧、双击进详情）。
- [x] **面板比数据先打开会永远空榜**（v1.5.55）：先点开时涨停历史还没回来，A+B 池是空的，
      面板只写一句提示、数据到了也不动。现在 `applyZtHist()` 末尾 `xyWake()` 自己补算。
- [x] **三法合参那三颗居中放大**（v1.5.55）：手机上结论居中、三颗等宽铺满（12.5px/15.5px），
      日卡从 4 列改 3 列 + 综合占一整行。
- [x] **组合模式刷新 65 秒 → 2~4 秒**（v1.5.54）：`loadMulti` 原来串着等
      东财 9s + 东财行业 9s + TdxQuant + TickFlow 20s。改成主源并行竞速
      （扶摇/东财同时发、谁先合格用谁、总预算 6.5s）+ 每家熔断 10 分钟 +
      补数据各自 0.7~1.2s 到点就跳。分阶段耗时记在 `COMBO_STAT.ms`。
      回归脚本 `tools/src-timing.js`。详见 `docs/notes.md` 第 88 节。
- [x] **同花顺（扶摇）开箱即用**（v1.5.54）：`data.js` 加 `SEED_KEYS`
      （扶摇 / TickFlow / TdxQuant），默认值直接带 Key，`autoPickSource` 自动接成组合。
      优先级：localStorage > `data/secrets.json` > SEED_KEYS。组合名改「同花顺优先」。
- [x] **设置里「配置备份」整页删除**（v1.5.54）：导航按钮 + section + 四条绑定一起删
      （只删 DOM 不删绑定会让整段脚本从那里断掉）。详见 `docs/notes.md` 第 89 节。
- [x] **快讯面板「没办法收起来」**（v1.5.53）：真凶是安卓的**粘性 hover** ——
      `.j10:hover .j10-pop` 和 `.j10.open .j10-pop` 并列，点完叉 `:hover` 还挂着，
      面板原地不动；返回键/左滑只摘 `.open`，所以三条路一起失效。
      hover 规则已包进 `@media (hover:hover) and (pointer:fine)`，触屏再挂 `.j10.no-hover`
      兜底；叉从 22px 放大到 30×30。详见 `docs/notes.md` 第 87 节。
      回归脚本：`tools/j10-close.js`（真手指）/ `tools/j10-hover.js`（桌面鼠标）。

---

## 2. 待做（按优先级）

### P0 · 真机验证（本轮只做了逻辑与模拟器级验证）

-1. **东财两条「不可达」不用再查了**：是这条网络到 `push2*.eastmoney.com`
   的连接被掐（TLS 通、请求发出、对端 missing close_notify），不是代码。
   换网络才会好；已做熔断，不再拖慢刷新。
0. **快讯面板能不能收起来**（v1.5.53 的主修）：点开面板 → 点右上角叉 / 再点条子 /
   左滑返回，三条路都要真的收起。若仍收不起来，先看机器是不是把 `(hover:none)` 报成 false。
1. **财联社签名是否被上游接受**：`ApiProxy` 的 `sha1→md5` 与 node 版逐字段对齐，
   但没在真机上跑过。装 `dist/0-1-android-1.5.55.apk` → 打开选股页 → 点顶部快讯条
   → 看「财联社电报」Tab 是否有 20 条。若为空，先看 `adb logcat | grep -i "js "`。
2. **长按改名手感**：520ms 是否偏长/偏短；软键盘弹出后 `blur` 保存是否符合预期。

### P1 · 通达信在手机端用不了（不是 bug，是架构）
`TdxQuant` 走原生 TCP，桌面版靠本机 Python 桥调 `libTdxAiData.dll`。
APK 里没有 Python，`/api/tdx` 直接返回 `ok:false`（见 `ApiProxy.java` 的 case）。
它原本补的「行业 / 五档 / 内外盘」在手机上由 扶摇 + 东财 顶，东财连不上时
行业会缺一列 —— 这是已知缺口，别当成 bug 去修。

### P1 · 自选页仍可再省一行

现在 `.watch-bar` 三行 108px（chips / 输入+搜索+2 图标 / 剩 4 图标）。
**合并输入框**可省一整行：`#watchInput` 输入 6 位数字 → 回车加入自选；否则当搜索词
实时过滤 `WSTATE.q`。要改 `#watchAdd`、`#watchSearch` 两处绑定（约 40 行），
保留 ＋ 按钮做「显式添加」。风险：用户习惯两个框，需要在 placeholder 上写清楚。

### P1 · 板块中心顶部 5 张卡在手机上占半屏

`最强板块 / 最弱板块 / 板块红绿 / 板块成交额 / 中位涨跌` 单列排开约 450px，
390×844 上列表要滚一屏才看得到。建议 ≤900 时收成「两列 + 可折叠」，
或只留「最强/最弱」两张，其余并进一行摘要。

### P2 · 死代码：旧「配置弹窗」整块（约 150 行）

`readForm` / `setTab` / `testConn` / `applyConn` 各定义两次：

| 旧（被覆盖，死） | 新（真正生效） |
|---|---|
| 14598 `setTab`、14608 `readForm`、14648 `testConn`、14714 `applyConn` | 21168 `setTab`、21099 `readForm`、21112 `testConn`、21145 `applyConn` |

旧的依赖 `#srcTabs` / `.src-pane` / `#emLimit` 那套 DOM（已不存在）。
**删之前**先确认 `#srcTabs`、`#emLimit`、`#cuUrl` 这些 id 在 HTML 里真的没有；
删完跑一遍语法检查 + 打开「设置 → 数据源」点一次「保存并检测」。

### P2 · 新浪跌幅板块个别「领涨股 0.00%」

板块行渲染在 `bdRow()` / `['领涨股', lead …]` 附近（约 20180 与 18057）。
现象：跌得多的板块里，领涨股那一格偶尔是 `—` 或 `0.00%`。
怀疑是新浪板块榜返回的 `lead` 字段为空时兜底成了第一只成分股，而那只正好是跌的。
需要抓一次真实返回确认，再决定「留空显示 —」还是「按涨幅取成分股第一名」。

### P3 · 看盘「连板梯队」/ 复盘「涨停池」点票仍走 `pickStock()`

`pickStock()` 会跳回选股页，把当前页面的上下文（正在看的梯队/池子）丢掉。
v1.5.48 已经把「榜单/池子点票 → 抽屉里的详情」做在别处（notes 第 83 节），
这两处没跟上。改法：换成 `sdOpen(code)` 那套抽屉，别切视图。
位置：约 18148（`pickStock(b.dataset.bdc)`）、20283（`pickStock(b.dataset.rvc)`）。

### P3 · 仓库卫生

根目录堆了 40+ 张 `_bd_*.png`、`_probe*.js`、`index.html.bak-*` 等调试残留。
`index.html.bak-*` 有 5 份（含 1.2 MB 级），删之前确认没有回滚需求。

---

## 3. 已知坑（改之前先读）

1. **单文件、无构建**：所有 CSS/JS 都内联在 `index.html`，没有 source map。
   改错一个 `</div>` 不会报错，只会让整块布局塌掉 —— 改结构后数一遍
   `div open/close` 是否相等。
2. **flex 里的百分比高度**：`.pp-curvebody{height:100%}` 在父级 `height:auto` 时塌成 0，
   必须 `position:relative` + 子元素 `position:absolute;inset:0`（模拟盘曲线踩过）。
3. **`.rv-box` 在手机上被全局写成 `height:330px`**：这是全站手机端的固定卡片高度约定，
   不是 bug。新页面要用 `.rv-box` 就先覆盖高度。
4. **安卓 WebView 没有 hover**：所有靠 `:hover` 显示的操作（分组 `×`、快讯「最新 ›」）
   在手机上等于不存在，必须另给常显或长按。
5. **5173 被 exe 占着**：开发用 5399，测试脚本用 `PP_BASE=` 切端口。
   跑之前 `curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:5399/index.html` 确认是 200。
6. **版本闸门**：`VER_TTL` 里**旧行不许删**，删了老包查不到自己的截止日；
   `MIN_VER` = `APP_VER` 往前数第二个，靠 `VER_ORDER` 自动算。
