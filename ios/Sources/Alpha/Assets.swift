import Foundation

/*
 打包进 App 的网页资源。
 位置随构建方式变：Xcode 是 bundle/www，SwiftPM 是 <包名>_<目标>.bundle/www，
 老式打包直接放根目录。启动时按顺序试，第一个有 index.html 的算数。
*/
struct Assets {

    private let root: URL?

    init() {
        root = Assets.locate()
    }

    private static func locate() -> URL? {
        let main = Bundle.main.resourceURL ?? Bundle.main.bundleURL
        var tries: [URL] = [
            main.appendingPathComponent("www"),
            main.appendingPathComponent("Resources/www"),
            Bundle.main.bundleURL.appendingPathComponent("www"),
            main
        ]
        // SwiftPM 的 bundle 名字带哈希，不能写死
        if let list = try? FileManager.default.contentsOfDirectory(at: main,
                                                                  includingPropertiesForKeys: nil) {
            for u in list where u.pathExtension == "bundle" {
                tries.insert(u.appendingPathComponent("www"), at: 2)
            }
        }
        for t in tries {
            let idx = t.appendingPathComponent("index.html")
            if FileManager.default.fileExists(atPath: idx.path) { return t }
        }
        return nil
    }

    var ready: Bool { return root != nil }

    private func url(_ rel: String) -> URL? {
        guard let r = root else { return nil }
        let clean = rel.hasPrefix("/") ? String(rel.dropFirst()) : rel
        return r.appendingPathComponent(clean)
    }

    func exists(_ rel: String) -> Bool {
        guard let u = url(rel) else { return false }
        return FileManager.default.fileExists(atPath: u.path)
    }

    func size(_ rel: String) -> Int64 {
        guard let u = url(rel),
              let attrs = try? FileManager.default.attributesOfItem(atPath: u.path),
              let n = attrs[.size] as? NSNumber else { return 0 }
        return n.int64Value
    }

    func read(_ rel: String) -> Data {
        guard let u = url(rel), let d = try? Data(contentsOf: u) else { return Data() }
        return d
    }

    func read(_ rel: String, offset: Int64, length: Int) -> Data {
        guard let u = url(rel),
              let fh = try? FileHandle(forReadingFrom: u) else { return Data() }
        defer { try? fh.close() }
        do {
            try fh.seek(toOffset: UInt64(offset))
            return fh.readData(ofLength: length)
        } catch {
            return Data()
        }
    }

    static func mime(_ name: String) -> String {
        let n = name.lowercased()
        if n.hasSuffix(".html") || n.hasSuffix(".htm") { return "text/html; charset=utf-8" }
        if n.hasSuffix(".js") { return "application/javascript; charset=utf-8" }
        if n.hasSuffix(".css") { return "text/css; charset=utf-8" }
        if n.hasSuffix(".json") { return "application/json; charset=utf-8" }
        if n.hasSuffix(".png") { return "image/png" }
        if n.hasSuffix(".jpg") || n.hasSuffix(".jpeg") { return "image/jpeg" }
        if n.hasSuffix(".gif") { return "image/gif" }
        if n.hasSuffix(".svg") { return "image/svg+xml" }
        if n.hasSuffix(".webp") { return "image/webp" }
        if n.hasSuffix(".mp4") { return "video/mp4" }
        if n.hasSuffix(".woff2") { return "font/woff2" }
        if n.hasSuffix(".woff") { return "font/woff" }
        if n.hasSuffix(".ttf") { return "font/ttf" }
        if n.hasSuffix(".txt") { return "text/plain; charset=utf-8" }
        return "application/octet-stream"
    }

    static func parseRange(_ header: String, _ size: Int64) -> (Int64, Int64)? {
        guard header.hasPrefix("bytes=") else { return nil }
        let spec = String(header.dropFirst(6)).trimmingCharacters(in: .whitespaces)
        let parts = spec.split(separator: "-", omittingEmptySubsequences: false)
        if parts.count != 2 { return nil }
        let a = String(parts[0]).trimmingCharacters(in: .whitespaces)
        let b = String(parts[1]).trimmingCharacters(in: .whitespaces)
        if a.isEmpty {
            guard let tail = Int64(b), tail > 0 else { return nil }
            let start = max(0, size - tail)
            return (start, size - 1)
        }
        guard let start = Int64(a) else { return nil }
        var end = size - 1
        if !b.isEmpty, let e = Int64(b) { end = min(e, size - 1) }
        if start > end || start >= size { return nil }
        return (start, end)
    }
}

/*
 配置存储。首启把包里带的 preset 铺一次，之后用户改什么存什么。
 preset 换了内容（补历史、改默认源）时靠 _presetVer 触发一次补录，否则老装机
 永远停在第一次装进去的那份配置上。
*/
final class Store {

    let dir: URL

    init() {
        let base = FileManager.default.urls(for: .applicationSupportDirectory,
                                           in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        dir = base.appendingPathComponent("alpha", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        seed("preset-store.json", "store.json")
        seed("preset-secrets.json", "secrets.json")
        adopt()
    }

    private func loadAsset(_ name: String) -> Data? {
        var candidates: [URL] = []
        let res = Bundle.main.resourceURL ?? Bundle.main.bundleURL
        candidates.append(res.appendingPathComponent(name))
        candidates.append(Bundle.main.bundleURL.appendingPathComponent(name))
        if let list = try? FileManager.default.contentsOfDirectory(at: res,
                                                                  includingPropertiesForKeys: nil) {
            for u in list where u.pathExtension == "bundle" {
                candidates.append(u.appendingPathComponent(name))
            }
        }
        for c in candidates {
            guard let d = try? Data(contentsOf: c), !d.isEmpty else { continue }
            return d
        }
        return nil
    }

    private func seed(_ asset: String, _ target: String) {
        if FileManager.default.fileExists(atPath: path(target)) { return }
        guard let d = loadAsset(asset) else { return }
        // 坏 JSON 铺进去页面会整个起不来，先验一下
        if (try? JSONSerialization.jsonObject(with: d)) == nil { return }
        try? d.write(to: URL(fileURLWithPath: path(target)))
    }

    /*
     包里的配置比本机新，就把新增的部分补进来。
     只补不用覆盖：普通键本机有值就保留，历史类按日期取并集 —— 用户自己新选的期不会被冲掉。
     */
    private func adopt() {
        guard let pd = loadAsset("preset-store.json"),
              let preset = ApiProxy.dict(pd),
              let ver = preset["_presetVer"] as? String, !ver.isEmpty else { return }
        var cur = read("store.json")
        if cur.isEmpty { return }
        if (cur["_presetVer"] as? String) == ver { return }

        for (k, v) in preset {
            if k == "_presetVer" { continue }
            guard let pv = v as? String else { continue }
            let cv = cur[k] as? String
            if k == "alpha.history" || k == "alpha.b2store" {
                if let m = Store.mergeDaily(cv, pv) { cur[k] = m }
            } else if cv == nil || (cv ?? "").isEmpty || (cv ?? "") == "[]" || (cv ?? "") == "{}" {
                cur[k] = pv
            }
        }
        cur["_presetVer"] = ver
        write("store.json", cur)
    }

    /// 这份存档里有几条记录
    static func dailyCount(_ raw: String?) -> Int {
        guard let d = (raw ?? "").data(using: .utf8),
              let o = ApiProxy.dict(d),
              let l = o["list"] as? [[String: Any]] else { return 0 }
        return l.count
    }

    /// 补历史：内置的那几期直接盖过去，只把比它更新的期接在后面。
    /// 重叠日期以内置为准 —— 同一天两份内容可能不一样，页面上就是「数据不对」。
    /// 没有变化（或内置为空）返回 nil。
    static func mergeDaily(_ cur: String?, _ pre: String) -> String? {
        guard let pd = pre.data(using: .utf8),
              let p = ApiProxy.dict(pd),
              let pl = p["list"] as? [[String: Any]], !pl.isEmpty else { return nil }
        var local: [[String: Any]] = []
        if let cd = (cur ?? "").data(using: .utf8),
           let c = ApiProxy.dict(cd),
           let cl = c["list"] as? [[String: Any]] {
            local = cl
        }
        var lastDate = ""
        for x in pl {
            if let d = x["date"] as? String, d > lastDate { lastDate = d }
        }
        var out = pl
        for x in local {
            if let d = x["date"] as? String, d > lastDate { out.append(x) }
        }
        out.sort { (($0["date"] as? String) ?? "") > (($1["date"] as? String) ?? "") }
        let obj: [String: Any] = ["v": 1, "list": out]
        guard let d = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]),
              let s = String(data: d, encoding: .utf8) else { return nil }
        // 和本机已有的一样就不用写
        if let cd = (cur ?? "").data(using: .utf8),
           let o = try? JSONSerialization.jsonObject(with: cd),
           let od = try? JSONSerialization.data(withJSONObject: o, options: [.sortedKeys]),
           od == d {
            return nil
        }
        return s
    }

    func path(_ name: String) -> String {
        return dir.appendingPathComponent(name).path
    }

    func raw(_ name: String) -> Data {
        return (try? Data(contentsOf: URL(fileURLWithPath: path(name)))) ?? Data()
    }

    func read(_ name: String) -> [String: Any] {
        let d = raw(name)
        if d.isEmpty { return [:] }
        if let o = ApiProxy.dict(d) { return o }
        return [:]
    }

    func write(_ name: String, _ dict: [String: Any]) {
        guard JSONSerialization.isValidJSONObject(dict) else { return }
        if let d = try? JSONSerialization.data(withJSONObject: dict, options: []) {
            try? d.write(to: URL(fileURLWithPath: path(name)))
        }
    }
}
