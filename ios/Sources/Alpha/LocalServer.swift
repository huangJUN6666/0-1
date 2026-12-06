/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
import Foundation

/*
 只监听 127.0.0.1 的 HTTP 服务，对应安卓那边的 LocalServer.java。
 端口交给系统随机分，外部连不进来。

 为什么不用 file:// 或自定义 scheme：页面里全是 fetch('/api/...') 相对路径，
 file:// 下 origin 是 opaque，localStorage 每次重开都当新站点；另外东财新浪的
 CORS、新浪要的 Referer、财联社的签名、板块的 GBK 都得在原生层处理。
*/
final class LocalServer {

    private let assets: Assets
    private let api: ApiProxy
    private var listenFd: Int32 = -1
    private(set) var port: Int = 0
    private var running = true
    private let gate = DispatchSemaphore(value: 8)

    init(assets: Assets, api: ApiProxy) {
        self.assets = assets
        self.api = api
    }

    var baseURL: String { return "http://127.0.0.1:\(port)" }

    func start() throws {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        if fd < 0 { throw ServerError("socket() 失败") }

        var on: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = in_port_t(0).bigEndian
        addr.sin_addr.s_addr = inet_addr("127.0.0.1")

        let bindRC: Int32 = withUnsafePointer(to: &addr) { p in
            p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if bindRC != 0 {
            close(fd)
            throw ServerError("bind(127.0.0.1:0) 失败")
        }
        if listen(fd, 64) != 0 {
            close(fd)
            throw ServerError("listen() 失败")
        }

        var name = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameRC: Int32 = withUnsafeMutablePointer(to: &name) { p in
            p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                getsockname(fd, sa, &len)
            }
        }
        if nameRC == 0 {
            port = Int(UInt16(bigEndian: name.sin_port))
        }
        listenFd = fd

        let t = Thread { [weak self] in self?.acceptLoop() }
        t.name = "alpha-accept"
        t.stackSize = 512 * 1024
        t.start()
    }

    func stop() {
        running = false
        if listenFd >= 0 { close(listenFd) }
        listenFd = -1
    }

    private func acceptLoop() {
        while running {
            var caddr = sockaddr_in()
            var clen = socklen_t(MemoryLayout<sockaddr_in>.size)
            // accept 要 UnsafeMutablePointer<sockaddr>，这里用 withUnsafePointer 编译不过
            let cfd: Int32 = withUnsafeMutablePointer(to: &caddr) { p in
                p.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    accept(listenFd, sa, &clen)
                }
            }
            if cfd < 0 {
                if !running { break }
                usleep(20000)
                continue
            }
            // 页面刷新会直接掐连接，往已关闭的 socket 写会收 SIGPIPE（默认杀进程）
            var on: Int32 = 1
            setsockopt(cfd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))

            gate.wait()
            let t = Thread { [weak self] in
                self?.serve(cfd)
                close(cfd)
                self?.gate.signal()
            }
            t.stackSize = 512 * 1024
            t.start()
        }
    }

    private func serve(_ fd: Int32) {
        var tv = timeval(tv_sec: 30, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

        let reader = SocketReader(fd: fd)
        guard let line = reader.readLine(), !line.isEmpty else { return }
        let parts = line.split(separator: " ")
        if parts.count < 2 { return }
        let method = String(parts[0]).uppercased()
        let target = String(parts[1])

        var headers: [String: String] = [:]
        while let h = reader.readLine() {
            if h.isEmpty { break }
            if let i = h.firstIndex(of: ":") {
                let k = String(h[h.startIndex..<i]).trimmingCharacters(in: .whitespaces).lowercased()
                let v = String(h[h.index(after: i)...]).trimmingCharacters(in: .whitespaces)
                headers[k] = v
            }
        }

        var body: Data? = nil
        let cl = Int(headers["content-length"] ?? "") ?? 0
        if cl > 0 && cl <= 8 * 1024 * 1024 {
            body = reader.readN(cl)
        }

        var path = target
        var query = ""
        if let q = target.firstIndex(of: "?") {
            path = String(target[target.startIndex..<q])
            query = String(target[target.index(after: q)...])
        }
        if let decoded = path.removingPercentEncoding { path = decoded }
        if path.isEmpty { path = "/" }

        let res = HttpResponse(fd: fd, headOnly: method == "HEAD")
        if path.hasPrefix("/api/") {
            api.handle(path: path, query: query, method: method,
                       body: body ?? Data(), headers: headers, res: res)
        } else {
            serveAsset(path, headers, res)
        }
        res.finish()
    }

    private func serveAsset(_ path: String, _ headers: [String: String], _ res: HttpResponse) {
        var rel = path.hasPrefix("/") ? String(path.dropFirst()) : path
        if rel.isEmpty { rel = "index.html" }
        if rel.contains("..") {
            res.text(403, "forbidden")
            return
        }
        if !assets.exists(rel) {
            // 单页应用，不认识的路径回 index.html，别让刷新 404
            if !rel.contains(".") {
                rel = "index.html"
            } else {
                res.bytes("text/plain; charset=utf-8", Data("not found".utf8))
                return
            }
        }

        let type = Assets.mime(rel)
        let size = assets.size(rel)

        if let range = headers["range"], range.hasPrefix("bytes="), size > 0,
           let r = Assets.parseRange(range, size) {
            let len = Int(r.1 - r.0 + 1)
            let buf = assets.read(rel, offset: r.0, length: len)
            res.header("Content-Range", "bytes \(r.0)-\(r.0 + Int64(buf.count) - 1)/\(size)")
            res.header("Accept-Ranges", "bytes")
            res.header("Cache-Control", "public, max-age=86400")
            res.status(206).bytes(type, buf)
            return
        }

        let data = assets.read(rel)
        res.header("Accept-Ranges", "bytes")
        // 页面和 data.js 每次都问服务器，不然改了版本还在跑旧的
        let noCache = rel.hasSuffix(".html") || rel.hasSuffix(".js")
        res.header("Cache-Control", noCache ? "no-cache" : "public, max-age=86400")
        res.status(200).bytes(type, data)
    }

    struct ServerError: LocalizedError {
        let msg: String
        init(_ m: String) { msg = m }
        var errorDescription: String? { return msg }
    }
}

final class SocketReader {
    private let fd: Int32
    private var buf = [UInt8](repeating: 0, count: 16384)
    private var pos = 0
    private var len = 0
    private var eof = false

    init(fd: Int32) { self.fd = fd }

    private func fill() -> Bool {
        if pos < len { return true }
        if eof { return false }
        // 必须用 withUnsafeMutableBytes，&buf 传的是栈上那个数组头
        let n = buf.withUnsafeMutableBytes { raw -> Int in
            guard let base = raw.baseAddress else { return -1 }
            return recv(fd, base, raw.count, 0)
        }
        if n <= 0 { eof = true; return false }
        pos = 0
        len = n
        return true
    }

    func readLine() -> String? {
        var out = [UInt8]()
        var any = false
        while true {
            if !fill() { break }
            let c = buf[pos]
            pos += 1
            any = true
            if c == 0x0A { break }
            if c != 0x0D { out.append(c) }
            if out.count > 8192 { break }
        }
        if !any { return nil }
        return String(bytes: out, encoding: .utf8) ?? ""
    }

    func readN(_ n: Int) -> Data? {
        if n <= 0 { return Data() }
        var out = Data()
        out.reserveCapacity(n)
        while out.count < n {
            if !fill() { break }
            let take = min(n - out.count, len - pos)
            out.append(contentsOf: buf[pos..<(pos + take)])
            pos += take
        }
        return out
    }
}

final class HttpResponse {
    private let fd: Int32
    private let headOnly: Bool
    private var statusCode = 200
    private var type = "text/plain; charset=utf-8"
    private var headerLines: [String] = []
    private var payload = Data()
    private var done = false

    init(fd: Int32, headOnly: Bool) {
        self.fd = fd
        self.headOnly = headOnly
    }

    @discardableResult
    func status(_ code: Int) -> HttpResponse {
        statusCode = code
        return self
    }

    @discardableResult
    func header(_ k: String, _ v: String) -> HttpResponse {
        headerLines.append("\(k): \(v)")
        return self
    }

    @discardableResult
    func bytes(_ contentType: String, _ data: Data) -> HttpResponse {
        type = contentType
        payload = data
        return self
    }

    func text(_ code: Int, _ s: String) {
        statusCode = code
        type = "text/plain; charset=utf-8"
        payload = Data(s.utf8)
    }

    func json(_ code: Int, _ s: String) {
        statusCode = code
        type = "application/json; charset=utf-8"
        payload = Data(s.utf8)
    }

    func end() {
        payload = Data()
    }

    /// 流式输出。不发 Content-Length，靠 Connection: close 让浏览器读到 EOF，
    /// 比手写 chunked 省事，够用。
    @discardableResult
    func beginStream(_ contentType: String) -> StreamWriter {
        done = true
        var head = "HTTP/1.1 200 OK\r\n"
        head += "Content-Type: \(contentType)\r\n"
        head += "Cache-Control: no-cache, no-transform\r\n"
        head += "Access-Control-Allow-Origin: *\r\n"
        head += "Connection: close\r\n\r\n"
        Socket.write(fd, Data(head.utf8))
        return StreamWriter(fd: fd)
    }

    func finish() {
        if done { return }
        done = true
        var head = "HTTP/1.1 \(statusCode) \(HttpResponse.reason(statusCode))\r\n"
        head += "Content-Type: \(type)\r\n"
        for l in headerLines { head += l + "\r\n" }
        head += "Content-Length: \(payload.count)\r\n"
        head += "Access-Control-Allow-Origin: *\r\n"
        head += "Connection: close\r\n\r\n"
        Socket.write(fd, Data(head.utf8))
        if !headOnly && !payload.isEmpty {
            Socket.write(fd, payload)
        }
    }

    static func reason(_ code: Int) -> String {
        switch code {
        case 200: return "OK"
        case 204: return "No Content"
        case 206: return "Partial Content"
        case 304: return "Not Modified"
        case 400: return "Bad Request"
        case 403: return "Forbidden"
        case 404: return "Not Found"
        case 413: return "Payload Too Large"
        case 416: return "Range Not Satisfiable"
        case 429: return "Too Many Requests"
        case 500: return "Internal Server Error"
        case 502: return "Bad Gateway"
        case 503: return "Service Unavailable"
        default: return "OK"
        }
    }
}

final class StreamWriter {
    private let fd: Int32
    init(fd: Int32) { self.fd = fd }
    func write(_ data: Data) { Socket.write(fd, data) }
}

enum Socket {
    static func write(_ fd: Int32, _ data: Data) {
        if data.isEmpty { return }
        data.withUnsafeBytes { raw in
            guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
            var off = 0
            while off < data.count {
                let n = send(fd, base + off, data.count - off, 0)
                if n <= 0 { break }
                off += n
            }
        }
    }
}
