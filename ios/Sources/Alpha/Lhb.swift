/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
import Foundation

/// 龙虎榜：东财主榜 + 同花顺补名单 + 淘股吧补讨论热度。
///
/// 返回结构与 server.js 的 /api/lhb 一字不差，页面不用为 iOS 写第二套分支。
/// 单源失败不致命：能出一家就出，warn 里写清楚缺谁、为什么。
final class Lhb {

    private static let ttl: Double = 60 * 1000
    private static let seatTtl: Double = 120 * 1000

    private let lock = NSLock()
    private var cache: [String: (Double, String)] = [:]
    private var seatCache: [String: (Double, String)] = [:]

    struct Err: LocalizedError {
        let msg: String
        init(_ m: String) { msg = m }
        var errorDescription: String? { msg }
    }

    // MARK: - 入口

    func lhb(_ date: String?, _ refresh: String?, _ res: HttpResponse) {
        let d = Lhb.isDay(date) ? date! : Lhb.latestDay()
        let force = refresh == "1"
        let now = Date().timeIntervalSince1970 * 1000

        lock.lock()
        let hit = cache[d]
        lock.unlock()
        if !force, let h = hit, now - h.0 < Lhb.ttl {
            res.json(200, h.1)
            return
        }
        do {
            let out = try one(d)
            let s = try Lhb.str(out)
            lock.lock()
            cache[d] = (now, s)
            lock.unlock()
            res.json(200, s)
        } catch {
            if let h = hit {
                var o = (Lhb.obj(h.1) ?? [:])
                o["at"] = h.0
                o["stale"] = true
                o["error"] = "\(error.localizedDescription)"
                res.json(200, (try? Lhb.str(o)) ?? "{\"ok\":false}")
                return
            }
            let o: [String: Any] = [
                "ok": false,
                "date": d,
                "error": "\(error.localizedDescription)"
            ]
            res.json(502, (try? Lhb.str(o)) ?? "{\"ok\":false}")
        }
    }

    // MARK: - 席位

    func seats(_ rawCode: String?, _ date: String?, _ refresh: String?, _ res: HttpResponse) {
        let code = Lhb.trimCode(rawCode ?? "")
        guard code.count == 6 else {
            res.json(400, "{\"ok\":false,\"error\":\"代码要是 6 位\"}")
            return
        }
        let d = Lhb.isDay(date) ? date! : Lhb.latestDay()
        let force = refresh == "1"
        let now = Date().timeIntervalSince1970 * 1000
        let key = code + "|" + d

        lock.lock()
        let hit = seatCache[key]
        lock.unlock()
        if !force, let h = hit, now - h.0 < Lhb.seatTtl {
            res.json(200, h.1)
            return
        }
        do {
            let buy = try seatSide("RPT_BILLBOARD_DAILYDETAILSBUY", code, d, "buy")
            let sell = try seatSide("RPT_BILLBOARD_DAILYDETAILSSELL", code, d, "sell")
            if buy.isEmpty && sell.isEmpty { throw Err("这一天查不到席位明细") }

            let buyTotal = buy.reduce(0.0) { $0 + (Lhb.num($1, "buy") ?? 0) }
            let sellTotal = sell.reduce(0.0) { $0 + (Lhb.num($1, "sell") ?? 0) }
            let buyInst = buy.filter { ($0["inst"] as? Bool) == true }
            let sellInst = sell.filter { ($0["inst"] as? Bool) == true }
            let buyInstAmt = buyInst.reduce(0.0) { $0 + (Lhb.num($1, "buy") ?? 0) }
            let sellInstAmt = sellInst.reduce(0.0) { $0 + (Lhb.num($1, "sell") ?? 0) }

            let stat: [String: Any] = [
                "buyTotal": buyTotal,
                "sellTotal": sellTotal,
                "net": buyTotal - sellTotal,
                "buyInstN": buyInst.count,
                "sellInstN": sellInst.count,
                "buyInstAmt": buyInstAmt,
                "sellInstAmt": sellInstAmt,
                "netInst": buyInstAmt - sellInstAmt
            ]
            let out: [String: Any] = [
                "ok": true, "code": code, "date": d, "at": now,
                "buy": buy, "sell": sell, "stat": stat, "warn": ""
            ]
            let s = try Lhb.str(out)
            lock.lock()
            seatCache[key] = (now, s)
            lock.unlock()
            res.json(200, s)
        } catch {
            let o: [String: Any] = [
                "ok": false, "code": code, "date": d,
                "error": "\(error.localizedDescription)"
            ]
            res.json(502, (try? Lhb.str(o)) ?? "{\"ok\":false}")
        }
    }

    private func seatSide(_ report: String, _ code: String, _ date: String,
                          _ side: String) throws -> [[String: Any]] {
        let filter = "(TRADE_DATE='\(date)')(SECURITY_CODE=\"\(code)\")"
        let enc = filter.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? filter
        let url = "https://datacenter-web.eastmoney.com/api/data/v1/get"
            + "?reportName=\(report)&columns=ALL&filter=\(enc)"
            + "&pageNumber=1&pageSize=10&source=WEB&client=WEB"
        let r = try Http.get(url, Http.h(
            "Referer", "https://data.eastmoney.com/",
            "Accept", "application/json, text/plain, */*"), 12000)
        guard r.status == 200 else { throw Err("东财 HTTP \(r.status)") }
        guard let j = try? JSONSerialization.jsonObject(with: r.body) as? [String: Any],
              let result = j["result"] as? [String: Any],
              let arr = result["data"] as? [[String: Any]] else {
            return []
        }
        let isBuy = side == "buy"
        var rows: [[String: Any]] = []
        for x in arr {
            let nm = Lhb.text(x["OPERATEDEPT_NAME"] as? String ?? "")
            rows.append([
                "name": nm,
                "buy": Lhb.num(x, "BUY") ?? NSNull(),
                "sell": Lhb.num(x, "SELL") ?? NSNull(),
                "net": Lhb.num(x, "NET") ?? NSNull(),
                "ratio": Lhb.num(x, isBuy ? "TOTAL_BUYRIO" : "TOTAL_SELLRIO") ?? NSNull(),
                /* 「机构专用」是交易所给机构席位的统一名称；股通是北向 */
                "inst": nm.contains("机构专用") || nm.contains("机构席位"),
                "north": nm.contains("股通专用")
            ])
        }
        rows.sort { a, b in
            (Lhb.num(b, isBuy ? "buy" : "sell") ?? 0) < (Lhb.num(a, isBuy ? "buy" : "sell") ?? 0)
        }
        return rows
    }

    // MARK: - 合并

    private func one(_ date: String) throws -> [String: Any] {
        var warn: [String] = []
        var em: [[String: Any]] = []
        var ths: [[String: Any]] = []
        var tgb: [String: [String: Any]] = [:]

        do { em = try emRows(date) } catch { warn.append("东财：\(error.localizedDescription)") }
        do { ths = try thsRows() } catch { warn.append("同花顺：\(error.localizedDescription)") }
        do { tgb = try tgbRows() } catch { warn.append("淘股吧：\(error.localizedDescription)") }

        if em.isEmpty && ths.isEmpty {
            throw Err("三个源都没取到龙虎榜" + (warn.isEmpty ? "" : "（\(warn.joined(separator: "；"))）"))
        }

        var byCode: [String: [String: Any]] = [:]
        for var r in em {
            var srcs = (r["srcs"] as? [String]) ?? []
            if !srcs.contains("em") { srcs.append("em") }
            r["srcs"] = srcs
            byCode[r["code"] as? String ?? ""] = r
        }
        for r in ths {
            let code = r["code"] as? String ?? ""
            if code.isEmpty { continue }
            if var old = byCode[code] {
                /* 净买额两边口径不同，以东财为准，只补空着的字段 */
                for k in ["net", "deal", "price", "chg"] {
                    if (old[k] == nil || old[k] is NSNull), let v = r[k], !(v is NSNull) {
                        old[k] = v
                    }
                }
                if (old["name"] as? String ?? "").isEmpty { old["name"] = r["name"] }
                var srcs = (old["srcs"] as? [String]) ?? []
                if !srcs.contains("ths") { srcs.append("ths") }
                old["srcs"] = srcs
                byCode[code] = old
            } else {
                var o = Lhb.base(code, r["name"] as? String ?? "")
                for k in ["price", "chg", "net", "deal"] {
                    if let v = r[k], !(v is NSNull) { o[k] = v }
                }
                o["srcs"] = ["ths"]
                byCode[code] = o
            }
        }

        var rows = Array(byCode.values)
        for i in rows.indices {
            let name = rows[i]["name"] as? String ?? ""
            if let h = tgb[name] {
                rows[i]["views"] = h["views"]
                rows[i]["replies"] = h["replies"]
                rows[i]["viewDay"] = h["day"]
                var srcs = (rows[i]["srcs"] as? [String]) ?? []
                if !srcs.contains("tgb") { srcs.append("tgb") }
                rows[i]["srcs"] = srcs
            }
        }

        rows.sort { a, b in
            let an = Lhb.num(a, "net") ?? -Double.greatestFiniteMagnitude
            let bn = Lhb.num(b, "net") ?? -Double.greatestFiniteMagnitude
            if an != bn { return bn < an }
            return (Lhb.num(b, "deal") ?? 0) < (Lhb.num(a, "deal") ?? 0)
        }

        var netSum = 0.0
        var inN = 0, outN = 0, hotN = 0
        var top: [String: Any]? = nil
        for r in rows {
            let v = Lhb.num(r, "net") ?? 0
            netSum += v
            if v > 0 { inN += 1 } else if v < 0 { outN += 1 }
            if Lhb.num(r, "views") != nil { hotN += 1 }
            if top == nil && Lhb.num(r, "net") != nil { top = r }
        }

        let stat: [String: Any] = [
            "total": rows.count,
            "inN": inN,
            "outN": outN,
            "netSum": netSum,
            "hotN": hotN,
            "topCode": top?["code"] as? String ?? "",
            "topName": top?["name"] as? String ?? "",
            "topNet": top.map { Lhb.num($0, "net") ?? NSNull() } ?? NSNull()
        ]
        let src: [String: Any] = ["em": em.count, "ths": ths.count, "tgb": tgb.count]

        return [
            "ok": true,
            "date": date,
            "at": Date().timeIntervalSince1970 * 1000,
            "rows": rows,
            "stat": stat,
            "src": src,
            "warn": warn.joined(separator: "；")
        ]
    }

    // MARK: - 东财

    private func emRows(_ date: String) throws -> [[String: Any]] {
        let filter = "(TRADE_DATE='\(date)')"
        let enc = filter.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? filter
        let url = "https://datacenter-web.eastmoney.com/api/data/v1/get"
            + "?reportName=RPT_DAILYBILLBOARD_DETAILSNEW&columns=ALL"
            + "&filter=\(enc)&pageNumber=1&pageSize=500&source=WEB&client=WEB"
        let r = try Http.get(url, Http.h(
            "Referer", "https://data.eastmoney.com/",
            "Accept", "application/json, text/plain, */*"), 15000)
        guard r.status == 200 else { throw Err("东财 HTTP \(r.status)") }
        guard let j = try? JSONSerialization.jsonObject(with: r.body) as? [String: Any],
              let ok = j["success"] as? Bool, ok,
              let result = j["result"] as? [String: Any],
              let arr = result["data"] as? [[String: Any]], !arr.isEmpty else {
            throw Err("东财没有 \(date) 的榜")
        }

        var map: [String: [String: Any]] = [:]
        for x in arr {
            let code = Lhb.trimCode(x["SECURITY_CODE"] as? String ?? "")
            if code.count != 6 { continue }
            var row = Lhb.base(code, Lhb.text(x["SECURITY_NAME_ABBR"] as? String ?? ""))
            row["price"] = Lhb.num(x, "CLOSE_PRICE") ?? NSNull()
            row["chg"] = Lhb.num(x, "CHANGE_RATE") ?? NSNull()
            row["net"] = Lhb.num(x, "BILLBOARD_NET_AMT") ?? NSNull()
            row["buy"] = Lhb.num(x, "BILLBOARD_BUY_AMT") ?? NSNull()
            row["sell"] = Lhb.num(x, "BILLBOARD_SELL_AMT") ?? NSNull()
            row["deal"] = Lhb.num(x, "BILLBOARD_DEAL_AMT") ?? NSNull()
            row["dealRatio"] = Lhb.num(x, "DEAL_AMOUNT_RATIO") ?? NSNull()
            row["turnover"] = Lhb.num(x, "TURNOVERRATE") ?? NSNull()
            row["reason"] = Lhb.text(x["EXPLANATION"] as? String ?? "")
            row["explain"] = Lhb.text(x["EXPLAIN"] as? String ?? "")
            row["d1"] = Lhb.num(x, "D1_CLOSE_ADJCHRATE") ?? NSNull()
            row["d2"] = Lhb.num(x, "D2_CLOSE_ADJCHRATE") ?? NSNull()
            row["d5"] = Lhb.num(x, "D5_CLOSE_ADJCHRATE") ?? NSNull()
            row["d10"] = Lhb.num(x, "D10_CLOSE_ADJCHRATE") ?? NSNull()
            row["market"] = Lhb.text(x["TRADE_MARKET"] as? String ?? "")

            if let old = map[code] {
                /* 同一只票多条上榜原因：净买额大的当主记录，原因拼起来 */
                let rn = abs(Lhb.num(row, "net") ?? 0)
                let on = abs(Lhb.num(old, "net") ?? 0)
                if rn > on {
                    row["reason"] = Lhb.join(old["reason"] as? String, row["reason"] as? String)
                    map[code] = row
                } else {
                    let o = row["reason"] as? String ?? ""
                    let have = old["reason"] as? String ?? ""
                    if !o.isEmpty && !have.contains(o) {
                        var upd = old
                        upd["reason"] = Lhb.join(have, o)
                        map[code] = upd
                    }
                }
            } else {
                map[code] = row
            }
        }
        if map.isEmpty { throw Err("东财没有 \(date) 的榜") }
        return Array(map.values)
    }

    // MARK: - 同花顺

    private func thsRows() throws -> [[String: Any]] {
        let r = try Http.get("https://data.10jqka.com.cn/market/longhu/", Http.h(
            "Referer", "https://data.10jqka.com.cn/",
            "Accept", "text/html,application/xhtml+xml"), 15000)
        guard r.status == 200 else { throw Err("同花顺 HTTP \(r.status)") }
        let html = r.text("GBK")

        var out: [[String: Any]] = []
        let trRe = try NSRegularExpression(pattern: "<tr[^>]*>([\\s\\S]*?)</tr>")
        let tdRe = try NSRegularExpression(pattern: "<td[^>]*>([\\s\\S]*?)</td>")
        let ns = html as NSString
        for m in trRe.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            let inner = ns.substring(with: m.range(at: 1))
            var tds: [String] = []
            let nsi = inner as NSString
            for t in tdRe.matches(in: inner, range: NSRange(location: 0, length: nsi.length)) {
                tds.append(Lhb.text(nsi.substring(with: t.range(at: 1))))
            }
            if tds.count < 7 || !Lhb.isCode(tds[1]) { continue }
            var o = Lhb.base(tds[1], tds[2])
            o["price"] = Lhb.numText(tds[3]) ?? NSNull()
            o["chg"] = Lhb.numText(tds[4].replacingOccurrences(of: "%", with: "")) ?? NSNull()
            o["deal"] = Lhb.money(tds[5]) ?? NSNull()
            o["net"] = Lhb.money(tds[6]) ?? NSNull()
            o["srcs"] = ["ths"]
            out.append(o)
        }
        if out.isEmpty { throw Err("同花顺页面没解析出数据") }
        return out
    }

    // MARK: - 淘股吧

    private func tgbRows() throws -> [String: [String: Any]] {
        let r = try Http.get("https://www.tgb.cn/blog/10172236", Http.h(
            "Referer", "https://www.tgb.cn/",
            "Accept", "text/html"), 15000)
        guard r.status == 200 else { throw Err("淘股吧 HTTP \(r.status)") }
        let html = r.text(nil)

        var map: [String: [String: Any]] = [:]
        let re = try NSRegularExpression(pattern:
            "title=\"【([^】]{1,20})】龙虎榜讨论区\"[\\s\\S]{0,400}?"
            + "tittle_llhf[^>]*>(\\d+)\\s*/\\s*(\\d+)[\\s\\S]{0,160}?"
            + "tittle_fbshijian[^>]*>(\\d{4}-\\d{2}-\\d{2})")
        let ns = html as NSString
        for m in re.matches(in: html, range: NSRange(location: 0, length: ns.length)) {
            let name = Lhb.text(ns.substring(with: m.range(at: 1)))
            let views = Double(ns.substring(with: m.range(at: 2))) ?? 0
            let replies = Double(ns.substring(with: m.range(at: 3))) ?? 0
            let day = ns.substring(with: m.range(at: 4))
            if let old = map[name], let od = old["day"] as? String, od >= day { continue }
            map[name] = ["views": views, "replies": replies, "day": day]
        }
        if map.isEmpty { throw Err("淘股吧没有解析出讨论帖") }
        return map
    }

    // MARK: - 工具

    private static func base(_ code: String, _ name: String) -> [String: Any] {
        return [
            "code": code,
            "name": name,
            "price": NSNull(),
            "chg": NSNull(),
            "net": NSNull(),
            "buy": NSNull(),
            "sell": NSNull(),
            "deal": NSNull(),
            "dealRatio": NSNull(),
            "turnover": NSNull(),
            "reason": "",
            "explain": "",
            "d1": NSNull(),
            "d2": NSNull(),
            "d5": NSNull(),
            "d10": NSNull(),
            "market": "",
            "srcs": [String]()
        ]
    }

    private static func num(_ o: [String: Any], _ k: String) -> Double? {
        guard let v = o[k], !(v is NSNull) else { return nil }
        if let d = v as? Double { return d }
        if let n = v as? NSNumber { return n.doubleValue }
        if let s = v as? String { return Double(s) }
        return nil
    }

    private static func numText(_ s: String) -> Double? {
        let t = s.replacingOccurrences(of: ",", with: "")
            .replacingOccurrences(of: "%", with: "")
            .filter { "0123456789.-".contains($0) }
        if t.isEmpty || t == "-" || t == "." { return nil }
        return Double(t)
    }

    /// 同花顺把金额写成「2.96亿 / 2010.96万」，折成元。
    private static func money(_ s: String) -> Double? {
        let t = s.replacingOccurrences(of: "亿", with: "")
            .replacingOccurrences(of: "万", with: "")
        guard let v = numText(t) else { return nil }
        if s.contains("亿") { return v * 1e8 }
        if s.contains("万") { return v * 1e4 }
        return v
    }

    private static func text(_ s: String) -> String {
        return s.replacingOccurrences(of: "<[^>]+>", with: " ", options: .regularExpression)
            .replacingOccurrences(of: "&nbsp;", with: " ")
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func join(_ a: String?, _ b: String?) -> String {
        let x = a ?? "", y = b ?? ""
        if x.isEmpty { return y }
        if y.isEmpty { return x }
        return x + "；" + y
    }

    private static func trimCode(_ s: String) -> String {
        let t = s.filter { $0.isNumber }
        return t.count > 6 ? String(t.suffix(6)) : t
    }

    private static func isCode(_ s: String) -> Bool {
        return s.range(of: "^\\d{6}$", options: .regularExpression) != nil
    }

    private static func isDay(_ s: String?) -> Bool {
        guard let s = s else { return false }
        return s.range(of: "^\\d{4}-\\d{2}-\\d{2}$", options: .regularExpression) != nil
    }

    private static func latestDay() -> String {
        var c = Calendar.current.dateComponents([.year, .month, .day, .weekday], from: Date())
        var d = Date()
        while let w = Calendar.current.dateComponents([.weekday], from: d).weekday, w == 1 || w == 7 {
            d = Calendar.current.date(byAdding: .day, value: -1, to: d) ?? d
        }
        c = Calendar.current.dateComponents([.year, .month, .day], from: d)
        return String(format: "%04d-%02d-%02d", c.year ?? 1970, c.month ?? 1, c.day ?? 1)
    }

    private static func str(_ o: Any) throws -> String {
        let d = try JSONSerialization.data(withJSONObject: o, options: [])
        return String(data: d, encoding: .utf8) ?? "{}"
    }

    private static func obj(_ s: String) -> [String: Any]? {
        guard let d = s.data(using: .utf8) else { return nil }
        return (try? JSONSerialization.jsonObject(with: d)) as? [String: Any]
    }
}
