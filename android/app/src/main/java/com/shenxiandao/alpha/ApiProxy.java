/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
package com.shenxiandao.alpha;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Callable;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * /api/* 的实现。
 *
 * 桌面上这些路由在 server.js 里（2600 行 Node）；手机上跑不了 Node，
 * 只能把「转发 + 解析」按接口搬过来。搬的时候守两条：
 *   1. 返回给前端的 JSON 结构必须跟 server.js 一模一样 —— 页面代码一行不改；
 *   2. 上游 URL / Referer / UA 也照抄，数据源不认第二套参数。
 */
final class ApiProxy {

    /* 版本号跟 Gradle 的 versionName 走，别再手写 —— 手写的那份停在 1.5.82 之后
     * 就没跟上过，/api/ping 报给页面的 ver 一直是旧值。 */
    static final String VER = BuildConfig.VERSION_NAME;

    /* 探测白名单：跟 server.js 的 PROBE_OK 一致（后缀匹配，别写成整串正则） */
    private static final String[] PROBE_OK = {
            "eastmoney.com", "gtimg.cn", "10jqka.com.cn", "51ifind.com",
            "aicubes.cn", "tushare.pro", "sinajs.cn"
    };

    private final MainActivity act;
    private final Store store;
    private final Kline kline;
    private final Ths ths;
    private final Lhb lhb;
    private final ExecutorService pool = Executors.newFixedThreadPool(8);

    /* 整包快照：8 秒共享缓存，跟桌面版 SNAP_TTL 一致 */
    private volatile JSONArray snapRows = new JSONArray();
    private volatile long snapAt = 0;
    private final Object snapLock = new Object();

    /* 5 日均量：10 分钟缓存 */
    private volatile JSONObject vol5 = null;
    private volatile long vol5At = 0;
    private final Object vol5Lock = new Object();

    ApiProxy(MainActivity act) {
        this.act = act;
        this.store = new Store(act.getFilesDir());
        this.kline = new Kline(act.getFilesDir());
        /* 同花顺板块 / 分时：页面 1.5.65 起会用，手机上也要给同一份 JSON */
        this.ths = new Ths();
        /* 龙虎榜：东财 + 同花顺 + 淘股吧，结构跟 server.js 的 /api/lhb 一致 */
        this.lhb = new Lhb();
        seedPreset();
    }

    /* 把打包时带进来的「我自己的配置」铺到应用私有目录：数据源、自选、策略、
     * 以及 data/secrets.json 里的那几个 Key。只在对应文件不存在时铺一次，
     * 之后用户改了什么就存什么，升级重装（-r）也不会被覆盖回去。
     *
     * 这是给自己用的包 —— 密钥是随 APK 一起发出去的，别把这个包转给别人。 */
    private void seedPreset() {
        seed("preset-store.json", "store.json");
        seed("preset-secrets.json", "secrets.json");
    }

    private void seed(String asset, String target) {
        try {
            if (store.file(target).exists()) return;
            java.io.InputStream in = act.getAssets().open(asset);
            String s;
            try {
                java.io.ByteArrayOutputStream bos = new java.io.ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                s = new String(bos.toByteArray(), StandardCharsets.UTF_8).trim();
            } finally {
                in.close();
            }
            if (s.isEmpty()) return;
            new JSONObject(s);          /* 先验一下：坏 JSON 铺进去，页面会整个起不来 */
            store.write(target, s);
            Logx.i("seeded " + target + " (" + s.length() + " bytes)");
        } catch (java.io.FileNotFoundException e) {
            /* 没带这个资源：正常，用页面默认值 */
        } catch (Exception e) {
            Logx.w("seed " + target + " failed: " + e);
        }
    }

    void handle(String path, String query, String method, byte[] body,
                Map<String, String> headers, LocalServer.Res res) throws Exception {
        Map<String, String> q = Http.query(query);
        try {
            switch (path) {
                case "/api/ping":      ping(q, res); return;
                case "/api/state":     state(res); return;
                case "/api/version":   version(q, res); return;
                case "/api/lhb":       lhb.lhb(q.get("date"), q.get("refresh"), res); return;
                case "/api/lhb/seats": lhb.seats(q.get("code"), q.get("date"), q.get("refresh"), res); return;
                case "/api/board":     ths.board(q.get("kind"), q.get("refresh"), res); return;
                case "/api/trend":     ths.trend(q.get("code"), q.get("force"), res); return;
                case "/api/quit":      act.quitApp(); res.json(200, "{\"ok\":true}"); return;
                case "/api/probe":     probe(q, res); return;
                case "/api/em":        em(q, res); return;
                case "/api/emzt":      emzt(q, res); return;
                case "/api/sina":      sina(q, res); return;
                case "/api/snap":      snap(res); return;
                case "/api/kline":     klineApi(q, res); return;
                case "/api/vol5":      vol5Api(res); return;
                case "/api/idx":       idxApi(q, res); return;
                case "/api/dk":        dkApi(q, res); return;
                case "/api/heavy":
                    /* 全市场扫描要把五千多只的日K逐只读一遍：桌面靠 data/kline 里
                     * 早就落好的全市场缓存，几秒就完；手机只缓存用户真看过的票，
                     * 扫不动（也不该为了这个把几千只都下到手机上）。
                     * 如实说明，别给一个空表让人以为今天没有异动股。 */
                    res.json(200, "{\"ok\":false,\"data\":[],\"scanned\":0,"
                            + "\"error\":\"手机版没有全市场日K缓存，严重异动请在电脑版看；"
                            + "「重点监控」里那几只照样能算\"}");
                    return;
                case "/api/sinaboard": sinaBoard(q, res); return;
                case "/api/news":      news(q, res); return;
                case "/api/embk":      embk(q, res); return;
                case "/api/flash":     flash(res); return;
                case "/api/jin10":     jin10(q, res); return;
                case "/api/cls":       cls(q, res); return;
                case "/api/store":     storeApi(method, body, res); return;
                case "/api/secrets":   secretsApi(method, body, res); return;
                case "/api/custom":    custom(body, res); return;
                case "/api/ai":        ai(body, res); return;
                case "/api/tushare":   tushare(body, res); return;
                case "/api/ths":       ths(body, res); return;
                case "/api/thsboard":
                case "/api/thsstocks":
                    /* 同花顺板块页要解析 HTML（GBK 表格），手机版先不做：
                     * 页面对板块榜有新浪兜底，缺这一路只是少一个源，不会白屏 */
                    res.json(200, "{\"ok\":false,\"error\":\"手机版暂不支持同花顺板块，已自动改用新浪\"}");
                    return;
                case "/api/deepseek":
                case "/api/ds/status":
                case "/api/ds/ask":
                    res.json(200, "{\"ok\":false,\"error\":\"手机版没有独立的 DeepSeek 浏览器窗口，请到「设置 → AI」填 API\"}");
                    return;
                case "/api/fuyao":     fuyao(body, res); return;
                case "/api/tdx":
                    /* TdxQuant 是原生 TCP，桌面版靠本机 Python 桥去调 DLL，手机上没法复制这一套 */
                    res.json(200, "{\"ok\":false,\"stage\":\"python\",\"error\":\"TdxQuant 走本机 Python 桥，手机版用不了；手机上用新浪 / 东财 / 扶摇\"}");
                    return;
                default:
                    res.json(404, "{\"ok\":false,\"error\":\"android 版没有这个接口：" + esc(path) + "\"}");
            }
        } catch (Exception e) {
            Logx.w("api " + path + " " + e);
            res.json(502, "{\"ok\":false,\"error\":\"" + esc(String.valueOf(e.getMessage())) + "\"}");
        }
    }

    /* ---------------- 远端版本策略（只对 A 版） ----------------
     * 跟 server.js 的 /api/version 同一套规矩：页面只问本机，本机去 GitHub 拿。
     * 四个源并发，谁先给出合法 JSON 用谁；全挂就回退上次落盘的结果；
     * 连盘上都没有才 ok:false —— 页面必须放行，断网不能用等于把软件废了。
     *
     * 只锁 A 版的 release 包：BuildConfig.DEBUG 为真时永远放行，
     * 自己用 debug 编译测试时不会被自己的闸门挡在门外。 */
    /* jsDelivr 放最后：它对 @main 有十几小时 CDN 缓存，实测会出现
       「新版本发了两小时，它还在返回旧版本号」。取最高版本的逻辑能兜住滞后，
       但没必要让它抢在最前面。 */
    private static final String[] VER_SOURCES = {
            /* 打头这个走 GitHub 官方 API，不经过任何镜像缓存 —— 镜像（ghfast /
               gh-proxy / jsDelivr）都会缓存 raw 内容，新版发出去几分钟内还在给旧号。 */
            "https://api.github.com/repos/huangJUN6666/0-1/contents/version.json",
            "https://ghfast.top/https://raw.githubusercontent.com/huangJUN6666/0-1/main/version.json",
            "https://gh-proxy.com/https://raw.githubusercontent.com/huangJUN6666/0-1/main/version.json",
            "https://raw.githubusercontent.com/huangJUN6666/0-1/main/version.json",
            "https://ghproxy.net/https://raw.githubusercontent.com/huangJUN6666/0-1/main/version.json",
            "https://cdn.jsdelivr.net/gh/huangJUN6666/0-1@main/version.json"
    };
    /* 缓存 5 分钟：发版后旧版最多 5 分钟被拦下（原来 30 分钟太钝） */
    private static final long VER_CACHE_MS = 5L * 60 * 1000;
    private static final ExecutorService VER_POOL = Executors.newFixedThreadPool(6);
    private volatile String verCache = null;
    private volatile long verAt = 0;

    /* 阀门对所有正式包生效，不再只认 A 版。
       原来要求 EDITION=="A"，结果装成普通版时 gate=false，版本清单读到了也不拦人。
       DEBUG 包照旧放行，免得开发时把自己锁在门外。 */
    private static boolean gateOn() {
        return !BuildConfig.DEBUG;
    }

    private static int cmpVer(String a, String b) {
        String[] A = String.valueOf(a).split("\\.");
        String[] B = String.valueOf(b).split("\\.");
        for (int i = 0; i < 3; i++) {
            int x = i < A.length ? LocalServer.parseInt(A[i], 0) : 0;
            int y = i < B.length ? LocalServer.parseInt(B[i], 0) : 0;
            if (x != y) return x < y ? -1 : 1;
        }
        return 0;
    }

    private static String cut(String s, int n) {
        if (s == null) return "";
        return s.length() > n ? s.substring(0, n) : s;
    }

    private static JSONObject verNorm(JSONObject o) {
        if (o == null) return null;
        String latest = o.optString("latest", "");
        if (!latest.matches("\\d+\\.\\d+\\.\\d+")) return null;
        String min = o.optString("min", "");
        if (!min.matches("\\d+\\.\\d+\\.\\d+")) min = latest;
        /* 配反了以 latest 为准，别把人锁在一个不存在的版本上 */
        if (cmpVer(min, latest) > 0) min = latest;
        JSONObject r = new JSONObject();
        try {
            r.put("latest", latest);
            r.put("min", min);
            r.put("url", cut(o.optString("url", ""), 500));
            r.put("note", cut(o.optString("note", ""), 500));
            r.put("pub", cut(o.optString("pub", ""), 40));
        } catch (Exception ignored) { }
        return r;
    }

    private String verOut(JSONObject d, String src, boolean stale) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("gate", gateOn());
            o.put("cur", VER);
            o.put("latest", d.optString("latest", ""));
            o.put("min", d.optString("min", ""));
            o.put("url", d.optString("url", ""));
            o.put("note", d.optString("note", ""));
            o.put("pub", d.optString("pub", ""));
            o.put("src", src);
            o.put("at", verAt);
            o.put("stale", stale);
        } catch (Exception ignored) { }
        return o.toString();
    }

    private void version(Map<String, String> q, LocalServer.Res res) {
        final boolean force = "1".equals(q.get("force"));
        final long now = System.currentTimeMillis();
        if (!force && verCache != null && now - verAt < VER_CACHE_MS) {
            res.json(200, verCache);
            return;
        }

        JSONObject disk = null;
        try {
            String s = store.read("version-cache.json");
            if (s != null && s.length() > 2) disk = new JSONObject(s);
        } catch (Exception ignored) { }

        if (!force && disk != null && disk.optLong("at", 0) > 0
                && now - disk.optLong("at", 0) < VER_CACHE_MS) {
            JSONObject d = disk.optJSONObject("data");
            if (d != null) {
                verAt = disk.optLong("at", now);
                verCache = verOut(d, "disk", false);
                res.json(200, verCache);
                return;
            }
        }

        /* 四个源并发：CompletionService 谁先回来先拿谁，总预算 7 秒 */
        java.util.concurrent.CompletionService<String[]> cs =
                new java.util.concurrent.ExecutorCompletionService<>(VER_POOL);
        for (final String src : VER_SOURCES) {
            cs.submit(new Callable<String[]>() {
                public String[] call() throws Exception {
                    String acc = src.startsWith("https://api.github.com/")
                            ? "application/vnd.github.raw" : "application/json";
                    Http.R r = Http.get(src, Http.h("Accept", acc), 5500);
                    if (r.status != 200) throw new java.io.IOException("HTTP " + r.status);
                    return new String[]{ r.text(), src };
                }
            });
        }

        /* 四个源并发收全，取版本号最高的那份，总预算 6 秒。
           不能"谁先回用谁"：jsDelivr 对 @main 有十几小时 CDN 缓存，发新版后
           它可能还返回旧的 min，旧版就锁不住了。取最高版本天然免疫缓存滞后。 */
        JSONObject got = null;
        String gotSrc = "";
        long deadline = now + 6000;
        for (int i = 0; i < VER_SOURCES.length; i++) {
            long left = deadline - System.currentTimeMillis();
            if (left <= 200) break;
            Future<String[]> f;
            try {
                f = cs.poll(left, java.util.concurrent.TimeUnit.MILLISECONDS);
            } catch (InterruptedException e) {
                Thread.currentThread().interrupt();
                break;
            }
            if (f == null) break;
            try {
                String[] pair = f.get();
                JSONObject j = verNorm(new JSONObject(pair[0]));
                if (j != null && (got == null || cmpVer(j.optString("latest"), got.optString("latest")) > 0)) {
                    got = j;
                    gotSrc = pair[1];
                }
            } catch (Exception ignored) { /* 这个源坏了，等下一个 */ }
        }

        if (got != null) {
            verAt = now;
            verCache = verOut(got, gotSrc, false);
            try {
                JSONObject w = new JSONObject();
                w.put("at", now);
                w.put("data", got);
                store.write("version-cache.json", w.toString());
            } catch (Exception ignored) { }
            res.json(200, verCache);
            return;
        }

        if (disk != null) {
            JSONObject d = disk.optJSONObject("data");
            if (d != null) {
                verAt = disk.optLong("at", 0);
                verCache = verOut(d, "disk", true);
                res.json(200, verCache);
                return;
            }
        }

        JSONObject o = new JSONObject();
        try {
            o.put("ok", false);
            o.put("gate", gateOn());
            o.put("cur", VER);
            o.put("error", "版本清单取不到（网络不通或仓库不可达）");
        } catch (Exception ignored) { }
        res.json(200, o.toString());
    }

    /* ---------------- 基础 ---------------- */

    private void ping(Map<String, String> q, LocalServer.Res res) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("service", "alpha-desk");     /* 页面按这个名字认「服务在」 */
            o.put("edition", BuildConfig.EDITION);   /* 普通版空，A 版是 "A"（Gradle flavor 注入） */
            o.put("ver", VER);
            o.put("android", true);
            o.put("time", System.currentTimeMillis());
        } catch (Exception ignored) { }
        res.json(200, o.toString());
    }

    private void state(LocalServer.Res res) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("service", "alpha-desk");
            o.put("edition", BuildConfig.EDITION);
            o.put("android", true);
            o.put("windowOpen", true);
            o.put("hbAgo", 0);
        } catch (Exception ignored) { }
        res.json(200, o.toString());
    }

    private void probe(Map<String, String> q, LocalServer.Res res) {
        String target = q.get("u");
        JSONObject o = new JSONObject();
        if (target == null || target.isEmpty()) {
            res.json(400, "{\"error\":\"缺少参数 u\"}");
            return;
        }
        String host;
        try {
            host = new java.net.URL(target).getHost();
        } catch (Exception e) {
            res.json(400, "{\"error\":\"地址无效\"}");
            return;
        }
        if (host == null || !probeAllowed(host)) {
            res.json(400, "{\"error\":\"不在探测白名单: " + esc(host) + "\"}");
            return;
        }
        long t0 = System.currentTimeMillis();
        try {
            Http.R r = Http.get(target, Http.h("Accept", "*/*"), 6000);
            o.put("ok", r.status > 0 && r.status < 500);
            o.put("status", r.status);
            o.put("ms", System.currentTimeMillis() - t0);
            o.put("bytes", r.body.length);
        } catch (Exception e) {
            try {
                o.put("ok", false);
                o.put("status", 0);
                o.put("ms", System.currentTimeMillis() - t0);
                o.put("error", String.valueOf(e.getMessage()));
            } catch (Exception ignored) { }
        }
        res.json(200, o.toString());
    }

    /* ---------------- 行情转发 ---------------- */

    private void em(Map<String, String> q, LocalServer.Res res) throws Exception {
        String p = q.get("p");
        if (p == null || p.isEmpty()) {
            res.json(400, "{\"error\":\"缺少参数 p\"}");
            return;
        }
        /* push2 偶尔对同一条连接 RST；主域名挂了就退到延迟行情域名，
         * 数据晚十几秒，但总比整块行情空着强 */
        String[] hosts = {"https://push2.eastmoney.com", "https://push2delay.eastmoney.com"};
        Exception last = null;
        for (String host : hosts) {
            try {
                Http.R r = Http.get(host + p,
                        Http.h("Referer", "https://quote.eastmoney.com/"), 20000);
                if (r.status > 0 && r.body.length > 0) {
                    res.status(r.status).bytes("application/json; charset=utf-8", r.body);
                    return;
                }
            } catch (Exception e) {
                last = e;
            }
        }
        throw last == null ? new Exception("东财行情接口没返回内容") : last;
    }

    private void emzt(Map<String, String> q, LocalServer.Res res) throws Exception {
        String p = q.get("p");
        if (p == null || !p.matches("^/getTopic(ZT|ZB|DT|YesterdayZT)Pool\\?.*")) {
            res.json(400, "{\"error\":\"只支持东财涨停池接口\"}");
            return;
        }
        Http.R r = Http.get("https://push2ex.eastmoney.com" + p,
                Http.h("Referer", "https://quote.eastmoney.com/"), 15000);
        res.status(r.status == 0 ? 502 : r.status).bytes("application/json; charset=utf-8", r.body);
    }

    private void sina(Map<String, String> q, LocalServer.Res res) throws Exception {
        String p = q.get("p");
        if (p == null || !p.startsWith("/quotes_service/api/json_v2.php/Market_Center.getHQNodeData?")) {
            res.json(400, "{\"error\":\"只支持新浪全市场行情接口\"}");
            return;
        }
        Http.R r = Http.get("https://vip.stock.finance.sina.com.cn" + p,
                Http.h("Referer", "https://finance.sina.com.cn/", "Accept", "*/*"), 15000);
        res.status(r.status == 0 ? 502 : r.status).bytes("application/json; charset=utf-8", r.body);
    }

    /* 全市场快照整包：新浪一页 100 条，5500 只票就是 56 个请求，
     * 交给浏览器发等于 56 次往返；服务端一次拉齐、8 秒内共享。 */
    private void snap(LocalServer.Res res) throws Exception {
        long now = System.currentTimeMillis();
        if (snapRows.length() > 0 && now - snapAt < 8000) {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("at", snapAt);
            o.put("n", snapRows.length());
            o.put("rows", snapRows);
            res.json(200, o.toString());
            return;
        }
        synchronized (snapLock) {
            now = System.currentTimeMillis();
            if (snapRows.length() > 0 && now - snapAt < 8000) {
                JSONObject o = new JSONObject();
                o.put("ok", true);
                o.put("at", snapAt);
                o.put("n", snapRows.length());
                o.put("rows", snapRows);
                res.json(200, o.toString());
                return;
            }
            JSONArray rows = snapRows;
            try {
                JSONArray fresh = snapBuild();
                if (fresh.length() > 0) {
                    rows = fresh;
                    snapRows = fresh;
                    snapAt = System.currentTimeMillis();
                }
            } catch (Exception e) {
                /* 拉失败就沿用上一次的快照，别把页面直接打空 */
                Logx.w("snap " + e);
            }
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("at", snapAt);
            o.put("n", rows.length());
            o.put("rows", rows);
            res.json(200, o.toString());
        }
    }

    private JSONArray snapBuild() throws Exception {
        final int per = 100, maxPage = 80, conc = 10;
        JSONArray all = new JSONArray();
        JSONArray first = sinaPage(1, per);
        if (first == null) throw new Exception("新浪快照第一页就失败");
        for (int i = 0; i < first.length(); i++) all.put(first.get(i));

        int page = 2;
        while (page <= maxPage) {
            List<Callable<JSONArray>> batch = new ArrayList<>();
            for (int i = 0; i < conc && page <= maxPage; i++, page++) {
                final int pn = page;
                batch.add(() -> {
                    try {
                        return sinaPage(pn, per);
                    } catch (Exception e) {
                        return null;
                    }
                });
            }
            List<Future<JSONArray>> rs = pool.invokeAll(batch);
            boolean shortPage = false;
            for (Future<JSONArray> f : rs) {
                JSONArray rows;
                try {
                    rows = f.get();
                } catch (Exception e) {
                    rows = null;
                }
                if (rows == null) continue;
                for (int i = 0; i < rows.length(); i++) all.put(rows.get(i));
                if (rows.length() < per) shortPage = true;
            }
            if (shortPage) break;
        }
        return all;
    }

    private JSONArray sinaPage(int page, int per) throws Exception {
        String url = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                + "Market_Center.getHQNodeData?page=" + page + "&num=" + per
                + "&sort=symbol&asc=1&node=hs_a";
        Http.R r = Http.get(url, Http.h("Referer", "https://finance.sina.com.cn/", "Accept", "*/*"), 15000);
        if (r.status != 200) throw new Exception("sina HTTP " + r.status);
        String txt = r.text().trim();
        if (!txt.startsWith("[")) throw new Exception("sina 返回格式异常");
        return new JSONArray(txt);
    }

    /* ---------------- 日 K / 量比 ---------------- */

    private void klineApi(Map<String, String> q, LocalServer.Res res) throws Exception {
        String raw = q.get("codes");
        if (raw == null || raw.isEmpty()) {
            res.json(400, "{\"error\":\"缺少 codes\"}");
            return;
        }
        List<String> codes = new ArrayList<>();
        for (String s : raw.split(",")) {
            String c = s.replaceAll("\\D", "");
            if (c.length() > 6) c = c.substring(c.length() - 6);
            if (!c.isEmpty() && !codes.contains(c)) codes.add(c);
            if (codes.size() >= 80) break;
        }
        if (codes.isEmpty()) {
            res.json(400, "{\"error\":\"缺少 codes\"}");
            return;
        }
        int days = 260;
        try {
            days = Integer.parseInt(q.getOrDefault("days", "260"));
        } catch (Exception ignored) { }
        days = Math.max(30, Math.min(1000, days));

        JSONObject data = kline.batch(codes, days);
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("data", data);
        o.put("total", codes.size());
        o.put("cached", 0);
        res.json(200, o.toString());
    }

    /* ---------------- 指数日K（异动偏离值的基准） ----------------
     * 跟桌面 server.js 的 IDX_LIST 是同一套：沪市配上证综指、深市配深证成指、
     * 创业板配创业板指、科创板配科创50、北交所配北证50。
     * 这几个代码跟个股撞（000001 既是上证综指又是平安银行），所以单独开一口。 */
    private static final String[][] IDX_LIST = {
            {"sh", "sh000001", "上证指数"},
            {"sz", "sz399001", "深证成指"},
            {"cy", "sz399006", "创业板指"},
            {"kc", "sh000688", "科创50"},
            {"bj", "bj899050", "北证50"}
    };

    private void idxApi(Map<String, String> q, LocalServer.Res res) {
        int days = 90;
        try {
            days = Integer.parseInt(q.getOrDefault("days", "90"));
        } catch (Exception ignored) { }
        days = Math.max(40, Math.min(400, days));
        JSONObject data = new JSONObject();
        JSONObject names = new JSONObject();
        for (String[] it : IDX_LIST) {
            try {
                data.put(it[0], idxBars(it[1], days));
                names.put(it[0], it[2]);
            } catch (Exception ignored) { }
        }
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("data", data);
            o.put("names", names);
        } catch (Exception ignored) { }
        res.json(200, o.toString());
    }

    /* ---------- 个股日线明细（「个股查询」那一屏用） ----------
     * 东财 push2his 字段最全（成交额 / 振幅 / 涨跌幅 / 换手率全是现成的），
     * 同花顺 last.js + today.js 能给真实成交额和换手率。两边逐字段互补：
     * 东财被限流时不至于整屏空，同花顺少当天那根时也补得上。 */
    private void dkApi(Map<String, String> q, LocalServer.Res res) throws Exception {
        String code = q.getOrDefault("code", "").replaceAll("\\D", "");
        if (code.length() > 6) code = code.substring(code.length() - 6);
        if (code.length() != 6) {
            res.json(400, "{\"ok\":false,\"error\":\"code 不对\"}");
            return;
        }
        int n = 45;
        try { n = Integer.parseInt(q.getOrDefault("n", "45")); } catch (Exception ignored) { }
        n = Math.max(15, Math.min(90, n));

        java.util.TreeMap<String, JSONObject> map = new java.util.TreeMap<>();
        String name = "", src = "";
        JSONObject e = null, t = null;
        try { e = dkEm(code, n); } catch (Exception ignored) { }
        try { t = dkThs(code, n); } catch (Exception ignored) { }
        if (e != null) {
            dkMerge(map, e.optJSONArray("rows"));
            name = e.optString("name", "");
            src = "东方财富";
        }
        if (t != null) {
            dkMerge(map, t.optJSONArray("rows"));
            if (name.isEmpty()) name = t.optString("name", "");
            src = src.isEmpty() ? "同花顺" : src + " + 同花顺";
        }
        if (map.isEmpty()) {
            res.json(200, "{\"ok\":false,\"error\":\"东财 / 同花顺都没给数据\"}");
            return;
        }
        JSONArray rows = new JSONArray();
        int skip = Math.max(0, map.size() - n);
        int i = 0;
        for (JSONObject x : map.values()) {
            if (i++ < skip) continue;
            rows.put(x);
        }
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("code", code);
        o.put("name", name);
        o.put("src", src);
        o.put("rows", rows);
        res.json(200, o.toString());
    }

    private void dkMerge(java.util.Map<String, JSONObject> map, JSONArray rows) throws Exception {
        if (rows == null) return;
        for (int i = 0; i < rows.length(); i++) {
            JSONObject x = rows.optJSONObject(i);
            if (x == null) continue;
            String d = x.optString("d", "");
            if (d.isEmpty()) continue;
            JSONObject cur = map.get(d);
            if (cur == null) { map.put(d, x); continue; }
            for (String k : new String[]{"o", "c", "h", "l", "v", "amt", "amp", "chg", "turn"}) {
                if ((!cur.has(k) || cur.isNull(k)) && x.has(k) && !x.isNull(k)) cur.put(k, x.opt(k));
            }
        }
    }

    private JSONObject dkEm(String code, int n) throws Exception {
        String secid = code.matches("^(60|68|9\\d).*") ? "1." + code : "0." + code;
        String url = "https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=" + secid
                + "&fields1=f1,f2,f3,f4,f5,f6"
                + "&fields2=f51,f52,f53,f54,f55,f56,f57,f58,f59,f60,f61"
                + "&klt=101&fqt=1&end=20500101&lmt=" + n;
        Http.R r = Http.get(url, Http.h("Referer", "https://quote.eastmoney.com/"), 12000);
        JSONObject j = new JSONObject(r.text());
        JSONObject d = j.optJSONObject("data");
        if (d == null) return null;
        JSONArray kl = d.optJSONArray("klines");
        if (kl == null || kl.length() == 0) return null;
        JSONArray rows = new JSONArray();
        for (int i = 0; i < kl.length(); i++) {
            String[] a = kl.optString(i, "").split(",");
            if (a.length < 11 || a[0].isEmpty()) continue;
            double close = num(a[2]);
            if (!(close > 0)) continue;
            JSONObject x = new JSONObject();
            x.put("d", a[0]);
            x.put("o", num(a[1]));
            x.put("c", close);
            x.put("h", num(a[3]));
            x.put("l", num(a[4]));
            x.put("v", num(a[5]));
            x.put("amt", num(a[6]));
            x.put("amp", numOrNull(a[7]));
            x.put("chg", numOrNull(a[8]));
            x.put("turn", numOrNull(a[10]));
            rows.put(x);
        }
        if (rows.length() == 0) return null;
        JSONObject out = new JSONObject();
        out.put("name", d.optString("name", ""));
        out.put("rows", rows);
        return out;
    }

    private JSONObject dkThs(String code, int n) throws Exception {
        String base = "https://d.10jqka.com.cn/v6/line/hs_" + code + "/01/";
        Http.R r = Http.get(base + "last.js",
                Http.h("Referer", "https://stockpage.10jqka.com.cn/"), 12000);
        JSONObject j = jsonp(r.text());
        if (j == null) return null;
        String data = j.optString("data", "");
        if (data.isEmpty()) return null;
        JSONArray rows = new JSONArray();
        double prev = 0;
        for (String t : data.split(";")) {
            if (t.isEmpty()) continue;
            String[] a = t.split(",");
            if (a.length < 8 || a[0].length() != 8) continue;
            double close = num(a[4]);
            if (!(close > 0)) continue;
            JSONObject x = new JSONObject();
            x.put("d", a[0].substring(0, 4) + "-" + a[0].substring(4, 6) + "-" + a[0].substring(6, 8));
            x.put("o", num(a[1]));
            x.put("h", num(a[2]));
            x.put("l", num(a[3]));
            x.put("c", close);
            x.put("v", Math.round(num(a[5]) / 100));
            x.put("amt", num(a[6]));
            x.put("turn", numOrNull(a[7]));
            if (prev > 0) {
                x.put("chg", round2((close / prev - 1) * 100));
                x.put("amp", round2((num(a[2]) - num(a[3])) / prev * 100));
            }
            prev = close;
            rows.put(x);
        }
        /* last.js 收盘后才刷，常常还差当天那根：today.js 里是当天实时快照 */
        try {
            Http.R r2 = Http.get(base + "today.js",
                    Http.h("Referer", "https://stockpage.10jqka.com.cn/"), 10000);
            JSONObject t2 = jsonp(r2.text());
            JSONObject o = t2 == null ? null : t2.optJSONObject("hs_" + code);
            String dd = o == null ? "" : o.optString("1", "");
            if (dd.length() == 8) {
                String day = dd.substring(0, 4) + "-" + dd.substring(4, 6) + "-" + dd.substring(6, 8);
                boolean has = false;
                for (int i = 0; i < rows.length(); i++) {
                    if (day.equals(rows.optJSONObject(i).optString("d", ""))) { has = true; break; }
                }
                double close = num(o.optString("11", ""));
                if (!has && close > 0) {
                    double op = num(o.optString("7", "")), hi = num(o.optString("8", "")),
                            lo = num(o.optString("9", ""));
                    double hh = Math.max(Math.max(hi, op), close);
                    double ll = Math.min(lo > 0 ? lo : hi, Math.min(op, close));
                    JSONObject x = new JSONObject();
                    x.put("d", day);
                    x.put("o", op > 0 ? op : close);
                    x.put("c", close);
                    x.put("h", hh);
                    x.put("l", ll);
                    x.put("v", Math.round(num(o.optString("13", "")) / 100));
                    x.put("amt", num(o.optString("19", "")));
                    x.put("turn", numOrNull(o.optString("1968584", "")));
                    if (prev > 0) {
                        x.put("chg", round2((close / prev - 1) * 100));
                        x.put("amp", round2((hh - ll) / prev * 100));
                    }
                    rows.put(x);
                }
            }
        } catch (Exception ignored) { }
        if (rows.length() == 0) return null;
        JSONObject out = new JSONObject();
        out.put("name", j.optString("name", ""));
        out.put("rows", rows);
        return out;
    }

    private static JSONObject jsonp(String s) {
        try {
            int i = s.indexOf('('), k = s.lastIndexOf(')');
            if (i < 0 || k <= i) return null;
            return new JSONObject(s.substring(i + 1, k));
        } catch (Exception e) {
            return null;
        }
    }

    private static Object numOrNull(String s) {
        try {
            double v = Double.parseDouble(String.valueOf(s).trim());
            return v;
        } catch (Exception e) {
            return JSONObject.NULL;
        }
    }

    /* 一条指数的日K：腾讯优先，被 WAF 拦成 501 时换新浪重来。
     * 返回 [日期, 开, 收, 高, 低, 量]，跟个股日K同一个形状，页面里用同一套算法。 */
    private JSONArray idxBars(String tx, int days) {
        JSONArray out = new JSONArray();
        try {
            String url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param="
                    + tx + ",day,,," + Math.min(400, days) + ",qfq";
            Http.R r = Http.get(url, Http.h("Referer", "https://gu.qq.com/"), 15000);
            JSONObject j = new JSONObject(r.text());
            JSONObject d = j.optJSONObject("data");
            JSONObject item = d == null ? null : d.optJSONObject(tx);
            JSONArray raw = null;
            if (item != null) {
                raw = item.optJSONArray("qfqday");
                if (raw == null) raw = item.optJSONArray("day");
            }
            if (raw != null) {
                for (int i = 0; i < raw.length(); i++) {
                    JSONArray a = raw.optJSONArray(i);
                    if (a == null || a.length() < 6) continue;
                    String day = a.optString(0);
                    double close = a.optDouble(2, 0);
                    if (day.isEmpty() || !(close > 0)) continue;
                    JSONArray bar = new JSONArray();
                    bar.put(day);
                    bar.put(a.optDouble(1, 0));
                    bar.put(close);
                    bar.put(a.optDouble(3, 0));
                    bar.put(a.optDouble(4, 0));
                    bar.put(a.optDouble(5, 0));
                    out.put(bar);
                }
            }
        } catch (Exception ignored) { }
        if (out.length() == 0) {
            try {
                String url = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                        + "CN_MarketData.getKLineData?symbol=" + tx
                        + "&scale=240&ma=no&datalen=" + Math.min(400, days);
                Http.R r = Http.get(url, Http.h("Referer", "https://finance.sina.com.cn/"), 15000);
                JSONArray arr = new JSONArray(r.text());
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject o = arr.optJSONObject(i);
                    if (o == null) continue;
                    String day = o.optString("day");
                    if (day.length() > 10) day = day.substring(0, 10);
                    double close = o.optDouble("close", 0);
                    if (day.isEmpty() || !(close > 0)) continue;
                    JSONArray bar = new JSONArray();
                    bar.put(day);
                    bar.put(o.optDouble("open", 0));
                    bar.put(close);
                    bar.put(o.optDouble("high", 0));
                    bar.put(o.optDouble("low", 0));
                    bar.put(Math.round(o.optDouble("volume", 0) / 100));
                    out.put(bar);
                }
            } catch (Exception ignored) { }
        }
        return out;
    }

    private void vol5Api(LocalServer.Res res) throws Exception {        long now = System.currentTimeMillis();
        if (vol5 != null && now - vol5At < 10 * 60 * 1000) {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("n", vol5.length());
            o.put("at", Kline.today());
            o.put("data", vol5);
            res.json(200, o.toString());
            return;
        }
        synchronized (vol5Lock) {
            if (vol5 == null || System.currentTimeMillis() - vol5At >= 10 * 60 * 1000) {
                vol5 = kline.vol5Map();
                vol5At = System.currentTimeMillis();
            }
        }
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("n", vol5.length());
        o.put("at", Kline.today());
        o.put("data", vol5);
        res.json(200, o.toString());
    }

    /* ---------------- 新浪板块榜（GBK） ---------------- */

    private void sinaBoard(Map<String, String> q, LocalServer.Res res) throws Exception {
        String kind = "concept".equals(q.get("kind")) ? "concept" : "industry";
        String target = "concept".equals(kind)
                ? "https://vip.stock.finance.sina.com.cn/q/view/newFLJK.php?param=class"
                : "https://vip.stock.finance.sina.com.cn/q/view/newSinaHy.php";
        Http.R r = Http.get(target, Http.h("Referer", "https://finance.sina.com.cn/", "Accept", "*/*"), 15000);
        if (r.status != 200) {
            res.json(502, "{\"ok\":false,\"error\":\"新浪板块接口 HTTP " + r.status + "\"}");
            return;
        }
        String txt = r.text("GBK");
        int i = txt.indexOf('{'), j = txt.lastIndexOf('}');
        if (i < 0 || j <= i) {
            res.json(502, "{\"ok\":false,\"error\":\"新浪板块接口返回的不是预期格式\"}");
            return;
        }
        JSONObject raw = new JSONObject(txt.substring(i, j + 1));
        JSONArray boards = new JSONArray();
        java.util.Iterator<String> it = raw.keys();
        while (it.hasNext()) {
            String k = it.next();
            String[] a = raw.optString(k, "").split(",");
            if (a.length < 13) continue;
            double chg = num(a[5]);
            if (a[0].isEmpty() || a[1].isEmpty() || Double.isNaN(chg)) continue;
            JSONObject lead = new JSONObject();
            lead.put("code", a[8].replaceAll("\\D", ""));
            lead.put("name", a[12]);
            lead.put("chg", num(a[9]));
            lead.put("price", num(a[10]));
            JSONObject b = new JSONObject();
            b.put("node", a[0]);
            b.put("name", a[1]);
            b.put("n", (int) num(a[2]));
            b.put("avgPrice", num(a[3]));
            b.put("chg", round2(chg));
            b.put("amount", num(a[7]));
            b.put("volume", num(a[6]));
            b.put("lead", lead);
            boards.put(b);
        }
        List<JSONObject> list = new ArrayList<>();
        for (int x = 0; x < boards.length(); x++) list.add(boards.getJSONObject(x));
        list.sort((x, y) -> Double.compare(y.optDouble("chg"), x.optDouble("chg")));
        JSONArray sorted = new JSONArray();
        for (JSONObject o : list) sorted.put(o);

        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("kind", kind);
        out.put("n", sorted.length());
        out.put("at", System.currentTimeMillis());
        out.put("boards", sorted);
        res.json(200, out.toString());
    }

    /* ---------------- 消息面 ---------------- */

    private void news(Map<String, String> q, LocalServer.Res res) throws Exception {
        String kw = q.getOrDefault("kw", "").trim();
        if (kw.isEmpty()) {
            res.json(400, "{\"ok\":false,\"error\":\"缺少 kw\"}");
            return;
        }
        if (kw.length() > 24) kw = kw.substring(0, 24);
        int n = 8;
        try {
            n = Math.max(1, Math.min(60, Integer.parseInt(q.getOrDefault("n", "8"))));
        } catch (Exception ignored) { }
        String sort = "time".equals(q.get("sort")) ? "time" : "default";
        String scope = "default".equals(q.get("scope")) ? "default" : "title";
        int page = 1;
        try {
            page = Math.max(1, Math.min(5, Integer.parseInt(q.getOrDefault("page", "1"))));
        } catch (Exception ignored) { }

        JSONObject inner = new JSONObject();
        inner.put("searchScope", scope);
        inner.put("sort", sort);
        inner.put("pageIndex", page);
        inner.put("pageSize", n);
        inner.put("preTag", "");
        inner.put("postTag", "");

        JSONObject param = new JSONObject();
        param.put("uid", "");
        param.put("keyword", kw);
        param.put("type", new JSONArray().put("cmsArticleWebOld"));
        param.put("client", "web");
        param.put("clientType", "web");
        param.put("clientVersion", "curr");
        JSONObject p2 = new JSONObject();
        p2.put("cmsArticleWebOld", inner);
        param.put("param", p2);

        String url = "https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param="
                + Http.enc(param.toString());
        Http.R r = Http.get(url, Http.h("Referer", "https://so.eastmoney.com/"), 12000);
        if (r.status != 200) {
            res.json(502, "{\"ok\":false,\"error\":\"东财搜索 HTTP " + r.status + "\"}");
            return;
        }
        String txt = r.text();
        int i = txt.indexOf('{'), j = txt.lastIndexOf('}');
        if (i < 0 || j <= i) {
            res.json(502, "{\"ok\":false,\"error\":\"东财搜索返回格式异常\"}");
            return;
        }
        JSONObject root = new JSONObject(txt.substring(i, j + 1));
        JSONObject result = root.optJSONObject("result");
        JSONArray arr = result == null ? null : result.optJSONArray("cmsArticleWebOld");
        JSONArray items = new JSONArray();
        if (arr != null) {
            for (int x = 0; x < arr.length(); x++) {
                JSONObject o = arr.optJSONObject(x);
                if (o == null) continue;
                String title = strip(o.optString("title"));
                if (title.isEmpty()) continue;
                JSONObject it = new JSONObject();
                it.put("title", title);
                it.put("src", strip(o.optString("mediaName")));
                it.put("date", o.optString("date"));
                it.put("url", o.optString("url"));
                String digest = strip(o.optString("content"));
                it.put("digest", digest.length() > 90 ? digest.substring(0, 90) : digest);
                items.put(it);
            }
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("kw", kw);
        out.put("n", items.length());
        out.put("items", items);
        res.json(200, out.toString());
    }

    private void embk(Map<String, String> q, LocalServer.Res res) throws Exception {
        String code = q.getOrDefault("code", "").replaceAll("\\D", "");
        if (code.length() > 6) code = code.substring(code.length() - 6);
        if (code.length() != 6) {
            res.json(400, "{\"ok\":false,\"error\":\"code 需要 6 位数字\"}");
            return;
        }
        String pre = code.matches("^(6|900).*") ? "SH" : code.matches("^(4|8|92).*") ? "BJ" : "SZ";
        String url = "https://emweb.securities.eastmoney.com/PC_HSF10/CoreConception/PageAjax?code=" + pre + code;
        Http.R r = Http.get(url, Http.h("Referer", "https://emweb.securities.eastmoney.com/"), 12000);
        if (r.status != 200) {
            res.json(502, "{\"ok\":false,\"error\":\"东财 F10 HTTP " + r.status + "\"}");
            return;
        }
        JSONObject root = new JSONObject(r.text());
        JSONArray raw = root.optJSONArray("ssbk");
        if (raw == null) raw = new JSONArray();

        /* 地域 / 指数成分 / 风格 / 财报事件 / 交易属性 —— 一律不是「题材」 */
        String bad = "(板块|特区|风格|组合|指数|重仓|新进|减仓|增仓|持有|预增|预减|预亏|涨停|首板|多板|"
                + "热股|融资融券|沪股通|深股通|MSCI|富时|标普|标准普尔|HS300|深证|创业板|创业成份|"
                + "深成|上证|中证|破净|百元|次新|转债|举牌|养老金|QFII|社保|机构|龙头|权重|大盘|中盘|"
                + "小盘|周期|价值|成长|市盈率|市净率|市销率|股$|股通|AH)";

        List<JSONObject> rows = new ArrayList<>();
        for (int i = 0; i < raw.length(); i++) {
            JSONObject o = raw.optJSONObject(i);
            if (o != null) rows.add(o);
        }
        rows.sort((a, b) -> a.optInt("BOARD_RANK", 99) - b.optInt("BOARD_RANK", 99));

        List<String> boards = new ArrayList<>();
        String name = "";
        for (JSONObject o : rows) {
            if (name.isEmpty()) name = o.optString("SECURITY_NAME_ABBR");
            String nm = o.optString("BOARD_NAME").trim();
            if (nm.isEmpty() || nm.matches(".*" + bad + ".*")) continue;
            boolean dup = false;
            for (String b : boards) {
                if (b.contains(nm) || nm.contains(b)) {
                    dup = true;
                    break;
                }
            }
            if (dup) continue;
            if (boards.size() < 3) boards.add(nm);
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("code", code);
        out.put("name", name);
        out.put("boards", new JSONArray(boards));
        res.json(200, out.toString());
    }

    private void flash(LocalServer.Res res) throws Exception {
        String url = "https://zhibo.sina.com.cn/api/zhibo/feed?page=1&page_size=100"
                + "&zhibo_id=152&tag_id=0&dire=f&dpc=1&type=0";
        Http.R r = Http.get(url, Http.h("Referer", "https://finance.sina.com.cn/7x24/"), 12000);
        if (r.status != 200) {
            res.json(502, "{\"ok\":false,\"error\":\"新浪快讯 HTTP " + r.status + "\"}");
            return;
        }
        JSONObject root = new JSONObject(r.text());
        JSONArray list = new JSONArray();
        JSONObject result = root.optJSONObject("result");
        JSONObject data = result == null ? null : result.optJSONObject("data");
        JSONObject feed = data == null ? null : data.optJSONObject("feed");
        if (feed != null && feed.optJSONArray("list") != null) list = feed.optJSONArray("list");

        JSONArray items = new JSONArray();
        for (int i = 0; i < list.length(); i++) {
            JSONObject o = list.optJSONObject(i);
            if (o == null) continue;
            String text = strip(o.optString("rich_text"));
            if (text.isEmpty()) continue;
            String ct = o.optString("create_time");
            JSONObject it = new JSONObject();
            it.put("time", ct.length() >= 16 ? ct.substring(5, 16) : ct);
            it.put("day", ct.length() >= 10 ? ct.substring(0, 10) : ct);
            it.put("text", text.length() > 160 ? text.substring(0, 160) : text);
            JSONArray tags = new JSONArray();
            JSONArray tg = o.optJSONArray("tag");
            if (tg != null) {
                for (int t = 0; t < tg.length() && tags.length() < 3; t++) {
                    JSONObject tt = tg.optJSONObject(t);
                    String nm = tt == null ? "" : strip(tt.optString("name"));
                    if (!nm.isEmpty()) tags.put(nm);
                }
            }
            it.put("tags", tags);
            items.put(it);
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("n", items.length());
        out.put("items", items);
        res.json(200, out.toString());
    }

    /* 金十数据快讯：取 jin10 自己站点上的 flash_newest.js（免 Key）。
     * 它同时推中文原文和英文翻译，这里只留含中文的 —— 顶栏那条只有一行宽。 */
    private void jin10(Map<String, String> q, LocalServer.Res res) throws Exception {
        int n = 24;
        try {
            String v = q == null ? null : q.get("n");
            if (v != null) n = Math.max(1, Math.min(60, Integer.parseInt(v.trim())));
        } catch (Exception e) { n = 24; }

        String url = "https://www.jin10.com/flash_newest.js?t=" + System.currentTimeMillis();
        Http.R r = Http.get(url, Http.h("Referer", "https://www.jin10.com/"), 12000);
        if (r.status != 200) {
            res.json(502, "{\"ok\":false,\"error\":\"金十 HTTP " + r.status + "\"}");
            return;
        }
        String raw = r.text();
        int a = raw.indexOf('['), b = raw.lastIndexOf(']');
        if (a < 0 || b <= a) {
            res.json(502, "{\"ok\":false,\"error\":\"金十返回解析失败\"}");
            return;
        }
        JSONArray arr = new JSONArray(raw.substring(a, b + 1));
        JSONArray items = new JSONArray();
        for (int i = 0; i < arr.length() && items.length() < n; i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;
            JSONObject d = o.optJSONObject("data");
            String content = d == null ? "" : d.optString("content");
            if (content == null || content.isEmpty()) content = d == null ? "" : d.optString("title");
            String text = strip(content);
            if (text.isEmpty() || !hasHan(text)) continue;
            String t = o.optString("time");
            JSONObject it = new JSONObject();
            it.put("id", o.optString("id"));
            it.put("time", t.length() >= 16 ? t.substring(11, 16) : t);
            it.put("at", t.length() >= 16 ? t.substring(0, 16) : t);
            it.put("text", text);
            it.put("important", o.optInt("important", 0) > 0 ? 1 : 0);
            items.put(it);
        }
        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("n", items.length());
        out.put("items", items);
        res.json(200, out.toString());
    }

    /* 财联社电报：/api/cls，跟 server.js 的 /api/cls 一一对应。
     *
     * 这个接口要签名：把参数按键名排序拼成 a=1&b=2，先 sha1 再 md5，拼成 sign 带在 URL 上。
     * 少了这一步一律返回 errno!=-1 —— 手机上原先没有这条路由，页面那边
     * fetch('/api/cls') 直接 404，所以快讯面板永远只有金十、财联社那一栏是空的。
     *
     * 解析出来只留含中文的条目（财联社偶尔会推纯英文的快讯），字段名跟桌面完全一致。 */
    private void cls(Map<String, String> q, LocalServer.Res res) throws Exception {
        int n = 20;
        try {
            String v = q == null ? null : q.get("n");
            if (v != null) n = Math.max(1, Math.min(40, Integer.parseInt(v.trim())));
        } catch (Exception e) { n = 20; }

        /* TreeMap 天然按 key 排序，跟桌面 Object.keys(qs).sort() 是同一个顺序 */
        java.util.TreeMap<String, String> qs = new java.util.TreeMap<>();
        qs.put("app", "CailianpressWeb");
        qs.put("category", "");
        qs.put("last_time", "");
        qs.put("os", "web");
        qs.put("rn", String.valueOf(n));
        qs.put("sv", "8.4.6");

        StringBuilder plain = new StringBuilder();
        for (Map.Entry<String, String> e : qs.entrySet()) {
            if (plain.length() > 0) plain.append('&');
            plain.append(e.getKey()).append('=').append(e.getValue());
        }
        String sign = md5hex(sha1hex(plain.toString()));

        StringBuilder url = new StringBuilder("https://www.cls.cn/v1/roll/get_roll_list?");
        boolean first = true;
        for (Map.Entry<String, String> e : qs.entrySet()) {
            if (!first) url.append('&');
            first = false;
            url.append(e.getKey()).append('=')
               .append(java.net.URLEncoder.encode(e.getValue(), "UTF-8"));
        }
        url.append("&sign=").append(sign);

        Http.R r;
        try {
            r = Http.get(url.toString(), Http.h(
                    "Referer", "https://www.cls.cn/telegraph",
                    "Accept", "application/json, text/plain, */*",
                    "User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36"
            ), 12000);
        } catch (Exception e) {
            res.json(502, "{\"ok\":false,\"error\":\"财联社连接失败：" + esc(e.toString()) + "\"}");
            return;
        }
        if (r.status != 200) {
            res.json(502, "{\"ok\":false,\"error\":\"财联社 HTTP " + r.status + "\"}");
            return;
        }

        JSONObject j;
        try { j = new JSONObject(r.text()); }
        catch (Exception e) {
            res.json(502, "{\"ok\":false,\"error\":\"财联社返回解析失败\"}");
            return;
        }
        if (j.optInt("errno", -1) != 0) {
            res.json(502, "{\"ok\":false,\"error\":\"财联社 errno=" + j.optInt("errno", -1) + "\"}");
            return;
        }
        JSONObject data = j.optJSONObject("data");
        JSONArray arr = data == null ? null : data.optJSONArray("roll_data");
        if (arr == null) {
            res.json(502, "{\"ok\":false,\"error\":\"财联社返回结构异常\"}");
            return;
        }

        java.util.regex.Pattern head = java.util.regex.Pattern.compile("^【([^】]{2,80})】");
        java.text.SimpleDateFormat fmt = new java.text.SimpleDateFormat("yyyy-MM-dd HH:mm");
        fmt.setTimeZone(java.util.TimeZone.getTimeZone("GMT+8"));

        JSONArray items = new JSONArray();
        for (int i = 0; i < arr.length() && items.length() < n; i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o == null) continue;

            /* brief 形如「【标题】财联社11月7日电，……」，把【】拆出来当标题，
             * 剩下的当正文 —— 跟桌面版同一套处理，页面那边不用分支。 */
            String text = strip(o.optString("brief"));
            if (text.isEmpty()) text = strip(o.optString("content"));
            String title = "";
            java.util.regex.Matcher m = head.matcher(text);
            if (m.find()) {
                title = m.group(1).trim();
                text = text.substring(m.end()).trim();
            }
            if (text.isEmpty()) text = title;
            if (text.isEmpty() || !hasHan(text)) continue;

            long ts = o.optLong("ctime", 0);
            String at = "", hm = "";
            if (ts > 0) {
                at = fmt.format(new java.util.Date(ts * 1000));
                hm = at.length() >= 16 ? at.substring(11, 16) : "";
            }
            String level = o.optString("level", "").toUpperCase();
            boolean hot = "A".equals(level)
                    || o.optBoolean("is_top", false) || o.optInt("is_top", 0) > 0
                    || o.optBoolean("bold", false) || o.optInt("bold", 0) > 0;

            JSONObject it = new JSONObject();
            it.put("id", o.optString("id"));
            it.put("title", title);
            it.put("text", text);
            it.put("time", hm);
            it.put("at", at);
            it.put("url", o.optString("shareurl", "https://www.cls.cn/detail/" + o.optString("id")));
            it.put("level", level.isEmpty() ? "C" : level);
            it.put("hot", hot ? 1 : 0);
            items.put(it);
        }

        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("n", items.length());
        out.put("items", items);
        res.json(200, out.toString());
    }

    private static String sha1hex(String s) throws Exception {
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-1");
        return hex(md.digest(s.getBytes(StandardCharsets.UTF_8)));
    }

    private static String md5hex(String s) throws Exception {
        java.security.MessageDigest md = java.security.MessageDigest.getInstance("MD5");
        return hex(md.digest(s.getBytes(StandardCharsets.UTF_8)));
    }

    private static String hex(byte[] b) {
        StringBuilder sb = new StringBuilder(b.length * 2);
        for (byte x : b) sb.append(String.format("%02x", x));
        return sb.toString();
    }

    /** 有没有汉字：用来把金十的英文翻译条目筛掉 */
    private static boolean hasHan(String s) {
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            if (c >= 0x4E00 && c <= 0x9FFF) return true;
        }
        return false;
    }

    /* ---------------- 本机存储 ---------------- */

    /* 手机第一次装完打开时，本机还没有 store.json，页面 localStorage 也是空的。
     * 桌面版到这一步会停在「还没有配置数据源」，让用户先去设置里挑一个源 ——
     * 桌面有键盘有鼠标，这么做没问题；手机上首屏一片空白，绝大多数人就直接卸载了。
     *
     * 所以这里给首启塞一个默认源：新浪财经。它免 Key、服务端有整包快照（/api/snap），
     * 而且返回的是真实行情 —— 不是内置假数据。用户想换源，到设置里改就是了。
     *
     * 只在 store.json 完全为空时注入。用户后来主动清空数据源，不会再被强行填回去。 */
    private static final String DEFAULT_DATASOURCE = "{\"type\":\"sina\",\"limit\":6000}";

    private void storeApi(String method, byte[] body, LocalServer.Res res) throws Exception {
        if ("GET".equals(method)) {
            JSONObject data = new JSONObject(store.read("store.json"));
            boolean firstRun = data.length() == 0;
            if (firstRun) data.put("alpha.datasource", DEFAULT_DATASOURCE);
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("firstRun", firstRun);
            o.put("path", store.file("store.json").getAbsolutePath());
            o.put("data", data);
            res.json(200, o.toString());
            return;
        }
        if (body != null && body.length > 2 * 1024 * 1024) {
            res.json(413, "{\"error\":\"配置太大（超过 2 MB），已拒绝写入\"}");
            return;
        }
        JSONObject in = new JSONObject(new String(body == null ? new byte[0] : body, StandardCharsets.UTF_8));
        /* 合并写：新窗口第一次打开时 localStorage 是空的，直接覆盖会把老数据抹掉 */
        JSONObject merged = new JSONObject(store.read("store.json"));
        java.util.Iterator<String> it = in.keys();
        while (it.hasNext()) {
            String k = it.next();
            merged.put(k, in.get(k));
        }
        merged.put("at", new java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", java.util.Locale.US)
                .format(new java.util.Date()));
        store.write("store.json", merged.toString());
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("path", store.file("store.json").getAbsolutePath());
        res.json(200, o.toString());
    }

    private void secretsApi(String method, byte[] body, LocalServer.Res res) throws Exception {
        if ("GET".equals(method)) {
            JSONObject o = new JSONObject();
            o.put("ok", true);
            o.put("path", store.file("secrets.json").getAbsolutePath());
            o.put("data", new JSONObject(store.read("secrets.json")));
            res.json(200, o.toString());
            return;
        }
        JSONObject in = new JSONObject(new String(body == null ? new byte[0] : body, StandardCharsets.UTF_8));
        JSONObject merged = new JSONObject(store.read("secrets.json"));
        java.util.Iterator<String> it = in.keys();
        while (it.hasNext()) {
            String k = it.next();
            merged.put(k, in.get(k));
        }
        store.write("secrets.json", merged.toString());
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("path", store.file("secrets.json").getAbsolutePath());
        res.json(200, o.toString());
    }

    /* ---------------- 通用转发 ---------------- */

    /* 同花顺 · 扶摇：一个带 X-api-key 的 GET，跟 server.js 的 /api/fuyao 一一对应。
     * 只放行 *.aicubes.cn —— 这个转发带 Key，别让它变成「拿我的 Key 打任意地址」的跳板。 */
    private void fuyao(byte[] body, LocalServer.Res res) throws Exception {
        JSONObject cfg = new JSONObject(new String(body == null ? new byte[0] : body, StandardCharsets.UTF_8));
        String base = cfg.optString("base", "https://fuyao.aicubes.cn");
        while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
        String host;
        try {
            host = new java.net.URL(base).getHost();
        } catch (Exception e) {
            res.json(400, "{\"error\":\"接口地址无效\"}");
            return;
        }
        if (host == null || !host.matches("(.*\\.)?aicubes\\.cn")) {
            res.json(400, "{\"error\":\"fuyao 只允许访问 *.aicubes.cn，收到：" + esc(host) + "\"}");
            return;
        }
        String key = cfg.optString("key");
        if (key.isEmpty()) {
            res.json(400, "{\"error\":\"缺少 API Key\"}");
            return;
        }
        String q = cfg.optString("query");
        String url = base + cfg.optString("path") + (q.isEmpty() ? "" : "?" + q);

        Http.R r = Http.get(url, Http.h("X-api-key", key, "Accept", "application/json"), 25000);
        int code = -1;
        try {
            code = new JSONObject(r.text()).optInt("code", -1);
        } catch (Exception ignored) { }
        res.status(200)
                .header("Cache-Control", "no-store")
                .header("X-Upstream-Status", String.valueOf(r.status))
                .header("X-Fuyao-Code", String.valueOf(code))
                .bytes("application/json; charset=utf-8", r.body);
    }

    private void custom(byte[] body, LocalServer.Res res) throws Exception {        JSONObject cfg = new JSONObject(new String(body == null ? new byte[0] : body, StandardCharsets.UTF_8));
        String url = cfg.optString("url");
        if (url.isEmpty()) {
            res.json(400, "{\"error\":\"缺少接口地址\"}");
            return;
        }
        Map<String, String> headers = new java.util.LinkedHashMap<>();
        JSONObject h = cfg.optJSONObject("headers");
        if (h != null) {
            java.util.Iterator<String> it = h.keys();
            while (it.hasNext()) {
                String k = it.next();
                headers.put(k, h.optString(k));
            }
        }
        String b = null;
        if (cfg.has("body") && !cfg.isNull("body")) {
            Object o = cfg.get("body");
            b = o instanceof String ? (String) o : o.toString();
            if (!headers.containsKey("Content-Type")) headers.put("Content-Type", "application/json");
        }
        Http.R r = Http.req(url, cfg.optString("method", "GET"), headers,
                b == null ? null : b.getBytes(StandardCharsets.UTF_8), 30000);
        String ct = r.contentType.isEmpty() ? "application/json; charset=utf-8" : r.contentType;
        res.status(200).bytes(ct, r.body);
    }

    private void ai(byte[] body, LocalServer.Res res) throws Exception {
        JSONObject cfg = new JSONObject(new String(body == null ? new byte[0] : body, StandardCharsets.UTF_8));
        String url = cfg.optString("url");
        if (url.isEmpty()) {
            res.json(400, "{\"error\":\"缺少接口地址\"}");
            return;
        }
        Map<String, String> headers = new java.util.LinkedHashMap<>();
        headers.put("Content-Type", "application/json");
        JSONObject h = cfg.optJSONObject("headers");
        if (h != null) {
            java.util.Iterator<String> it = h.keys();
            while (it.hasNext()) {
                String k = it.next();
                headers.put(k, h.optString(k));
            }
        }
        String b = null;
        if (cfg.has("body") && !cfg.isNull("body")) {
            Object o = cfg.get("body");
            b = o instanceof String ? (String) o : o.toString();
        }
        byte[] payload = b == null ? null : b.getBytes(StandardCharsets.UTF_8);

        if (cfg.optBoolean("stream", false)) {
            /* 流式：边收边吐，AI 才能一个字一个字往外冒 */
            OutputStream out = res.beginStream("text/event-stream; charset=utf-8");
            java.net.HttpURLConnection c = null;
            try {
                c = (java.net.HttpURLConnection) new java.net.URL(url).openConnection();
                c.setRequestMethod("POST");
                c.setConnectTimeout(20000);
                c.setReadTimeout(180000);
                c.setRequestProperty("User-Agent", Http.UA);
                for (Map.Entry<String, String> e : headers.entrySet()) {
                    c.setRequestProperty(e.getKey(), e.getValue());
                }
                c.setDoOutput(true);
                if (payload != null) {
                    c.getOutputStream().write(payload);
                    c.getOutputStream().close();
                }
                java.io.InputStream in = c.getInputStream();
                byte[] buf = new byte[4096];
                int n;
                while ((n = in.read(buf)) > 0) {
                    out.write(buf, 0, n);
                    out.flush();
                }
                in.close();
            } catch (Exception e) {
                try {
                    out.write(("data: " + new JSONObject().put("error", String.valueOf(e.getMessage())).toString()
                            + "\n\n").getBytes(StandardCharsets.UTF_8));
                    out.flush();
                } catch (Exception ignored) { }
            } finally {
                if (c != null) c.disconnect();
            }
            return;
        }

        Http.R r = Http.req(url, "POST", headers, payload, 30000);
        res.status(200).bytes("application/json; charset=utf-8", r.body);
    }

    private void tushare(byte[] body, LocalServer.Res res) throws Exception {
        JSONObject payload = new JSONObject(new String(body == null ? new byte[0] : body, StandardCharsets.UTF_8));
        String token = payload.optString("token");
        if (token.isEmpty()) {
            res.json(400, "{\"error\":\"缺少 token\"}");
            return;
        }
        JSONObject send = new JSONObject();
        send.put("api_name", payload.optString("api_name"));
        send.put("token", token);
        send.put("params", payload.optJSONObject("params") == null ? new JSONObject() : payload.optJSONObject("params"));
        send.put("fields", payload.optString("fields", ""));
        byte[] b = send.toString().getBytes(StandardCharsets.UTF_8);
        Map<String, String> h = new java.util.LinkedHashMap<>();
        h.put("Content-Type", "application/json");
        Http.R r = Http.req("https://api.tushare.pro", "POST", h, b, 30000);
        res.status(200).bytes("application/json; charset=utf-8", r.body);
    }

    private void ths(byte[] body, LocalServer.Res res) throws Exception {
        JSONObject cfg = new JSONObject(new String(body == null ? new byte[0] : body, StandardCharsets.UTF_8));
        String host = cfg.optString("host", "ft.10jqka.com.cn");
        if (!host.matches("(^|\\.)(10jqka\\.com\\.cn|51ifind\\.com)$")) {
            res.json(400, "{\"error\":\"不允许的目标域名: " + esc(host) + "\"}");
            return;
        }
        String url = "https://" + host + cfg.optString("path", "/");
        Map<String, String> h = new java.util.LinkedHashMap<>();
        h.put("Content-Type", "application/json");
        if (!cfg.optString("accessToken").isEmpty()) h.put("access_token", cfg.optString("accessToken"));
        if (!cfg.optString("refreshToken").isEmpty()) h.put("refresh_token", cfg.optString("refreshToken"));
        byte[] b = null;
        if (cfg.has("payload") && !cfg.isNull("payload")) {
            b = cfg.get("payload").toString().getBytes(StandardCharsets.UTF_8);
        }
        Http.R r = Http.req(url, cfg.optString("method", "POST"), h, b, 30000);
        res.status(200).bytes("application/json; charset=utf-8", r.body);
    }

    /* ---------------- 小工具 ---------------- */

    private static boolean probeAllowed(String host) {
        for (String d : PROBE_OK) {
            if (host.equals(d) || host.endsWith("." + d)) return true;
        }
        return false;
    }

    static String strip(String s) {
        return String.valueOf(s == null ? "" : s)
                .replaceAll("<[^>]+>", " ")
                .replace("&nbsp;", " ")
                .replaceAll("\\s+", " ")
                .trim();
    }

    private static double num(String s) {
        try {
            return Double.parseDouble(String.valueOf(s).trim());
        } catch (Exception e) {
            return 0;
        }
    }

    private static double round2(double v) {
        return Math.round(v * 100.0) / 100.0;
    }

    static String esc(String s) {
        return String.valueOf(s == null ? "" : s)
                .replace("\\", "\\\\").replace("\"", "\\\"")
                .replace("\n", " ").replace("\r", " ");
    }
}
