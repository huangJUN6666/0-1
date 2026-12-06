import Foundation

/*
 历史日 K。腾讯 ifzq 前复权为主，新浪不复权兜底。
 东财 push2his 不用，按 TLS 指纹拒连，桌面版也绕不过。
 缓存按代码一天一份，落在 Application Support/alpha/kline/。
*/
final class KLine {

    private let dir: URL

    init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory,
                                            in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        dir = base.appendingPathComponent("alpha/kline", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    }

    static func today() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        f.locale = Locale(identifier: "en_US_POSIX")
        return f.string(from: Date())
    }

    static func txCode(_ code: String) -> String {
        var c = code.filter { $0.isNumber }
        if c.count > 6 { c = String(c.suffix(6)) }
        if c.hasPrefix("6") || c.hasPrefix("9") || c.hasPrefix("5") { return "sh" + c }
        if c.hasPrefix("4") || c.hasPrefix("8") { return "bj" + c }
        return "sz" + c
    }

    func one(_ code: String, _ days: Int) -> [[Any]] {
        if let cached = readCache(code, days) { return cached }
        var bars = fromTencent(code, days)
        if bars.isEmpty { bars = fromSina(code, days) }
        if !bars.isEmpty { writeCache(code, bars) }
        return bars
    }

    // 4 路并发，再高会被腾讯拦
    func batch(_ codes: [String], _ days: Int) -> [String: Any] {
        var out: [String: Any] = [:]
        let lock = NSLock()
        let queue = DispatchQueue(label: "alpha.kline", attributes: .concurrent)
        let group = DispatchGroup()
        let sem = DispatchSemaphore(value: 4)
        for code in codes {
            group.enter()
            queue.async {
                sem.wait()
                let bars = self.one(code, days)
                sem.signal()
                lock.lock()
                out[code] = bars
                lock.unlock()
                group.leave()
            }
        }
        _ = group.wait(timeout: .now() + 60)
        return out
    }

    private func cacheURL(_ code: String) -> URL {
        return dir.appendingPathComponent(code + ".json")
    }

    private func readCache(_ code: String, _ days: Int) -> [[Any]]? {
        let u = cacheURL(code)
        guard let d = try? Data(contentsOf: u),
              let o = ApiProxy.dict(d) else { return nil }
        if (o["at"] as? String) != KLine.today() { return nil }
        guard let bars = o["bars"] as? [[Any]] else { return nil }
        if bars.count < min(days, 30) { return nil }
        let from = max(0, bars.count - days)
        return Array(bars[from...])
    }

    private func writeCache(_ code: String, _ bars: [[Any]]) {
        let o: [String: Any] = ["code": code, "at": KLine.today(), "bars": bars]
        if let d = try? JSONSerialization.data(withJSONObject: o, options: []) {
            try? d.write(to: cacheURL(code))
        }
    }

    private func fromTencent(_ code: String, _ days: Int) -> [[Any]] {
        var out: [[Any]] = []
        let tx = KLine.txCode(code)
        let url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param="
            + tx + ",day,,," + String(min(1000, days)) + ",qfq"
        guard let r = try? Http.get(url, Http.h("Referer", "https://gu.qq.com/"), 15000),
              r.status == 200 else { return out }
        guard let root = ApiProxy.dict(r.body),
              let data = root["data"] as? [String: Any],
              let item = data[tx] as? [String: Any] else { return out }
        let raw = (item["qfqday"] as? [[Any]]) ?? (item["day"] as? [[Any]])
        guard let rows = raw else { return out }
        for a in rows {
            if a.count < 6 { continue }
            let date = "\(a[0])"
            let close = KLine.num(a[2])
            if date.isEmpty || !(close > 0) { continue }
            out.append([date, KLine.num(a[1]), close, KLine.num(a[3]),
                        KLine.num(a[4]), KLine.num(a[5])])
        }
        return out
    }

    private func fromSina(_ code: String, _ days: Int) -> [[Any]] {
        var out: [[Any]] = []
        let sym = KLine.txCode(code)
        let url = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
            + "CN_MarketData.getKLineData?symbol=" + sym
            + "&scale=240&ma=no&datalen=" + String(min(1000, days))
        guard let r = try? Http.get(url, Http.h("Referer", "https://finance.sina.com.cn/"), 15000) else { return out }
        let txt = r.text().trimmingCharacters(in: .whitespacesAndNewlines)
        if !txt.hasPrefix("[") { return out }
        guard let arr = ApiProxy.arr(Data(txt.utf8)) else { return out }
        for o in arr {
            let close = KLine.num(o["close"])
            if !(close > 0) { continue }
            // 新浪给的是股数，统一换成手
            let vol = (KLine.num(o["volume"]) / 100).rounded()
            out.append(["\(o["day"] ?? "")", KLine.num(o["open"]), close,
                        KLine.num(o["high"]), KLine.num(o["low"]), vol])
        }
        return out
    }

    /// 5 日均量，量比的底座。返回 {code: [前5日和, 后5日和, 最新一根]}
    func vol5Map() -> [String: Any] {
        var map: [String: Any] = [:]
        let today = KLine.today().replacingOccurrences(of: "-", with: "")
        guard let files = try? FileManager.default.contentsOfDirectory(at: dir,
                                                                      includingPropertiesForKeys: nil) else { return map }
        for f in files {
            let name = f.lastPathComponent
            if f.pathExtension != "json" || name.count != 11 { continue }
            let code = String(name.prefix(6))
            guard let d = try? Data(contentsOf: f),
                  let o = ApiProxy.dict(d),
                  let bars = o["bars"] as? [[Any]] else { continue }
            var hist: [Double] = []
            for b in bars {
                if b.count < 6 { continue }
                let day = "\(b[0])".replacingOccurrences(of: "-", with: "")
                // 今天那根是半截的，不进「过去 5 日」
                if day < today { hist.append(KLine.num(b[5])) }
            }
            if hist.count < 6 { continue }
            let v = Array(hist.suffix(6))
            if v.contains(where: { !($0 > 0) }) { continue }
            let sumA = v[0] + v[1] + v[2] + v[3] + v[4]
            let sumB = v[1] + v[2] + v[3] + v[4] + v[5]
            map[code] = [sumA.rounded(), sumB.rounded(), v[5].rounded()]
        }
        return map
    }

    static func num(_ v: Any?) -> Double {
        if let d = v as? Double { return d }
        if let i = v as? Int { return Double(i) }
        if let n = v as? NSNumber { return n.doubleValue }
        if let s = v as? String { return Double(s.trimmingCharacters(in: .whitespaces)) ?? 0 }
        return 0
    }
}
