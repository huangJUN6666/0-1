/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
import Foundation
import CoreFoundation

/*
 上游请求的薄封装。UA 写死桌面 Chrome：腾讯、东财、同花顺都挑 UA，
 WKWebView 自己那串 Safari 打过去会被 WAF 回一张 HTML 挑战页。
*/

struct HttpResult {
    var status: Int = 0
    var body = Data()
    var contentType: String = ""
    var headers: [String: String] = [:]

    func text() -> String {
        return text(nil)
    }

    /// charset 传 "GBK" 之类，解不出来退 UTF-8，不返回 nil
    func text(_ charset: String?) -> String {
        if let cs = charset, !cs.isEmpty {
            if let s = Http.decode(body, charset: cs) { return s }
        }
        return String(data: body, encoding: .utf8) ?? ""
    }
}

enum Http {

    static let ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    private static let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 30
        cfg.timeoutIntervalForResource = 120
        cfg.httpMaximumConnectionsPerHost = 8
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.httpShouldSetCookies = false
        return URLSession(configuration: cfg)
    }()

    static func h(_ kv: String...) -> [String: String] {
        var m: [String: String] = [:]
        var i = 0
        while i + 1 < kv.count {
            m[kv[i]] = kv[i + 1]
            i += 2
        }
        return m
    }

    static func get(_ url: String, _ headers: [String: String] = [:], _ timeoutMs: Int = 15000) throws -> HttpResult {
        return try req(url, "GET", headers, nil, timeoutMs)
    }

    static func req(_ url: String, _ method: String, _ headers: [String: String],
                    _ body: Data?, _ timeoutMs: Int) throws -> HttpResult {
        var lastError: Error? = nil
        for attempt in 0..<2 {
            do {
                return try once(url, method, headers, body, timeoutMs)
            } catch {
                lastError = error
                if attempt == 0 {
                    Thread.sleep(forTimeInterval: 0.12)
                }
            }
        }
        throw lastError ?? NSError(domain: "alpha.http", code: -1,
                                   userInfo: [NSLocalizedDescriptionKey: "请求失败 \(url)"])
    }

    private static func once(_ url: String, _ method: String, _ headers: [String: String],
                             _ body: Data?, _ timeoutMs: Int) throws -> HttpResult {
        guard let u = URL(string: url) else {
            throw NSError(domain: "alpha.http", code: -2,
                          userInfo: [NSLocalizedDescriptionKey: "地址无效: \(url)"])
        }
        var r = URLRequest(url: u)
        r.httpMethod = method
        let t = timeoutMs <= 0 ? 15.0 : Double(timeoutMs) / 1000.0
        r.timeoutInterval = t

        // 默认头先写，调用方的头后覆盖，反了会出现两个 User-Agent
        r.setValue(ua, forHTTPHeaderField: "User-Agent")
        r.setValue("*/*", forHTTPHeaderField: "Accept")
        // 要明文，个别 CDN 会自己压，解压逻辑写错就是乱码
        r.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
        for (k, v) in headers {
            if k.isEmpty { continue }
            r.setValue(v, forHTTPHeaderField: k)
        }
        if let b = body, b.count > 0 {
            r.httpBody = b
            if r.value(forHTTPHeaderField: "Content-Type") == nil {
                r.setValue("application/json; charset=utf-8", forHTTPHeaderField: "Content-Type")
            }
        }

        var out = HttpResult()
        var failure: Error? = nil
        let sem = DispatchSemaphore(value: 0)

        let task = session.dataTask(with: r) { data, resp, err in
            if let e = err {
                failure = e
            } else if let http = resp as? HTTPURLResponse {
                out.status = http.statusCode
                out.body = data ?? Data()
                out.contentType = http.value(forHTTPHeaderField: "Content-Type") ?? ""
                for (k, v) in http.allHeaderFields {
                    if let kk = k as? String, let vv = v as? String {
                        out.headers[kk.lowercased()] = vv
                    }
                }
            } else {
                failure = NSError(domain: "alpha.http", code: -3,
                                  userInfo: [NSLocalizedDescriptionKey: "没有响应"])
            }
            sem.signal()
        }
        task.resume()

        // URLSession 的超时只管到开始收数据，慢接口常在收的过程中卡住，多等 3 秒
        if sem.wait(timeout: .now() + t + 3.0) == .timedOut {
            task.cancel()
            throw NSError(domain: "alpha.http", code: -4,
                          userInfo: [NSLocalizedDescriptionKey: "请求超时（\(Int(t)) 秒）"])
        }
        if let e = failure { throw e }
        return out
    }

    static func decode(_ data: Data, charset: String) -> String? {
        let cs = charset.uppercased()
        if cs.contains("GB") {
            let enc = CFStringConvertEncodingToNSStringEncoding(
                CFStringEncoding(CFStringEncodings.GB_18030_2000.rawValue))
            if enc != 0, let s = String(data: data, encoding: String.Encoding(rawValue: enc)) {
                return s
            }
        } else if cs.contains("8859") {
            return String(data: data, encoding: .isoLatin1)
        }
        return String(data: data, encoding: .utf8)
    }

    /// 对齐 Java 的 URLEncoder.encode：空格变 +，只留 A-Za-z0-9-_.*
    /// 东财搜索把整串 JSON 编码成 param，错一个字符就 400
    static func enc(_ s: String) -> String {
        var out = ""
        for u in s.unicodeScalars {
            let v = u.value
            let keep = (v >= 0x30 && v <= 0x39)
                || (v >= 0x41 && v <= 0x5A)
                || (v >= 0x61 && v <= 0x7A)
                || v == 0x2D || v == 0x5F || v == 0x2E || v == 0x2A
            if keep {
                out.unicodeScalars.append(u)
            } else if v == 0x20 {
                out += "+"
            } else {
                for b in String(u).utf8 {
                    out += String(format: "%%%02X", b)
                }
            }
        }
        return out
    }

    static func query(_ raw: String) -> [String: String] {
        var m: [String: String] = [:]
        if raw.isEmpty { return m }
        for kv in raw.split(separator: "&", omittingEmptySubsequences: true) {
            let s = String(kv)
            if let eq = s.firstIndex(of: "=") {
                let k = String(s[s.startIndex..<eq])
                let v = String(s[s.index(after: eq)...])
                m[unescape(k)] = unescape(v)
            } else {
                m[unescape(s)] = ""
            }
        }
        return m
    }

    static func unescape(_ s: String) -> String {
        if !s.contains("%") && !s.contains("+") { return s }
        return s.replacingOccurrences(of: "+", with: " ")
            .removingPercentEncoding ?? s
    }
}
