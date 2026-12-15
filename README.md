<div align="center">
  <img src="ios/Sources/Alpha/Resources/Assets.xcassets/AppIcon.appiconset/icon-1024.png" width="120" alt="0-1">

  # 0-1

  一个自己天天在用的 A 股选股 / 看盘工具，手机装个 APK 就能跑。

  <p>
    <a href="https://github.com/huangJUN6666/0-1/releases/latest"><img src="https://img.shields.io/github/v/release/huangJUN6666/0-1?style=flat-square&color=ff4d4f&label=release" alt="release"></a>
    <img src="https://img.shields.io/badge/platform-Android%208.0%2B-3ddc84?style=flat-square&logo=android&logoColor=white" alt="platform">
    <img src="https://img.shields.io/badge/data-本地计算%20%C2%B7%20不上传-2f81f7?style=flat-square" alt="local">
    <img src="https://img.shields.io/github/last-commit/huangJUN6666/0-1?style=flat-square" alt="last commit">
  </p>

  <p>
    <a href="https://github.com/huangJUN6666/0-1/releases/latest"><b>下载最新版 APK</b></a>
    &nbsp;·&nbsp;
    <a href="https://github.com/huangJUN6666/0-1/releases">全部版本</a>
  </p>
</div>

---

「0-1」这名字没什么玄机，就是从 0 到 1：以前看盘全靠感觉，后来想着，不如把那些“我觉得这票要涨”的理由一条条写下来，让程序替我盯着。

所以它做的事很简单——**把选股逻辑摊开给你看，条件自己改，权重自己调，每一分怎么来的都能点开看**。行情在手机上直接拉、直接算，不经过我的服务器（我也没服务器）。

## 选股

- 评级从 D 到 SSS 一共七档，颜色从冷到热，扫一眼就知道今天池子里谁强谁弱。
- 打分用八个因子：情绪、人气、趋势、量能、资金、消息、估值，还有一个玄学。对，玄学也算分，不过权重封顶 5%，图个乐，别当真。
- 条件、权重都能改。改完保存，每天收盘它会自动记一期，第二天拿真实行情结算“次日表现”——哪套参数好用，翻历史就知道。
- 在历史里翻到某一期，想看看“按我现在的系数重算会选出谁”，点一下就重算。
- 手里有现成的策略文件也能直接导进来：PTrade 的 `.py` 丢进去，AI 帮你翻译成条件；或者贴一份规则 JSON、一份股票名单（txt / csv），导入完会多出一个自己的池子。

## 看盘

- 全市场涨跌结构、涨停跌停、情绪温度，开盘先看这一页。
- 板块资金、连板梯队：几板、谁封的、封单多少，都在这儿。
- 个股日 / 周 / 月 / 年 K，全市场 5000 多只本地缓存，点开就有，不用等。
- 分时图让同花顺和东财互相兜底，哪边挂了自动换另一边。
- 选股页顶上还挂着金十和财联社的快讯，外盘和 A 股的电报并排看。

## 策略与自选

- 自选池，放自己跟踪的票。
- 策略池一排摆开：A+B、A+C、A+D、A+E、B+1、B+2，还有四模式——一进二、弱转强、主弱转强、首板。涨停之后怎么接力，那排“涨停后手”也是现成的。
- 策略交互：六爻排盘，推下一个交易日。纯娱乐，别拿它当买卖依据。
- 策略前瞻会回头对账：玄学榜前三，T+3 到底涨没涨。

## 复盘和研究

- 龙虎榜：东财主榜、同花顺补名单、淘股吧补讨论，三边合起来看，席位明细也在。
- 异动监控：未来十日还能涨多少算安全、有没有踩严重异动、是不是重点监控，一页查完。
- 个股查询：随便输个代码，看它近十个交易日的真实涨幅。
- 因子拆解：一只票为什么是这个分，点开就是每个因子给了多少、依据是什么。
- 涨跌复盘、板块中心、短线精灵，盘后过一遍差不多够用。
- 玄学择时：周易、六爻、梅花三套本地起卦；不想进池子，玄测里单独给一只票起一卦也行。
- 模拟炒股：多账户、T+1、佣金按万 2.5 算，有净值曲线，还能挂自动交易。亏了不心疼，赚了也别当真。

## 零碎的

- AI 解读接 DeepSeek 或者自己的接口，它能读到你当前的条件和命中的票；不想花 token，里面也有 DeepSeek 网页版入口。
- 三套主题：夜间、日间、护眼。半夜看盘用夜间，白天用日间，盯久了换护眼。
- 数据源：新浪、东财、同花顺、腾讯、扶摇、Tushare、TickFlow、TdxQuant。新浪不用 Key 就能跑全市场，其他的在「设置 → 数据源」里自己填。
- 桌面版还有个「赚钱信息集合」，把几个平台的信息流和记账放一块；手机版没接这套采集接口。

## 下载安装

去 [Releases](https://github.com/huangJUN6666/0-1/releases/latest) 下最新的 `0-1-android-A-x.y.z.apk`，Android 8.0 以上都能装。第一次装需要允许「安装未知来源应用」，打开就能用，不用注册。

## 关于更新

每次启动它会去仓库看一眼 `version.json`：

- 版本低于 `min`：直接拦下，提示去下新版，进不了主界面；
- 低于 `latest`：弹一句有新版本，不耽误用；
- 断网或者读不到：照常放行，离线也能用。

发新版只要在 GitHub 上发个 Release，`version.yml` 会自动改好 `version.json`，旧版下次启动就会被拦下。

## 免责

只供个人学习和技术研究，不构成任何投资建议。

行情都来自第三方公开接口，准不准由数据源方负责。照它操作亏了钱，自己扛。
