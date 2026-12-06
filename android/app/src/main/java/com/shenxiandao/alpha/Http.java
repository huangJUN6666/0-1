/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
package com.shenxiandao.alpha;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.zip.GZIPInputStream;

/** 上游请求的薄封装。字段和 server.js 的 upstream() 对齐：status / body / contentType。 */
final class Http {

    /** 上游对 UA 敏感（东财、腾讯、同花顺都会挑）。桌面版尾巴上挂的是 0-1/1.2，
     *  手机上换成标准 Chrome UA —— 腾讯 WAF 对非浏览器 UA 会直接回 HTML 挑战页。 */
    static final String UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

    static final class R {
        int status;
        byte[] body = new byte[0];
        String contentType = "";
        Map<String, String> headers = new LinkedHashMap<>();

        String text() {
            return new String(body, java.nio.charset.StandardCharsets.UTF_8);
        }

        String text(String charset) {
            try {
                return new String(body, charset);
            } catch (Exception e) {
                return text();
            }
        }
    }

    static R get(String url, Map<String, String> headers, int timeoutMs) throws IOException {
        return req(url, "GET", headers, null, timeoutMs);
    }

    /**
     * 转发一次。失败重试一次 —— 东财 push2 会偶发「unexpected end of stream」
     * （HTTP/2 连接被服务器提前 RST），重试基本都能过；真过不去再把异常抛给上层。
     */
    static R req(String url, String method, Map<String, String> headers, byte[] body, int timeoutMs)
            throws IOException {
        IOException last = null;
        for (int attempt = 0; attempt < 2; attempt++) {
            try {
                return once(url, method, headers, body, timeoutMs);
            } catch (IOException e) {
                last = e;
                if (attempt == 0) {
                    try {
                        Thread.sleep(120);
                    } catch (InterruptedException ignored) {
                        Thread.currentThread().interrupt();
                    }
                }
            }
        }
        /* HttpURLConnection 在 HTTP/2 上偶发被服务器 RST（东财 push2 就是这样），
         * 退到手写 HTTP/1.1 再试一次 —— 这条路上没有 h2 协商，基本都能过 */
        try {
            return RawHttp.request(url, method, headers, body, timeoutMs <= 0 ? 20000 : timeoutMs);
        } catch (IOException e) {
            throw new IOException("hc=" + (last == null ? "-" : last.getMessage())
                    + " / raw=" + e.getMessage(), e);
        }
    }

    private static R once(String url, String method, Map<String, String> headers, byte[] body, int timeoutMs)
            throws IOException {
        HttpURLConnection c = null;
        try {
            c = (HttpURLConnection) new URL(url).openConnection();
            c.setRequestMethod(method == null ? "GET" : method);
            c.setConnectTimeout(timeoutMs <= 0 ? 15000 : timeoutMs);
            c.setReadTimeout(timeoutMs <= 0 ? 15000 : timeoutMs);
            c.setInstanceFollowRedirects(true);
            c.setRequestProperty("User-Agent", UA);
            c.setRequestProperty("Accept", "*/*");
            /* 要明文：OkHttp 默认不协商压缩，但个别 CDN 会自己压，明确写死最省事 */
            c.setRequestProperty("Accept-Encoding", "identity");
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    if (e.getKey() == null || e.getValue() == null) continue;
                    c.setRequestProperty(e.getKey(), e.getValue());
                }
            }
            if (body != null && body.length > 0) {
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(body.length);
                OutputStream os = c.getOutputStream();
                try {
                    os.write(body);
                } finally {
                    os.close();
                }
            }

            R r = new R();
            r.status = c.getResponseCode();
            for (Map.Entry<String, java.util.List<String>> e : c.getHeaderFields().entrySet()) {
                if (e.getKey() != null && e.getValue() != null && !e.getValue().isEmpty()) {
                    r.headers.put(e.getKey().toLowerCase(java.util.Locale.ROOT), e.getValue().get(0));
                }
            }
            r.contentType = c.getContentType() == null ? "" : c.getContentType();

            InputStream in = r.status >= 400 ? c.getErrorStream() : c.getInputStream();
            if (in != null) {
                String enc = c.getContentEncoding();
                if (enc != null && enc.toLowerCase(java.util.Locale.ROOT).contains("gzip")) {
                    in = new GZIPInputStream(in);
                }
                r.body = readAll(in);
                in.close();
            }
            return r;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    static byte[] readAll(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream(Math.max(4096, in.available()));
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }

    static Map<String, String> h(String... kv) {
        Map<String, String> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put(kv[i], kv[i + 1]);
        return m;
    }

    /* ---------------- URL / query 小工具 ---------------- */

    static Map<String, String> query(String raw) {
        Map<String, String> m = new LinkedHashMap<>();
        if (raw == null || raw.isEmpty()) return m;
        for (String kv : raw.split("&")) {
            if (kv.isEmpty()) continue;
            int i = kv.indexOf('=');
            String k = i < 0 ? kv : kv.substring(0, i);
            String v = i < 0 ? "" : kv.substring(i + 1);
            try {
                k = java.net.URLDecoder.decode(k, "UTF-8");
                v = java.net.URLDecoder.decode(v, "UTF-8");
            } catch (Exception ignored) { }
            m.put(k, v);
        }
        return m;
    }

    static String enc(String s) {
        try {
            return java.net.URLEncoder.encode(s == null ? "" : s, "UTF-8");
        } catch (Exception e) {
            return "";
        }
    }
}
