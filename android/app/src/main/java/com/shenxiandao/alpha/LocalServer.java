/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
package com.shenxiandao.alpha;

import java.io.BufferedInputStream;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketException;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 手机上的「那个 server.js」。
 *
 * 为什么要在 APK 里塞一个 HTTP 服务，而不是让 WebView 直接开 file://：
 *   1. 页面里全是 fetch('/api/...') 相对路径，file:// 下 origin 是 opaque，localStorage 和 fetch 都不正常；
 *   2. 跨域接口（东财 / 新浪 / 同花顺）必须由原生层转发，浏览器直连会被 CORS 挡掉，UA 也不对；
 *   3. 服务端还要做 GBK 解码、整包缓存、日 K 缓存 —— 这些挪到原生层比塞进 JS 稳。
 *
 * 只监听 127.0.0.1 的随机端口，外部连不进来。
 */
final class LocalServer {

    private final ServerSocket socket;
    private final ExecutorService pool;
    private final Assets assets;
    private final ApiProxy api;
    private final AtomicBoolean running = new AtomicBoolean(true);

    private LocalServer(ServerSocket socket, Assets assets, ApiProxy api) {
        this.socket = socket;
        this.assets = assets;
        this.api = api;
        this.pool = Executors.newFixedThreadPool(8);
    }

    static LocalServer start(Assets assets, ApiProxy api) throws IOException {
        ServerSocket ss = new ServerSocket(0, 64, InetAddress.getByName("127.0.0.1"));
        ss.setReuseAddress(true);
        LocalServer s = new LocalServer(ss, assets, api);
        s.loop();
        return s;
    }

    int port() {
        return socket.getLocalPort();
    }

    String baseUrl() {
        return "http://127.0.0.1:" + port();
    }

    void stop() {
        running.set(false);
        try { socket.close(); } catch (IOException ignored) { }
        pool.shutdownNow();
    }

    private void loop() {
        Thread t = new Thread(() -> {
            while (running.get()) {
                try {
                    final Socket s = socket.accept();
                    pool.execute(() -> serve(s));
                } catch (IOException e) {
                    if (!running.get()) break;
                }
            }
        }, "local-http-accept");
        t.setDaemon(true);
        t.start();
    }

    /* ---------------- 单个连接 ---------------- */

    private void serve(Socket sock) {
        try {
            sock.setSoTimeout(30000);
            sock.setTcpNoDelay(true);
            InputStream in = new BufferedInputStream(sock.getInputStream(), 16384);
            OutputStream out = new BufferedOutputStream(sock.getOutputStream(), 32768);

            String requestLine = readLine(in);
            if (requestLine == null || requestLine.isEmpty()) return;

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) return;
            String method = parts[0].toUpperCase(Locale.ROOT);
            String target = parts[1];

            Map<String, String> headers = new LinkedHashMap<>();
            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int i = line.indexOf(':');
                if (i > 0) headers.put(line.substring(0, i).trim().toLowerCase(Locale.ROOT),
                        line.substring(i + 1).trim());
            }

            byte[] reqBody = null;
            int cl = parseInt(headers.get("content-length"), 0);
            if (cl > 0 && cl <= 8 * 1024 * 1024) reqBody = readN(in, cl);

            /* 拆 path / query */
            String path = target;
            String query = "";
            int q = target.indexOf('?');
            if (q >= 0) {
                path = target.substring(0, q);
                query = target.substring(q + 1);
            }
            try {
                path = java.net.URLDecoder.decode(path, "UTF-8");
            } catch (Exception ignored) { }
            if (path.isEmpty()) path = "/";

            Res res = new Res(out, method.equals("HEAD"));

            if ("/__a".equals(path)) {
                /* A 版加密页面的密钥后半段：只在 a flavor 的 assets 里有这个文件，
                 * 普通版没有，返回 404 即可（普通版页面不请求它）。 */
                if (assets.exists("__a")) {
                    res.header("Cache-Control", "no-store");
                    res.status(200).bytes("text/plain; charset=utf-8", assets.read("__a"));
                } else {
                    res.text(404, "");
                }
            } else if (path.startsWith("/api/")) {
                api.handle(path, query, method, reqBody, headers, res);
            } else {
                serveAsset(path, headers, res);
            }
            res.finish();
        } catch (SocketException ignored) {
            /* 页面刷新 / 关掉 WebView 时会直接断连，正常现象 */
        } catch (Exception e) {
            Logx.w("serve: " + e);
        } finally {
            try { sock.close(); } catch (IOException ignored) { }
        }
    }

    private void serveAsset(String path, Map<String, String> headers, Res res) throws IOException {
        String rel = path.startsWith("/") ? path.substring(1) : path;
        if (rel.isEmpty()) rel = "index.html";
        /* 目录穿越（理论上不会有，但多一行判断不亏） */
        if (rel.contains("..")) {
            res.text(403, "forbidden");
            return;
        }
        if (!assets.exists(rel)) {
            /* 单页应用：不认识的路径回 index.html，别让刷新 404 */
            if (rel.indexOf('.') < 0) rel = "index.html";
            else {
                res.status(404).bytes("text/plain; charset=utf-8", "not found".getBytes("UTF-8"));
                return;
            }
        }

        String type = mimeOf(rel);
        long size = assets.size(rel);

        String range = headers.get("range");
        if (range != null && range.startsWith("bytes=") && size > 0) {
            long[] r = parseRange(range, size);
            if (r == null) {
                res.header("Content-Range", "bytes */" + size);
                res.status(416).end();
                return;
            }
            int len = (int) (r[1] - r[0] + 1);
            byte[] buf = assets.readRange(rel, r[0], len);
            res.header("Content-Range", "bytes " + r[0] + "-" + (r[0] + buf.length - 1) + "/" + size);
            res.header("Accept-Ranges", "bytes");
            res.header("Cache-Control", "public, max-age=86400");
            res.status(206).bytes(type, buf);
            return;
        }

        byte[] data = assets.read(rel);
        res.header("Accept-Ranges", "bytes");
        /* 页面和 data.js 必须每次问一次服务器，否则改了版本还在跑旧的 */
        res.header("Cache-Control", rel.endsWith(".html") || rel.endsWith(".js")
                ? "no-cache" : "public, max-age=86400");
        res.status(200).bytes(type, data);
    }

    private static long[] parseRange(String header, long size) {
        try {
            String spec = header.substring(6).trim();
            int dash = spec.indexOf('-');
            if (dash < 0) return null;
            String a = spec.substring(0, dash).trim();
            String b = spec.substring(dash + 1).trim();
            long start;
            long end;
            if (a.isEmpty()) {
                long tail = Long.parseLong(b);
                start = Math.max(0, size - tail);
                end = size - 1;
            } else {
                start = Long.parseLong(a);
                end = b.isEmpty() ? size - 1 : Math.min(Long.parseLong(b), size - 1);
            }
            if (start > end || start >= size) return null;
            return new long[]{start, end};
        } catch (Exception e) {
            return null;
        }
    }

    private static String mimeOf(String name) {
        String n = name.toLowerCase(Locale.ROOT);
        if (n.endsWith(".html") || n.endsWith(".htm")) return "text/html; charset=utf-8";
        if (n.endsWith(".js")) return "application/javascript; charset=utf-8";
        if (n.endsWith(".css")) return "text/css; charset=utf-8";
        if (n.endsWith(".json")) return "application/json; charset=utf-8";
        if (n.endsWith(".png")) return "image/png";
        if (n.endsWith(".jpg") || n.endsWith(".jpeg")) return "image/jpeg";
        if (n.endsWith(".gif")) return "image/gif";
        if (n.endsWith(".svg")) return "image/svg+xml";
        if (n.endsWith(".webp")) return "image/webp";
        if (n.endsWith(".mp4")) return "video/mp4";
        if (n.endsWith(".woff2")) return "font/woff2";
        if (n.endsWith(".woff")) return "font/woff";
        if (n.endsWith(".ttf")) return "font/ttf";
        if (n.endsWith(".txt")) return "text/plain; charset=utf-8";
        return "application/octet-stream";
    }

    /* ---------------- 小工具 ---------------- */

    private static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(128);
        int c;
        boolean any = false;
        while ((c = in.read()) != -1) {
            any = true;
            if (c == '\n') break;
            if (c != '\r') bos.write(c);
            if (bos.size() > 8192) break;
        }
        if (!any) return null;
        return new String(bos.toByteArray(), "UTF-8");
    }

    private static byte[] readN(InputStream in, int n) throws IOException {
        byte[] buf = new byte[n];
        int off = 0;
        while (off < n) {
            int r = in.read(buf, off, n - off);
            if (r <= 0) break;
            off += r;
        }
        if (off == n) return buf;
        byte[] cut = new byte[off];
        System.arraycopy(buf, 0, cut, 0, off);
        return cut;
    }

    static int parseInt(String s, int def) {
        if (s == null) return def;
        try { return Integer.parseInt(s.trim()); } catch (Exception e) { return def; }
    }

    /* ---------------- 响应 ---------------- */

    static final class Res {
        private final OutputStream out;
        private final boolean headOnly;
        private final Map<String, String> headers = new LinkedHashMap<>();
        private int status = 200;
        private byte[] body = new byte[0];
        private String type = "text/plain; charset=utf-8";
        private boolean done;

        Res(OutputStream out, boolean headOnly) {
            this.out = out;
            this.headOnly = headOnly;
        }

        Res status(int code) {
            this.status = code;
            return this;
        }

        Res header(String k, String v) {
            headers.put(k, v);
            return this;
        }

        Res bytes(String contentType, byte[] data) {
            this.type = contentType;
            this.body = data == null ? new byte[0] : data;
            return this;
        }

        void text(int code, String s) {
            this.status = code;
            this.type = "text/plain; charset=utf-8";
            try { this.body = s.getBytes("UTF-8"); } catch (Exception e) { this.body = new byte[0]; }
        }

        void json(int code, String s) {
            this.status = code;
            this.type = "application/json; charset=utf-8";
            try { this.body = s.getBytes("UTF-8"); } catch (Exception e) { this.body = new byte[0]; }
        }

        void end() {
            this.body = new byte[0];
        }

        /* AI 对话要一个字一个字往外冒，不能攒完再发。
         * 不发 Content-Length，靠 Connection: close 让浏览器读到 EOF —— 比手写 chunked 省事且够用。 */
        OutputStream beginStream(String contentType) throws IOException {
            done = true;                 /* finish() 不再接管 */
            StringBuilder sb = new StringBuilder(256);
            sb.append("HTTP/1.1 200 OK\r\n");
            sb.append("Content-Type: ").append(contentType).append("\r\n");
            sb.append("Cache-Control: no-cache, no-transform\r\n");
            sb.append("Access-Control-Allow-Origin: *\r\n");
            sb.append("Connection: close\r\n\r\n");
            out.write(sb.toString().getBytes("UTF-8"));
            out.flush();
            return out;
        }

        void finish() throws IOException {
            if (done) return;
            done = true;
            StringBuilder sb = new StringBuilder(256);
            sb.append("HTTP/1.1 ").append(status).append(' ').append(reason(status)).append("\r\n");
            if (!headers.containsKey("Content-Type")) {
                sb.append("Content-Type: ").append(type).append("\r\n");
            }
            for (Map.Entry<String, String> e : headers.entrySet()) {
                sb.append(e.getKey()).append(": ").append(e.getValue()).append("\r\n");
            }
            sb.append("Content-Length: ").append(body.length).append("\r\n");
            sb.append("Access-Control-Allow-Origin: *\r\n");
            sb.append("Connection: close\r\n\r\n");
            out.write(sb.toString().getBytes("UTF-8"));
            if (!headOnly && body.length > 0) out.write(body);
            out.flush();
        }

        private static String reason(int code) {
            switch (code) {
                case 200: return "OK";
                case 204: return "No Content";
                case 206: return "Partial Content";
                case 304: return "Not Modified";
                case 400: return "Bad Request";
                case 403: return "Forbidden";
                case 404: return "Not Found";
                case 416: return "Range Not Satisfiable";
                case 429: return "Too Many Requests";
                case 500: return "Internal Server Error";
                case 502: return "Bad Gateway";
                case 503: return "Service Unavailable";
                default: return "OK";
            }
        }
    }
}
