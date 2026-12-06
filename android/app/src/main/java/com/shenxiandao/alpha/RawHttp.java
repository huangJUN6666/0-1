package com.shenxiandao.alpha;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.zip.GZIPInputStream;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

/**
 * 手写 HTTP/1.1 客户端，只在 HttpURLConnection 失败时兜底。
 *
 * 为什么需要它：东财 push2 在 HTTP/2 上会「响应发到一半直接 RST」，
 * Android 的 HttpURLConnection 底层是 OkHttp，协商到 h2 就报
 * unexpected end of stream，重试、关 keep-alive 都不解决。
 * 这里强制 HTTP/1.1（把 ALPN 写死成 http/1.1），同一个请求立刻就通了。
 *
 * 只支持 GET/POST + Content-Length / chunked / 读到关闭 三种响应体，够用了。
 */
final class RawHttp {

    static Http.R request(String urlStr, String method, Map<String, String> headers,
                          byte[] body, int timeoutMs) throws IOException {
        URL u = new URL(urlStr);
        boolean tls = "https".equalsIgnoreCase(u.getProtocol());
        String host = u.getHost();
        int port = u.getPort() > 0 ? u.getPort() : (tls ? 443 : 80);
        String path = u.getFile();
        if (path == null || path.isEmpty()) path = "/";

        Socket raw = new Socket();
        Socket sock = raw;
        try {
            raw.connect(new InetSocketAddress(host, port), timeoutMs);
            raw.setSoTimeout(timeoutMs);
            if (tls) {
                SSLSocketFactory f = (SSLSocketFactory) SSLSocketFactory.getDefault();
                SSLSocket ssl = (SSLSocket) f.createSocket(raw, host, port, true);
                /* 关键：ALPN 只报 http/1.1，别让它协商成 h2 */
                try {
                    SSLParameters p = ssl.getSSLParameters();
                    p.setApplicationProtocols(new String[]{"http/1.1"});
                    ssl.setSSLParameters(p);
                } catch (Throwable ignored) { }
                ssl.startHandshake();
                sock = ssl;
            }

            StringBuilder sb = new StringBuilder(512);
            sb.append(method == null ? "GET" : method).append(' ').append(path).append(" HTTP/1.1\r\n");
            sb.append("Host: ").append(host).append("\r\n");
            sb.append("User-Agent: ").append(Http.UA).append("\r\n");
            sb.append("Accept: */*\r\n");
            sb.append("Accept-Encoding: identity\r\n");
            sb.append("Connection: close\r\n");
            if (headers != null) {
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    String k = e.getKey();
                    if (k == null) continue;
                    String lower = k.toLowerCase(Locale.ROOT);
                    if (lower.equals("host") || lower.equals("connection")
                            || lower.equals("user-agent") || lower.equals("accept-encoding")) continue;
                    sb.append(k).append(": ").append(e.getValue()).append("\r\n");
                }
            }
            if (body != null && body.length > 0) {
                sb.append("Content-Length: ").append(body.length).append("\r\n");
            }
            sb.append("\r\n");

            OutputStream out = sock.getOutputStream();
            out.write(sb.toString().getBytes("UTF-8"));
            if (body != null && body.length > 0) out.write(body);
            out.flush();

            InputStream in = new BufferedInputStream(sock.getInputStream(), 16384);
            Http.R r = new Http.R();

            String statusLine = readLine(in);
            if (statusLine == null) throw new IOException("空响应");
            String[] sp = statusLine.split(" ");
            r.status = sp.length > 1 ? Integer.parseInt(sp[1].trim()) : 0;

            String line;
            while ((line = readLine(in)) != null && !line.isEmpty()) {
                int i = line.indexOf(':');
                if (i <= 0) continue;
                r.headers.put(line.substring(0, i).trim().toLowerCase(Locale.ROOT),
                        line.substring(i + 1).trim());
            }
            r.contentType = r.headers.containsKey("content-type") ? r.headers.get("content-type") : "";

            byte[] payload;
            String te = r.headers.get("transfer-encoding");
            if (te != null && te.toLowerCase(Locale.ROOT).contains("chunked")) {
                payload = readChunked(in);
            } else {
                int len = -1;
                String cl = r.headers.get("content-length");
                if (cl != null) {
                    try {
                        len = Integer.parseInt(cl.trim());
                    } catch (Exception ignored) { }
                }
                payload = len >= 0 ? readN(in, len) : Http.readAll(in);
            }

            String ce = r.headers.get("content-encoding");
            if (ce != null && ce.toLowerCase(Locale.ROOT).contains("gzip") && payload.length > 2) {
                try {
                    GZIPInputStream gz = new GZIPInputStream(new java.io.ByteArrayInputStream(payload));
                    payload = Http.readAll(gz);
                } catch (Exception ignored) { }
            }
            r.body = payload;
            return r;
        } finally {
            try {
                sock.close();
            } catch (IOException ignored) { }
            if (sock != raw) {
                try {
                    raw.close();
                } catch (IOException ignored) { }
            }
        }
    }

    private static byte[] readChunked(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        while (true) {
            String sizeLine = readLine(in);
            if (sizeLine == null) break;
            sizeLine = sizeLine.trim();
            if (sizeLine.isEmpty()) continue;
            int semi = sizeLine.indexOf(';');
            if (semi > 0) sizeLine = sizeLine.substring(0, semi);
            int size;
            try {
                size = Integer.parseInt(sizeLine, 16);
            } catch (Exception e) {
                break;
            }
            if (size == 0) {
                /* 吃掉 trailer */
                String t;
                while ((t = readLine(in)) != null && !t.isEmpty()) { }
                break;
            }
            bos.write(readN(in, size));
            readLine(in);
        }
        return bos.toByteArray();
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
}
