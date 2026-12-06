/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
import Foundation
import CryptoKit

// api 路由，对应 android 版 ApiProxy.java。
// 返回给页面的 JSON 结构必须跟 server.js 完全一致，前端一行不改；上游 URL、Referer、UA 也照抄。
// 任何一路挂掉只回 {"ok":false,...}，别让整块面板白屏，页面那边有多源兜底。
//
// 提醒：Swift 的块注释可以嵌套，注释正文里不要出现斜杠加星号的组合，
// 否则会把注释再开一层，后面整段代码全被吃掉，报错还指在几百行以外。
final class ApiProxy {

    static let ver = "1.6.9"

    private static let probeOK = [
        "eastmoney.com", "gtimg.cn", "10jqka.com.cn", "51ifind.com",
        "aicubes.cn", "tushare.pro", "sinajs.cn"
    ]

    private let store: Store
    private let kline: KLine
    private let lhb = Lhb()

    private let lock = NSLock()
    private var snapRows: [[String: Any]] = []
    private var snapAt: Double = 0
    private var vol5: [String: Any]? = nil
    private var vol5At: Double = 0

    init(store: Store, kline: KLine) {
        self.store = store
        self.kline = kline
    }

    private func now() -> Double {
        return Date().timeIntervalSince1970 * 1000.0
    }

    // MARK: - 入口

    func handle(path: String, query: String, method: String, body: Data,
                headers: [String: String], res: HttpResponse) {
        let q = Http.query(query)
        do {
            switch path {
            case "/api/ping":     try ping(q, res); return
            case "/api/state":    try state(res); return
            case "/api/quit":     res.json(200, "{\"ok\":true}"); return
            case "/api/probe":    try probe(q, res); return
            case "/api/em":       try em(q, res); return
            case "/api/emzt":     try emzt(q, res); return
            case "/api/sina":     try sina(q, res); return
            case "/api/snap":     try snap(res); return
            case "/api/kline":    try klineApi(q, res); return
            case "/api/idx":      idxApi(q, res); return
            case "/api/dk":       dkApi(q, res); return
            case "/api/heavy":
                // 全市场扫描要逐只读五千多只的日K：桌面靠 data/kline 的全市场缓存几秒搞定，
                // 手机只缓存用户看过的票，扫不动。如实说明，别给空表让人以为今天没异动股。
                res.json(200, "{\"ok\":false,\"data\":[],\"scanned\":0,\"error\":\"手机版没有全市场日K缓存，严重异动请在电脑版看；「重点监控」里那几只照样能算\"}")
                return
            case "/api/lhb":      lhb.lhb(q["date"], q["refresh"], res); return
            case "/api/lhb/seats": lhb.seats(q["code"], q["date"], q["refresh"], res); return
            case "/api/vol5":     try vol5Api(res); return
            case "/api/sinaboard": try sinaBoard(q, res); return
            case "/api/news":     try news(q, res); return
            case "/api/embk":     try embk(q, res); return
            case "/api/flash":    try flash(res); return
            case "/api/jin10":    try jin10(q, res); return
            case "/api/cls":      try cls(q, res); return
            case "/api/store":    try storeApi(method, body, res); return
            case "/api/secrets":  try secretsApi(method, body, res); return
            case "/api/custom":   try custom(body, res); return
            case "/api/ai":       try ai(body, res); return
            case "/api/tushare":  try tushare(body, res); return
            case "/api/ths":      try ths(body, res); return
            case "/api/thsboard", "/api/thsstocks":
                /* 同花顺板块页要解析 GBK 表格，手机版先不做：板块榜有新浪兜底 */
                res.json(200, "{\"ok\":false,\"error\":\"手机版暂不支持同花顺板块，已自动改用新浪\"}")
                return
            case "/api/deepseek", "/api/ds/status", "/api/ds/ask":
                res.json(200, "{\"ok\":false,\"error\":\"手机版没有独立的 DeepSeek 浏览器窗口，请到「设置 → AI」填 API\"}")
                return
            case "/api/fuyao":    try fuyao(body, res); return
            case "/api/tdx":
                res.json(200, "{\"ok\":false,\"stage\":\"python\",\"error\":\"TdxQuant 走本机 Python 桥，手机版用不了；手机上用新浪 / 东财 / 扶摇\"}")
                return
            default:
                res.json(404, "{\"ok\":false,\"error\":\"ios 版没有这个接口：\(ApiProxy.esc(path))\"}")
            }
        } catch {
            res.json(502, "{\"ok\":false,\"error\":\"\(ApiProxy.esc(error.localizedDescription))\"}")
        }
    }

    // MARK: - 基础

    private func ping(_ q: [String: String], _ res: HttpResponse) throws {
        let o: [String: Any] = [
            "ok": true,
            "service": "alpha-desk",   // 页面按这个名字认「服务在」
            "edition": "",             // 手机版没有内嵌密钥，不是 A 版
            "ver": ApiProxy.ver,
            "android": false,
            "ios": true,
            "windowOpen": true,
            "hbAgo": 0
        ]
        res.json(200, ApiProxy.json(o))
    }

    private func state(_ res: HttpResponse) throws {
        res.json(200, "{\"ok\":true,\"open\":true}")
    }

    private func probe(_ q: [String: String], _ res: HttpResponse) throws {
        guard let target = q["u"], !target.isEmpty else {
            res.json(400, "{\"error\":\"缺少参数 u\"}")
            return
        }
        guard let host = URL(string: target)?.host, ApiProxy.probeAllowed(host) else {
            res.json(400, "{\"error\":\"不在探测白名单: \(ApiProxy.esc(URL(string: target)?.host ?? ""))\"}")
            return
        }
        let t0 = now()
        do {
            let r = try Http.get(target, Http.h("Accept", "*/*"), 6000)
            let o: [String: Any] = [
                "ok": (r.status > 0 && r.status < 500),
                "status": r.status,
                "ms": Int(now() - t0),
                "bytes": r.body.count,
                "host": host
            ]
            res.json(200, ApiProxy.json(o))
        } catch {
            let o: [String: Any] = [
                "ok": false,
                "status": 0,
                "ms": Int(now() - t0),
                "error": error.localizedDescription
            ]
            res.json(200, ApiProxy.json(o))
        }
    }

    private static func probeAllowed(_ host: String) -> Bool {
        for d in probeOK {
            if host == d || host.hasSuffix("." + d) { return true }
        }
        return false
    }

    // MARK: - 行情转发

    private func em(_ q: [String: String], _ res: HttpResponse) throws {
        guard let p = q["p"], !p.isEmpty else {
            res.json(400, "{\"error\":\"缺少参数 p\"}")
            return
        }
        /* push2 偶尔对同一条连接 RST；主域名挂了就退到延迟行情域名 */
        var lastError: Error? = nil
        for host in ["https://push2.eastmoney.com", "https://push2delay.eastmoney.com"] {
            do {
                let r = try Http.get(host + p, Http.h("Referer", "https://quote.eastmoney.com/"), 20000)
                /* 502 / 504 也会带一段 HTML 错误页，body 非空但不是行情。
                 * 以前直接透传，前端 json 解析失败，白白多等一轮。 */
                let isJson = !r.body.isEmpty && r.body[r.body.startIndex] == 0x7B
                if r.status == 200 && isJson {
                    res.status(200).bytes("application/json; charset=utf-8", r.body)
                    return
                }
                lastError = NSError(domain: "alpha.em", code: r.status,
                                    userInfo: [NSLocalizedDescriptionKey:
                                        "东财 \(URL(string: host)?.host ?? host) 返回 \(r.status)"])
            } catch {
                lastError = error
            }
        }
        throw lastError ?? NSError(domain: "alpha.em", code: -1,
                                   userInfo: [NSLocalizedDescriptionKey: "东财行情接口没返回内容"])
    }

    private func emzt(_ q: [String: String], _ res: HttpResponse) throws {
        guard let p = q["p"] else {
            res.json(400, "{\"error\":\"只支持东财涨停池接口\"}")
            return
        }
        let ok = ["/getTopicZTPool", "/getTopicZBPool",
                  "/getTopicDTPool", "/getTopicYesterdayZTPool"]
            .contains { p.hasPrefix($0 + "?") }
        if !ok {
            res.json(400, "{\"error\":\"只支持东财涨停池接口\"}")
            return
        }
        let r = try Http.get("https://push2ex.eastmoney.com" + p,
                             Http.h("Referer", "https://quote.eastmoney.com/"), 15000)
        res.status(r.status == 0 ? 502 : r.status).bytes("application/json; charset=utf-8", r.body)
    }

    private func sina(_ q: [String: String], _ res: HttpResponse) throws {
        guard let p = q["p"],
              p.hasPrefix("/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?") else {
            res.json(400, "{\"error\":\"只支持新浪全市场行情接口\"}")
            return
        }
        let r = try Http.get("https://vip.stock.finance.sina.com.cn" + p,
                             Http.h("Referer", "https://finance.sina.com.cn/", "Accept", "*/*"), 15000)
        res.status(r.status == 0 ? 502 : r.status).bytes("application/json; charset=utf-8", r.body)
    }

    /// 全市场快照整包：新浪一页 100 条，5500 只票就是 56 个请求。
    /// 交给浏览器发等于 56 次往返；这里一次拉齐、8 秒内共享。
    private func snap(_ res: HttpResponse) throws {
        lock.lock()
        if !snapRows.isEmpty && now() - snapAt < 8000 {
            let o: [String: Any] = ["ok": true, "at": Int(snapAt),
                                    "n": snapRows.count, "rows": snapRows]
            lock.unlock()
            res.json(200, ApiProxy.json(o))
            return
        }
        var rows = snapRows
        if let fresh = try? snapBuild(), !fresh.isEmpty {
            rows = fresh
            snapRows = fresh
            snapAt = now()
        }
        lock.unlock()
        let o: [String: Any] = ["ok": true, "at": Int(snapAt), "n": rows.count, "rows": rows]
        res.json(200, ApiProxy.json(o))
    }

    private func snapBuild() throws -> [[String: Any]] {
        let per = 100, maxPage = 80, conc = 8
        var all: [[String: Any]] = []
        guard let first = sinaPage(1, per) else {
            throw NSError(domain: "alpha.snap", code: -1,
                          userInfo: [NSLocalizedDescriptionKey: "新浪快照第一页就失败"])
        }
        all.append(contentsOf: first)

        var page = 2
        while page <= maxPage {
            var batch: [[String: Any]] = []
            let lock2 = NSLock()
            let group = DispatchGroup()
            let sem = DispatchSemaphore(value: conc)
            for _ in 0..<conc {
                if page > maxPage { break }
                let pn = page
                page += 1
                group.enter()
                DispatchQueue.global(qos: .utility).async {
                    sem.wait()
                    let rows = self.sinaPage(pn, per)
                    sem.signal()
                    if let r = rows {
                        lock2.lock()
                        batch.append(contentsOf: r)
                        lock2.unlock()
                    }
                    group.leave()
                }
            }
            _ = group.wait(timeout: .now() + 25)
            if batch.isEmpty { break }
            all.append(contentsOf: batch)
            /* 有一页不满 100 条就是最后一页 */
            if batch.count < per { break }
        }
        return all
    }

    private func sinaPage(_ page: Int, _ per: Int) -> [[String: Any]]? {
        let url = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            + "Market_Center.getHQNodeData?page=\(page)&num=\(per)&sort=symbol&asc=1&node=hs_a"
        guard let r = try? Http.get(url, Http.h("Referer", "https://finance.sina.com.cn/", "Accept", "*/*"), 15000),
              r.status == 200 else { return nil }
        let txt = r.text().trimmingCharacters(in: .whitespacesAndNewlines)
        if !txt.hasPrefix("[") { return nil }
        return ApiProxy.arr(Data(txt.utf8))
    }

    // MARK: - 日 K / 量比

    // MARK: - 指数日K（异动偏离值的基准）
    // 跟桌面 server.js 的 IDX_LIST 同一套：沪市配上证综指、深市配深证成指、
    // 创业板配创业板指、科创板配科创50、北交所配北证50。
    // 这几个代码跟个股撞（000001 既是上证综指又是平安银行），所以单独开一口。
    private static let IDX_LIST: [(String, String, String)] = [
        ("sh", "sh000001", "上证指数"),
        ("sz", "sz399001", "深证成指"),
        ("cy", "sz399006", "创业板指"),
        ("kc", "sh000688", "科创50"),
        ("bj", "bj899050", "北证50")
    ]

    private func idxApi(_ q: [String: String], _ res: HttpResponse) {
        var days = Int(q["days"] ?? "") ?? 90
        days = max(40, min(400, days))
        var data: [String: Any] = [:]
        var names: [String: Any] = [:]
        for it in ApiProxy.IDX_LIST {
            data[it.0] = idxBars(it.1, days)
            names[it.0] = it.2
        }
        res.json(200, ApiProxy.json(["ok": true, "data": data, "names": names]))
    }

    private func idxNum(_ v: Any?) -> Double {
        if let d = v as? Double { return d }
        if let i = v as? Int { return Double(i) }
        if let s = v as? String { return Double(s) ?? 0 }
        if let n = v as? NSNumber { return n.doubleValue }
        return 0
    }

    /// 个股日线明细：东财给全字段，同花顺给真实成交额和换手率，两边逐字段互补。
    private func dkApi(_ q: [String: String], _ res: HttpResponse) {
        var code = (q["code"] ?? "").filter { $0.isNumber }
        if code.count > 6 { code = String(code.suffix(6)) }
        guard code.count == 6 else {
            res.json(400, ApiProxy.json(["ok": false, "error": "code 不对"]))
            return
        }
        var n = Int(q["n"] ?? "") ?? 45
        n = max(15, min(90, n))

        var map: [String: [String: Any]] = [:]
        var name = "", src = ""
        if let e = dkEm(code, n) {
            dkMerge(&map, (e["rows"] as? [[String: Any]]) ?? [])
            name = (e["name"] as? String) ?? ""
            src = "东方财富"
        }
        if let t = dkThs(code, n) {
            dkMerge(&map, (t["rows"] as? [[String: Any]]) ?? [])
            if name.isEmpty { name = (t["name"] as? String) ?? "" }
            src = src.isEmpty ? "同花顺" : src + " + 同花顺"
        }
        guard !map.isEmpty else {
            res.json(200, ApiProxy.json(["ok": false, "error": "东财 / 同花顺都没给数据"]))
            return
        }
        let keys = map.keys.sorted()
        let rows = keys.suffix(n).compactMap { map[$0] }
        res.json(200, ApiProxy.json([
            "ok": true, "code": code, "name": name, "src": src, "rows": rows
        ]))
    }

    private func dkMerge(_ map: inout [String: [String: Any]], _ rows: [[String: Any]]) {
        for x in rows {
            guard let d = x["d"] as? String, !d.isEmpty else { continue }
            if map[d] == nil { map[d] = x; continue }
            var cur = map[d]!
            for k in ["o", "c", "h", "l", "v", "amt", "amp", "chg", "turn"] {
                var isEmpty = true
                if let v = cur[k], !(v is NSNull) { isEmpty = false }
                if isEmpty, let v = x[k], !(v is NSNull) { cur[k] = v }
            }
            map[d] = cur
        }
    }

    private func dkEm(_ code: String, _ n: Int) -> [String: Any]? {
        let isSh = code.hasPrefix("60") || code.hasPrefix("68") || code.hasPrefix("9")
        let secid = (isSh ? "1." : "0.") + code
        let url = "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=\(secid)"
            + "&fields1=f1,f2,f3,f4,f5,f6"
            + "&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61"
            + "&klt=101&fqt=1&end=20500101&lmt=\(n)"
        guard let r = try? Http.get(url, ["Referer": "https://quote.eastmoney.com/"], 12000),
              let j = try? JSONSerialization.jsonObject(with: r.body) as? [String: Any],
              let d = j["data"] as? [String: Any],
              let kl = d["klines"] as? [String], !kl.isEmpty else { return nil }
        var rows: [[String: Any]] = []
        for line in kl {
            let a = line.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
            guard a.count >= 11, let close = Double(a[2]), close > 0 else { continue }
            rows.append([
                "d": a[0],
                "o": dkNum0(a[1]), "c": close, "h": dkNum0(a[3]), "l": dkNum0(a[4]),
                "v": dkNum0(a[5]), "amt": dkNum0(a[6]),
                "amp": dkNum(a[7]), "chg": dkNum(a[8]), "turn": dkNum(a[10])
            ])
        }
        guard !rows.isEmpty else { return nil }
        return ["name": (d["name"] as? String) ?? "", "rows": rows]
    }

    private func dkThs(_ code: String, _ n: Int) -> [String: Any]? {
        let base = "https://d.10jqka.com.cn/v6/line/hs_\(code)/01/"
        guard let r = try? Http.get(base + "last.js", ["Referer": "https://stockpage.10jqka.com.cn/"], 12000),
              let j = dkJSONP(r.text()),
              let data = j["data"] as? String, !data.isEmpty else { return nil }
        var rows: [[String: Any]] = []
        var prev = 0.0
        for t in data.split(separator: ";") {
            let a = t.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
            guard a.count >= 8, a[0].count == 8, let close = Double(a[4]), close > 0 else { continue }
            let d = "\(a[0].prefix(4))-\(a[0].dropFirst(4).prefix(2))-\(a[0].suffix(2))"
            var x: [String: Any] = [
                "d": d, "o": dkNum0(a[1]), "h": dkNum0(a[2]), "l": dkNum0(a[3]), "c": close,
                "v": dkNum0(a[5]) / 100, "amt": dkNum0(a[6]), "turn": dkNum(a[7])
            ]
            if prev > 0 {
                x["chg"] = dkRound((close / prev - 1) * 100)
                x["amp"] = dkRound((dkNum0(a[2]) - dkNum0(a[3])) / prev * 100)
            }
            prev = close
            rows.append(x)
        }
        /// last.js 收盘后才刷，常常还差当天那根；today.js 是当天的实时快照
        if let r2 = try? Http.get(base + "today.js", ["Referer": "https://stockpage.10jqka.com.cn/"], 10000),
           let t2 = dkJSONP(r2.text()),
           let o = t2["hs_\(code)"] as? [String: Any],
           let dd = o["1"] as? String, dd.count == 8 {
            let day = "\(dd.prefix(4))-\(dd.dropFirst(4).prefix(2))-\(dd.suffix(2))"
            let close = dkNum0((o["11"] as? String) ?? "")
            if close > 0 && !rows.contains(where: { ($0["d"] as? String) == day }) {
                let op = dkNum0((o["7"] as? String) ?? "")
                let hi = dkNum0((o["8"] as? String) ?? "")
                let lo = dkNum0((o["9"] as? String) ?? "")
                let hh = max(max(hi, op), close)
                let ll = min(lo > 0 ? lo : hi, min(op, close))
                var x: [String: Any] = [
                    "d": day, "o": op > 0 ? op : close, "c": close, "h": hh, "l": ll,
                    "v": dkNum0((o["13"] as? String) ?? "") / 100,
                    "amt": dkNum0((o["19"] as? String) ?? ""),
                    "turn": dkNum((o["1968584"] as? String) ?? "")
                ]
                if prev > 0 {
                    x["chg"] = dkRound((close / prev - 1) * 100)
                    x["amp"] = dkRound((hh - ll) / prev * 100)
                }
                rows.append(x)
            }
        }
        guard !rows.isEmpty else { return nil }
        return ["name": (j["name"] as? String) ?? "", "rows": rows]
    }

    private func dkJSONP(_ s: String) -> [String: Any]? {
        guard let i = s.firstIndex(of: "("), let k = s.lastIndex(of: ")"), i < k else { return nil }
        let body = String(s[s.index(after: i)..<k])
        return (try? JSONSerialization.jsonObject(with: Data(body.utf8))) as? [String: Any]
    }

    private func dkNum(_ s: String) -> Any {
        if let v = Double(s.trimmingCharacters(in: .whitespaces)) { return v }
        return NSNull()
    }

    private func dkNum0(_ s: String) -> Double {
        return Double(s.trimmingCharacters(in: .whitespaces)) ?? 0
    }

    private func dkRound(_ v: Double) -> Double {
        return (v * 100).rounded() / 100
    }

    /// 一条指数的日K：腾讯优先，被 WAF 拦成 501 时换新浪重来。
    /// 返回 [日期, 开, 收, 高, 低, 量]，跟个股日K同一个形状，页面里用同一套算法。
    private func idxBars(_ tx: String, _ days: Int) -> [[Any]] {
        var out: [[Any]] = []
        do {
            let url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=\(tx),day,,,\(min(400, days)),qfq"
            let r = try Http.get(url, ["Referer": "https://gu.qq.com/"], 15000)
            if let j = try JSONSerialization.jsonObject(with: r.body) as? [String: Any],
               let d = j["data"] as? [String: Any],
               let item = d[tx] as? [String: Any] {
                let raw = (item["qfqday"] as? [[Any]]) ?? (item["day"] as? [[Any]]) ?? []
                for a in raw where a.count >= 6 {
                    let day = String(describing: a[0])
                    let close = idxNum(a[2])
                    if day.isEmpty || close <= 0 { continue }
                    out.append([day, idxNum(a[1]), close, idxNum(a[3]), idxNum(a[4]), idxNum(a[5])])
                }
            }
        } catch { }
        if out.isEmpty {
            do {
                let url = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                    + "CN_MarketData.getKLineData?symbol=\(tx)&scale=240&ma=no&datalen=\(min(400, days))"
                let r = try Http.get(url, ["Referer": "https://finance.sina.com.cn/"], 15000)
                if let arr = try JSONSerialization.jsonObject(with: r.body) as? [[String: Any]] {
                    for o in arr {
                        var day = o["day"] as? String ?? ""
                        if day.count > 10 { day = String(day.prefix(10)) }
                        let close = idxNum(o["close"])
                        if day.isEmpty || close <= 0 { continue }
                        out.append([day, idxNum(o["open"]), close, idxNum(o["high"]),
                                    idxNum(o["low"]), idxNum(o["volume"])])
                    }
                }
            } catch { }
        }
        return out
    }

    private func klineApi(_ q: [String: String], _ res: HttpResponse) throws {
        guard let raw = q["codes"], !raw.isEmpty else {
            res.json(400, "{\"error\":\"缺少 codes\"}")
            return
        }
        var codes: [String] = []
        for s in raw.split(separator: ",") {
            var c = String(s).filter { $0.isNumber }
            if c.count > 6 { c = String(c.suffix(6)) }
            if !c.isEmpty && !codes.contains(c) { codes.append(c) }
            if codes.count >= 80 { break }
        }
        if codes.isEmpty {
            res.json(400, "{\"error\":\"缺少 codes\"}")
            return
        }
        var days = Int(q["days"] ?? "") ?? 260
        days = max(30, min(1000, days))

        let data = kline.batch(codes, days)
        let o: [String: Any] = ["ok": true, "data": data, "total": codes.count, "cached": 0]
        res.json(200, ApiProxy.json(o))
    }

    private func vol5Api(_ res: HttpResponse) throws {
        lock.lock()
        if vol5 == nil || now() - vol5At >= 10 * 60 * 1000 {
            vol5 = kline.vol5Map()
            vol5At = now()
        }
        let data = vol5 ?? [:]
        lock.unlock()
        let o: [String: Any] = ["ok": true, "n": data.count, "at": KLine.today(), "data": data]
        res.json(200, ApiProxy.json(o))
    }

    // MARK: - 新浪板块榜（GBK）

    private func sinaBoard(_ q: [String: String], _ res: HttpResponse) throws {
        let kind = q["kind"] == "concept" ? "concept" : "industry"
        let target = kind == "concept"
            ? "https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class"
            : "https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php"
        let r = try Http.get(target, Http.h("Referer", "https://finance.sina.com.cn/", "Accept", "*/*"), 15000)
        if r.status != 200 {
            res.json(502, "{\"ok\":false,\"error\":\"新浪板块接口 HTTP \(r.status)\"}")
            return
        }
        let txt = r.text("GBK")
        guard let i = txt.firstIndex(of: "{"), let j = txt.lastIndex(of: "}"), i < j else {
            res.json(502, "{\"ok\":false,\"error\":\"新浪板块接口返回的不是预期格式\"}")
            return
        }
        let slice = String(txt[i...j])
        guard let raw = ApiProxy.dict(Data(slice.utf8)) else {
            res.json(502, "{\"ok\":false,\"error\":\"新浪板块接口返回的不是预期格式\"}")
            return
        }
        var boards: [[String: Any]] = []
        for (_, v) in raw {
            let a = "\(v)".components(separatedBy: ",")
            if a.count < 13 { continue }
            let chg = ApiProxy.num(a[5])
            if a[0].isEmpty || a[1].isEmpty { continue }
            let lead: [String: Any] = [
                "code": a[8].filter { $0.isNumber },
                "name": a[12],
                "chg": ApiProxy.num(a[9]),
                "price": ApiProxy.num(a[10])
            ]
            let b: [String: Any] = [
                "node": a[0],
                "name": a[1],
                "n": Int(ApiProxy.num(a[2])),
                "avgPrice": ApiProxy.num(a[3]),
                "chg": ApiProxy.round2(chg),
                "amount": ApiProxy.num(a[7]),
                "volume": ApiProxy.num(a[6]),
                "lead": lead
            ]
            boards.append(b)
        }
        boards.sort { ApiProxy.num($0["chg"]) > ApiProxy.num($1["chg"]) }
        let out: [String: Any] = ["ok": true, "kind": kind, "n": boards.count,
                                  "at": Int(now()), "boards": boards]
        res.json(200, ApiProxy.json(out))
    }

    // MARK: - 消息面

    private func news(_ q: [String: String], _ res: HttpResponse) throws {
        var kw = (q["kw"] ?? "").trimmingCharacters(in: .whitespaces)
        if kw.isEmpty {
            res.json(400, "{\"ok\":false,\"error\":\"缺少 kw\"}")
            return
        }
        if kw.count > 24 { kw = String(kw.prefix(24)) }
        var n = Int(q["n"] ?? "") ?? 8
        n = max(1, min(60, n))
        let sort = q["sort"] == "time" ? "time" : "default"
        let scope = q["scope"] == "default" ? "default" : "title"
        var page = Int(q["page"] ?? "") ?? 1
        page = max(1, min(5, page))

        let inner: [String: Any] = [
            "searchScope": scope, "sort": sort, "pageIndex": page,
            "pageSize": n, "preTag": "", "postTag": ""
        ]
        let param: [String: Any] = [
            "uid": "",
            "keyword": kw,
            "type": ["cmsArticleWebOld"],
            "client": "web",
            "clientType": "web",
            "clientVersion": "curr",
            "param": ["cmsArticleWebOld": inner]
        ]
        let url = "https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param="
            + Http.enc(ApiProxy.json(param))
        let r = try Http.get(url, Http.h("Referer", "https://so.eastmoney.com/"), 12000)
        if r.status != 200 {
            res.json(502, "{\"ok\":false,\"error\":\"东财搜索 HTTP \(r.status)\"}")
            return
        }
        let txt = r.text()
        guard let i = txt.firstIndex(of: "{"), let j = txt.lastIndex(of: "}"), i < j else {
            res.json(502, "{\"ok\":false,\"error\":\"东财搜索返回格式异常\"}")
            return
        }
        guard let root = ApiProxy.dict(Data(String(txt[i...j]).utf8)),
              let result = root["result"] as? [String: Any],
              let arr = result["cmsArticleWebOld"] as? [[String: Any]] else {
            res.json(200, "{\"ok\":true,\"kw\":\"\(ApiProxy.esc(kw))\",\"n\":0,\"items\":[]}")
            return
        }
        var items: [[String: Any]] = []
        for o in arr {
            let title = ApiProxy.strip("\(o["title"] ?? "")")
            if title.isEmpty { continue }
            var digest = ApiProxy.strip("\(o["content"] ?? "")")
            if digest.count > 90 { digest = String(digest.prefix(90)) }
            items.append([
                "title": title,
                "src": ApiProxy.strip("\(o["mediaName"] ?? "")"),
                "date": "\(o["date"] ?? "")",
                "url": "\(o["url"] ?? "")",
                "digest": digest
            ])
        }
        let out: [String: Any] = ["ok": true, "kw": kw, "n": items.count, "items": items]
        res.json(200, ApiProxy.json(out))
    }

    private func embk(_ q: [String: String], _ res: HttpResponse) throws {
        var code = (q["code"] ?? "").filter { $0.isNumber }
        if code.count > 6 { code = String(code.suffix(6)) }
        if code.count != 6 {
            res.json(400, "{\"ok\":false,\"error\":\"code 需要 6 位数字\"}")
            return
        }
        var pre = "SZ"
        if code.hasPrefix("6") || code.hasPrefix("900") { pre = "SH" }
        else if code.hasPrefix("4") || code.hasPrefix("8") || code.hasPrefix("92") { pre = "BJ" }
        let url = "https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=" + pre + code
        let r = try Http.get(url, Http.h("Referer", "https://emweb.securities.eastmoney.com/"), 12000)
        if r.status != 200 {
            res.json(502, "{\"ok\":false,\"error\":\"东财 F10 HTTP \(r.status)\"}")
            return
        }
        guard let root = ApiProxy.dict(r.body) else {
            res.json(502, "{\"ok\":false,\"error\":\"东财 F10 返回格式异常\"}")
            return
        }
        let raw = (root["ssbk"] as? [[String: Any]]) ?? []
        var rows = raw
        rows.sort { (a, b) in
            let x = Int(ApiProxy.num(a["BOARD_RANK"])) == 0 ? 99 : Int(ApiProxy.num(a["BOARD_RANK"]))
            let y = Int(ApiProxy.num(b["BOARD_RANK"])) == 0 ? 99 : Int(ApiProxy.num(b["BOARD_RANK"]))
            return x < y
        }
        var name = ""
        var boards: [String] = []
        for o in rows {
            if name.isEmpty { name = "\(o["SECURITY_NAME_ABBR"] ?? "")" }
            let nm = "\(o["BOARD_NAME"] ?? "")".trimmingCharacters(in: .whitespaces)
            if nm.isEmpty || ApiProxy.isNoiseBoard(nm) { continue }
            if boards.contains(where: { $0.contains(nm) || nm.contains($0) }) { continue }
            if boards.count < 3 { boards.append(nm) }
        }
        let out: [String: Any] = ["ok": true, "code": code, "name": name, "boards": boards]
        res.json(200, ApiProxy.json(out))
    }

    /// 地域 / 指数成分 / 风格 / 财报事件 / 交易属性 —— 一律不是「题材」
    private static func isNoiseBoard(_ nm: String) -> Bool {
        let bad = ["板块", "特区", "风格", "组合", "指数", "重仓", "新进", "减仓", "增仓",
                   "持有", "预增", "预减", "预亏", "涨停", "首板", "多板", "热股", "融资融券",
                   "沪股通", "深股通", "MSCI", "富时", "标普", "标准普尔", "HS300", "深证",
                   "创业板", "创业成份", "深成", "上证", "中证", "破净", "百元", "次新",
                   "转债", "举牌", "养老金", "QFII", "社保", "机构", "龙头", "权重", "大盘",
                   "中盘", "小盘", "周期", "价值", "成长", "市盈率", "市净率", "市销率",
                   "股通", "AH"]
        for b in bad where nm.contains(b) { return true }
        if nm.hasSuffix("股") { return true }
        return false
    }

    private func flash(_ res: HttpResponse) throws {
        let url = "https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=100"
            + "&zhibo_id=152&tag_id=0&dire=f&dpc=1&type=0"
        let r = try Http.get(url, Http.h("Referer", "https://finance.sina.com.cn/7x24/"), 12000)
        if r.status != 200 {
            res.json(502, "{\"ok\":false,\"error\":\"新浪快讯 HTTP \(r.status)\"}")
            return
        }
        guard let root = ApiProxy.dict(r.body),
              let result = root["result"] as? [String: Any],
              let data = result["data"] as? [String: Any],
              let feed = data["feed"] as? [String: Any],
              let list = feed["list"] as? [[String: Any]] else {
            res.json(200, "{\"ok\":true,\"n\":0,\"items\":[]}")
            return
        }
        var items: [[String: Any]] = []
        for o in list {
            let text = ApiProxy.strip("\(o["rich_text"] ?? "")")
            if text.isEmpty { continue }
            let ct = "\(o["create_time"] ?? "")"
            var tags: [String] = []
            for t in (o["tag"] as? [[String: Any]]) ?? [] {
                let nm = ApiProxy.strip("\(t["name"] ?? "")")
                if !nm.isEmpty && tags.count < 3 { tags.append(nm) }
            }
            items.append([
                "time": ApiProxy.mid(ct, 5, 16),
                "day": ApiProxy.prefix(ct, 10),
                "text": String(text.prefix(160)),
                "tags": tags
            ])
        }
        let out: [String: Any] = ["ok": true, "n": items.count, "items": items]
        res.json(200, ApiProxy.json(out))
    }

    /// 金十数据快讯：取自己站点的 flash_newest.js（免 Key），只留含中文的
    private func jin10(_ q: [String: String], _ res: HttpResponse) throws {
        var n = 24
        if let v = q["n"], let x = Int(v.trimmingCharacters(in: .whitespaces)) {
            n = max(1, min(60, x))
        }
        let url = "https://www.jin10.com/flash_newest.js?t=\(Int(now()))"
        let r = try Http.get(url, Http.h("Referer", "https://www.jin10.com/"), 12000)
        if r.status != 200 {
            res.json(502, "{\"ok\":false,\"error\":\"金十 HTTP \(r.status)\"}")
            return
        }
        let raw = r.text()
        guard let a = raw.firstIndex(of: "["), let b = raw.lastIndex(of: "]"), a < b else {
            res.json(502, "{\"ok\":false,\"error\":\"金十返回解析失败\"}")
            return
        }
        guard let arr = ApiProxy.arr(Data(String(raw[a...b]).utf8)) else {
            res.json(502, "{\"ok\":false,\"error\":\"金十返回解析失败\"}")
            return
        }
        var items: [[String: Any]] = []
        for o in arr {
            if items.count >= n { break }
            let d = o["data"] as? [String: Any]
            var content = "\(d?["content"] ?? "")"
            if content.isEmpty { content = "\(d?["title"] ?? "")" }
            let text = ApiProxy.strip(content)
            if text.isEmpty || !ApiProxy.hasHan(text) { continue }
            let t = "\(o["time"] ?? "")"
            items.append([
                "id": "\(o["id"] ?? "")",
                "time": ApiProxy.mid(t, 11, 16),
                "at": ApiProxy.prefix(t, 16),
                "text": text,
                "important": (ApiProxy.num(o["important"]) > 0 ? 1 : 0)
            ])
        }
        let out: [String: Any] = ["ok": true, "n": items.count, "items": items]
        res.json(200, ApiProxy.json(out))
    }

    /// 财联社电报：参数按键名排序 → sha1 → md5 得到 sign，缺这一步一律 errno!=-1
    private func cls(_ q: [String: String], _ res: HttpResponse) throws {
        var n = 20
        if let v = q["n"], let x = Int(v.trimmingCharacters(in: .whitespaces)) {
            n = max(1, min(40, x))
        }
        let qs: [(String, String)] = [
            ("app", "CailianpressWeb"),
            ("category", ""),
            ("last_time", ""),
            ("os", "web"),
            ("rn", String(n)),
            ("sv", "8.4.6")
        ]   // 已经按 key 排好，跟桌面 Object.keys().sort() 同一个顺序
        let plain = qs.map { "\($0.0)=\($0.1)" }.joined(separator: "&")
        let sign = ApiProxy.md5hex(ApiProxy.sha1hex(plain))

        var url = "https://www.cls.cn/v1/roll/get_roll_list?"
        url += qs.map { "\($0.0)=\(ApiProxy.urlEnc($0.1))" }.joined(separator: "&")
        url += "&sign=" + sign

        let r: HttpResult
        do {
            r = try Http.get(url, Http.h(
                "Referer", "https://www.cls.cn/telegraph",
                "Accept", "application/json, text/plain, */*",
                "User-Agent", Http.ua
            ), 12000)
        } catch {
            res.json(502, "{\"ok\":false,\"error\":\"财联社连接失败：\(ApiProxy.esc(error.localizedDescription))\"}")
            return
        }
        if r.status != 200 {
            res.json(502, "{\"ok\":false,\"error\":\"财联社 HTTP \(r.status)\"}")
            return
        }
        guard let j = ApiProxy.dict(r.body) else {
            res.json(502, "{\"ok\":false,\"error\":\"财联社返回解析失败\"}")
            return
        }
        let errno = Int(ApiProxy.num(j["errno"]))
        if errno != 0 {
            res.json(502, "{\"ok\":false,\"error\":\"财联社 errno=\(errno)\"}")
            return
        }
        guard let data = j["data"] as? [String: Any],
              let arr = data["roll_data"] as? [[String: Any]] else {
            res.json(502, "{\"ok\":false,\"error\":\"财联社返回结构异常\"}")
            return
        }

        var items: [[String: Any]] = []
        for o in arr {
            if items.count >= n { break }
            var text = ApiProxy.strip("\(o["brief"] ?? "")")
            if text.isEmpty { text = ApiProxy.strip("\(o["content"] ?? "")") }
            var title = ""
            /* brief 形如「【标题】财联社11月7日电，……」，把【】拆出来当标题 */
            if text.hasPrefix("【"), let end = text.firstIndex(of: "】") {
                let t = String(text[text.index(after: text.startIndex)..<end]).trimmingCharacters(in: .whitespaces)
                if t.count >= 2 && t.count <= 80 {
                    title = t
                    text = String(text[text.index(after: end)...]).trimmingCharacters(in: .whitespaces)
                }
            }
            if text.isEmpty { text = title }
            if text.isEmpty || !ApiProxy.hasHan(text) { continue }

            let ts = ApiProxy.num(o["ctime"])
            var at = "", hm = ""
            if ts > 0 {
                let f = DateFormatter()
                f.dateFormat = "yyyy-MM-dd HH:mm"
                f.timeZone = TimeZone(secondsFromGMT: 8 * 3600)
                at = f.string(from: Date(timeIntervalSince1970: ts))
                if at.count >= 16 { hm = ApiProxy.mid(at, 11, 16) }
            }
            let level = "\(o["level"] ?? "")".uppercased()
            let hot = level == "A" || ApiProxy.num(o["is_top"]) > 0 || ApiProxy.num(o["bold"]) > 0
            items.append([
                "id": "\(o["id"] ?? "")",
                "title": title,
                "text": text,
                "time": hm,
                "at": at,
                "url": "\(o["shareurl"] ?? "https://www.cls.cn/detail/\(o["id"] ?? "")")",
                "level": (level.isEmpty ? "C" : level),
                "hot": (hot ? 1 : 0)
            ])
        }
        let out: [String: Any] = ["ok": true, "n": items.count, "items": items]
        res.json(200, ApiProxy.json(out))
    }

    // MARK: - 本机存储

    private static let defaultDatasource = "{\"type\":\"sina\",\"limit\":6000}"

    private func storeApi(_ method: String, _ body: Data, _ res: HttpResponse) throws {
        if method == "GET" {
            var data = store.read("store.json")
            let firstRun = data.isEmpty
            if firstRun { data["alpha.datasource"] = ApiProxy.defaultDatasource }
            let o: [String: Any] = ["ok": true, "firstRun": firstRun,
                                    "path": store.path("store.json"), "data": data]
            res.json(200, ApiProxy.json(o))
            return
        }
        if body.count > 2 * 1024 * 1024 {
            res.json(413, "{\"error\":\"配置太大（超过 2 MB），已拒绝写入\"}")
            return
        }
        guard let incoming = ApiProxy.dict(body) else {
            res.json(400, "{\"error\":\"请求体不是合法 JSON\"}")
            return
        }
        /* 合并写：新窗口第一次打开时 localStorage 是空的，直接覆盖会把老数据抹掉。
         * 历史类还要再护一层 —— 页面那边补录没跑成（服务刚起、请求超 1.5 秒被放弃）时，
         * 它推上来的是自己那一期，直接覆盖会把刚并进来的几天冲掉，而且冲掉就再也补不回
         * （指纹已经写过了，下次启动不会重跑）。所以这里也按日期取并集。 */
        var merged = store.read("store.json")
        for (k, v) in incoming {
            if (k == "alpha.history" || k == "alpha.b2store"), let nv = v as? String {
                if Store.dailyCount(nv) > 0 {
                    if let m = Store.mergeDaily(merged[k] as? String, nv) { merged[k] = m }
                } else {
                    merged[k] = nv      // 空列表 = 用户主动清空，照办
                }
                continue
            }
            merged[k] = v
        }
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'"
        f.timeZone = TimeZone(identifier: "UTC")
        f.locale = Locale(identifier: "en_US_POSIX")
        merged["at"] = f.string(from: Date())
        store.write("store.json", merged)
        let o: [String: Any] = ["ok": true, "path": store.path("store.json")]
        res.json(200, ApiProxy.json(o))
    }

    private func secretsApi(_ method: String, _ body: Data, _ res: HttpResponse) throws {
        if method == "GET" {
            let o: [String: Any] = ["ok": true, "path": store.path("secrets.json"),
                                    "data": store.read("secrets.json")]
            res.json(200, ApiProxy.json(o))
            return
        }
        guard let incoming = ApiProxy.dict(body) else {
            res.json(400, "{\"error\":\"请求体不是合法 JSON\"}")
            return
        }
        var merged = store.read("secrets.json")
        for (k, v) in incoming { merged[k] = v }
        store.write("secrets.json", merged)
        let o: [String: Any] = ["ok": true, "path": store.path("secrets.json")]
        res.json(200, ApiProxy.json(o))
    }

    // MARK: - 通用转发

    private func fuyao(_ body: Data, _ res: HttpResponse) throws {
        guard let cfg = ApiProxy.dict(body) else {
            res.json(400, "{\"error\":\"请求体不是合法 JSON\"}")
            return
        }
        var base = "\(cfg["base"] ?? "https://fuyao.aicubes.cn")"
        while base.hasSuffix("/") { base = String(base.dropLast()) }
        guard let host = URL(string: base)?.host,
              host == "aicubes.cn" || host.hasSuffix(".aicubes.cn") else {
            res.json(400, "{\"error\":\"fuyao 只允许访问 *.aicubes.cn\"}")
            return
        }
        guard let key = cfg["key"] as? String, !key.isEmpty else {
            res.json(400, "{\"error\":\"缺少 API Key\"}")
            return
        }
        let q = "\(cfg["query"] ?? "")"
        let url = base + "\(cfg["path"] ?? "")" + (q.isEmpty ? "" : "?" + q)
        let r = try Http.get(url, Http.h("X-api-key", key, "Accept", "application/json"), 25000)
        var code = -1
        if let j = ApiProxy.dict(r.body) {
            code = Int(ApiProxy.num(j["code"]))
        }
        res.status(200)
            .header("Cache-Control", "no-store")
            .header("X-Upstream-Status", String(r.status))
            .header("X-Fuyao-Code", String(code))
            .bytes("application/json; charset=utf-8", r.body)
    }

    private func custom(_ body: Data, _ res: HttpResponse) throws {
        guard let cfg = ApiProxy.dict(body) else {
            res.json(400, "{\"error\":\"请求体不是合法 JSON\"}")
            return
        }
        guard let url = cfg["url"] as? String, !url.isEmpty else {
            res.json(400, "{\"error\":\"缺少接口地址\"}")
            return
        }
        var headers: [String: String] = [:]
        if let h = cfg["headers"] as? [String: Any] {
            for (k, v) in h { headers[k] = "\(v)" }
        }
        var payload: Data? = nil
        if let b = cfg["body"], !(b is NSNull) {
            let s = (b is String) ? "\(b)" : ApiProxy.json(b)
            payload = Data(s.utf8)
            if headers["Content-Type"] == nil { headers["Content-Type"] = "application/json" }
        }
        let method = "\(cfg["method"] ?? "GET")"
        let r = try Http.req(url, method, headers, payload, 30000)
        let ct = r.contentType.isEmpty ? "application/json; charset=utf-8" : r.contentType
        res.status(200).bytes(ct, r.body)
    }

    private func ai(_ body: Data, _ res: HttpResponse) throws {
        guard let cfg = ApiProxy.dict(body) else {
            res.json(400, "{\"error\":\"请求体不是合法 JSON\"}")
            return
        }
        guard let url = cfg["url"] as? String, !url.isEmpty else {
            res.json(400, "{\"error\":\"缺少接口地址\"}")
            return
        }
        var headers: [String: String] = ["Content-Type": "application/json"]
        if let h = cfg["headers"] as? [String: Any] {
            for (k, v) in h { headers[k] = "\(v)" }
        }
        var payload: Data? = nil
        if let b = cfg["body"], !(b is NSNull) {
            let s = (b is String) ? "\(b)" : ApiProxy.json(b)
            payload = Data(s.utf8)
        }

        let stream = (cfg["stream"] as? Bool) ?? (ApiProxy.num(cfg["stream"]) > 0)
        if stream {
            /* 流式：边收边吐，AI 才能一个字一个字往外冒 */
            let writer = res.beginStream("text/event-stream; charset=utf-8")
            ApiProxy.streamRequest(url, headers, payload, writer)
            return
        }
        let r = try Http.req(url, "POST", headers, payload, 30000)
        res.status(200).bytes("application/json; charset=utf-8", r.body)
    }

    private func tushare(_ body: Data, _ res: HttpResponse) throws {
        guard let p = ApiProxy.dict(body) else {
            res.json(400, "{\"error\":\"请求体不是合法 JSON\"}")
            return
        }
        guard let token = p["token"] as? String, !token.isEmpty else {
            res.json(400, "{\"error\":\"缺少 token\"}")
            return
        }
        let send: [String: Any] = [
            "api_name": "\(p["api_name"] ?? "")",
            "token": token,
            "params": (p["params"] as? [String: Any]) ?? [:],
            "fields": "\(p["fields"] ?? "")"
        ]
        let r = try Http.req("https://api.tushare.pro", "POST",
                             ["Content-Type": "application/json"],
                             Data(ApiProxy.json(send).utf8), 30000)
        res.status(200).bytes("application/json; charset=utf-8", r.body)
    }

    private func ths(_ body: Data, _ res: HttpResponse) throws {
        guard let cfg = ApiProxy.dict(body) else {
            res.json(400, "{\"error\":\"请求体不是合法 JSON\"}")
            return
        }
        let host = "\(cfg["host"] ?? "ft.10jqka.com.cn")"
        let okHost = host == "10jqka.com.cn" || host.hasSuffix(".10jqka.com.cn")
            || host == "51ifind.com" || host.hasSuffix(".51ifind.com")
        if !okHost {
            res.json(400, "{\"error\":\"不允许的目标域名: \(ApiProxy.esc(host))\"}")
            return
        }
        let url = "https://" + host + "\(cfg["path"] ?? "/")"
        var headers: [String: String] = ["Content-Type": "application/json"]
        if let t = cfg["accessToken"] as? String, !t.isEmpty { headers["access_token"] = t }
        if let t = cfg["refreshToken"] as? String, !t.isEmpty { headers["refresh_token"] = t }
        var payload: Data? = nil
        if let b = cfg["payload"], !(b is NSNull) {
            payload = Data(ApiProxy.json(b).utf8)
        }
        let method = "\(cfg["method"] ?? "POST")"
        let r = try Http.req(url, method, headers, payload, 30000)
        res.status(200).bytes("application/json; charset=utf-8", r.body)
    }

    // MARK: - 流式转发

    private static func streamRequest(_ url: String, _ headers: [String: String],
                                      _ body: Data?, _ writer: StreamWriter) {
        guard let u = URL(string: url) else { return }
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 180
        let delegate = StreamDelegate(writer: writer)
        let session = URLSession(configuration: cfg, delegate: delegate, delegateQueue: nil)
        var r = URLRequest(url: u)
        r.httpMethod = "POST"
        r.setValue(Http.ua, forHTTPHeaderField: "User-Agent")
        for (k, v) in headers { r.setValue(v, forHTTPHeaderField: k) }
        r.httpBody = body
        let sem = DispatchSemaphore(value: 0)
        delegate.onDone = { sem.signal() }
        let task = session.dataTask(with: r)
        task.resume()
        _ = sem.wait(timeout: .now() + 190)
        session.invalidateAndCancel()
    }

    // MARK: - 小工具

    // 分两步写，避开 `try? ... as?` 的双层 Optional
    static func dict(_ data: Data) -> [String: Any]? {
        guard let o = try? JSONSerialization.jsonObject(with: data) else { return nil }
        return o as? [String: Any]
    }

    static func arr(_ data: Data) -> [[String: Any]]? {
        guard let o = try? JSONSerialization.jsonObject(with: data) else { return nil }
        return o as? [[String: Any]]
    }

    static func json(_ obj: Any) -> String {
        if !JSONSerialization.isValidJSONObject(obj) { return "{}" }
        if let d = try? JSONSerialization.data(withJSONObject: obj, options: []),
           let s = String(data: d, encoding: .utf8) {
            return s
        }
        return "{}"
    }

    static func strip(_ s: String) -> String {
        var t = s.replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression)
        t = t.replacingOccurrences(of: "&nbsp;", with: " ")
        t = t.replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        return t.trimmingCharacters(in: .whitespaces)
    }

    static func num(_ v: Any?) -> Double {
        if let d = v as? Double { return d }
        if let i = v as? Int { return Double(i) }
        if let b = v as? Bool { return b ? 1 : 0 }
        if let n = v as? NSNumber { return n.doubleValue }
        if let s = v as? String { return Double(s.trimmingCharacters(in: .whitespaces)) ?? 0 }
        return 0
    }

    static func round2(_ v: Double) -> Double {
        return (v * 100).rounded() / 100
    }

    static func prefix(_ s: String, _ n: Int) -> String {
        return s.count >= n ? String(s.prefix(n)) : s
    }

    static func mid(_ s: String, _ from: Int, _ to: Int) -> String {
        if s.count >= to {
            let a = s.index(s.startIndex, offsetBy: from)
            let b = s.index(s.startIndex, offsetBy: to)
            return String(s[a..<b])
        }
        return s
    }

    static func hasHan(_ s: String) -> Bool {
        for u in s.unicodeScalars {
            if u.value >= 0x4E00 && u.value <= 0x9FFF { return true }
        }
        return false
    }

    static func sha1hex(_ s: String) -> String {
        let d = Insecure.SHA1.hash(data: Data(s.utf8))
        return d.map { String(format: "%02x", $0) }.joined()
    }

    static func md5hex(_ s: String) -> String {
        let d = Insecure.MD5.hash(data: Data(s.utf8))
        return d.map { String(format: "%02x", $0) }.joined()
    }

    /// 表单编码，跟 Java 的 URLEncoder.encode 对齐（空格 → +）
    static func urlEnc(_ s: String) -> String {
        return Http.enc(s)
    }

    static func esc(_ s: String) -> String {
        var t = s.replacingOccurrences(of: "\\", with: "\\\\")
        t = t.replacingOccurrences(of: "\"", with: "\\\"")
        t = t.replacingOccurrences(of: "\n", with: " ")
        t = t.replacingOccurrences(of: "\r", with: " ")
        return t
    }
}

/// 把上游 SSE 的字节原样转给本地连接
final class StreamDelegate: NSObject, URLSessionDataDelegate {
    private let writer: StreamWriter
    var onDone: (() -> Void)? = nil

    init(writer: StreamWriter) {
        self.writer = writer
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        writer.write(data)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        if let e = error {
            let msg = "data: {\"error\":\"\(ApiProxy.esc(e.localizedDescription))\"}\n\n"
            writer.write(Data(msg.utf8))
        }
        onDone?()
    }
}
