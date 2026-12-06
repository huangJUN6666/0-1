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

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 同花顺板块（行业 / 概念 / 地域）与分时走势 —— server.js 里那两份的 Java 版。
 *
 * 起因：页面 1.5.65 起看盘页走 /api/board、个股抽屉走 /api/trend，
 * 而 APK 的 assets/www/index.html 是构建时从根目录同步的同一份页面。
 * 手机上不补这两个接口，板块还能退新浪，分时图就只能一直显示「取不到」。
 * 返回的 JSON 结构跟 server.js 一字不差，页面不用为手机写第二套分支。
 */
final class Ths {

    private static final long BOARD_TTL = 60 * 1000L;
    private static final long TREND_TTL = 30 * 1000L;

    private static final Map<String, String> BOARD_URL = new HashMap<>();
    static {
        BOARD_URL.put("hy", "http://q.10jqka.com.cn/thshy/");
        BOARD_URL.put("dy", "http://q.10jqka.com.cn/dy/");
        BOARD_URL.put("gn", "http://data.10jqka.com.cn/funds/gnzjl/");
    }

    private static final class Slot {
        long at;
        JSONObject data;
        JSONArray rows;
        Slot(long at, JSONObject data) { this.at = at; this.data = data; }
        Slot(long at, JSONArray rows) { this.at = at; this.rows = rows; }
    }

    private final Map<String, Slot> boards = new HashMap<>();
    private final Map<String, Slot> trends = new HashMap<>();

    /* ---------------- 板块 ---------------- */

    void board(String kind, String refresh, LocalServer.Res res) {
        String k = BOARD_URL.containsKey(kind) ? kind : "hy";
        boolean force = "1".equals(refresh);
        long now = System.currentTimeMillis();
        Slot hit;
        synchronized (boards) { hit = boards.get(k); }
        if (!force && hit != null && hit.rows != null && now - hit.at < BOARD_TTL) {
            sendBoard(res, k, hit, false, "");
            return;
        }
        try {
            Http.R r = Http.get(BOARD_URL.get(k),
                    Http.h("Referer", "http://q.10jqka.com.cn/"), 12000);
            if (r.status != 200 || r.body.length == 0) {
                throw new Exception("同花顺 HTTP " + r.status);
            }
            JSONArray rows = parseBoard(r.text("GBK"), k);
            if (rows.length() == 0) {
                throw new Exception("「" + k + "」板块解析出 0 行（页面结构可能变了）");
            }
            Slot fresh = new Slot(now, rows);
            synchronized (boards) { boards.put(k, fresh); }
            sendBoard(res, k, fresh, false, "");
        } catch (Exception e) {
            if (hit != null && hit.rows != null) {
                sendBoard(res, k, hit, true, String.valueOf(e.getMessage()));
            } else {
                JSONObject o = new JSONObject();
                try {
                    o.put("ok", false);
                    o.put("kind", k);
                    o.put("error", "同花顺板块取不到：" + e.getMessage());
                } catch (Exception ignored) { }
                res.json(502, o.toString());
            }
        }
    }

    private static void sendBoard(LocalServer.Res res, String k, Slot s, boolean stale, String err) {
        JSONObject o = new JSONObject();
        try {
            o.put("ok", true);
            o.put("kind", k);
            o.put("n", s.rows.length());
            o.put("src", "同花顺");
            o.put("at", s.at);
            if (stale) {
                o.put("stale", true);
                o.put("error", err);
            }
            o.put("rows", s.rows);
        } catch (Exception ignored) { }
        res.json(200, o.toString());
    }

    /* 行业 / 地域：序号 板块 涨跌幅 成交量 成交额 净流入 上涨 下跌 均价 领涨股 最新价 涨跌幅
     * 概念：      序号 概念 指数 涨跌幅 流入 流出 净额 家数 领涨股 涨跌幅 当前价 */
    private static JSONArray parseBoard(String html, String kind) {
        JSONArray out = new JSONArray();
        Matcher tr = Pattern.compile("<tr[^>]*>([\\s\\S]*?)</tr>", Pattern.CASE_INSENSITIVE).matcher(html);
        while (tr.find()) {
            List<String> c = new ArrayList<>();
            Matcher td = Pattern.compile("<t[dh][^>]*>([\\s\\S]*?)</t[dh]>",
                    Pattern.CASE_INSENSITIVE).matcher(tr.group(1));
            while (td.find()) c.add(td.group(1).replaceAll("<[^>]+>", "").trim());
            if (c.size() < 8 || !c.get(0).matches("\\d+")) continue;
            String name = c.get(1);
            if (name.isEmpty()) continue;
            JSONObject o = new JSONObject();
            try {
                o.put("name", name);
                if ("gn".equals(kind)) {
                    putNum(o, "chg", c.get(3));
                    o.put("amount", JSONObject.NULL);
                    putNum(o, "inflow", c.get(6));
                    o.put("up", JSONObject.NULL);
                    o.put("down", JSONObject.NULL);
                    putNum(o, "n", c.get(7));
                    o.put("lead", c.size() > 8 ? c.get(8) : "");
                    putNum(o, "leadChg", c.size() > 9 ? c.get(9) : "");
                } else {
                    putNum(o, "chg", c.get(2));
                    putNum(o, "amount", c.get(4));
                    putNum(o, "inflow", c.get(5));
                    putNum(o, "up", c.get(6));
                    putNum(o, "down", c.get(7));
                    o.put("lead", c.size() > 9 ? c.get(9) : "");
                    putNum(o, "leadChg", c.size() > 11 ? c.get(11) : "");
                }
            } catch (Exception ignored) { }
            out.put(o);
        }
        return out;
    }

    /* ---------------- 分时 ---------------- */

    void trend(String rawCode, String forceParam, LocalServer.Res res) {
        String code = String.valueOf(rawCode == null ? "" : rawCode)
                .replaceAll("\\D", "");
        if (code.length() > 6) code = code.substring(code.length() - 6);
        if (code.length() != 6) {
            res.json(400, "{\"ok\":false,\"error\":\"代码要是 6 位\"}");
            return;
        }
        boolean force = "1".equals(forceParam);
        long now = System.currentTimeMillis();
        Slot hit;
        synchronized (trends) { hit = trends.get(code); }
        if (!force && hit != null && hit.data != null && now - hit.at < TREND_TTL) {
            sendTrend(res, hit.data, hit.at, true, false, "");
            return;
        }
        String err1 = "";
        JSONObject data = null;
        try {
            data = trendThs(code);
        } catch (Exception e) {
            err1 = String.valueOf(e.getMessage());
        }
        if (data == null) {
            try {
                data = trendTencent(code);
            } catch (Exception e2) {
                String msg = "同花顺：" + err1 + "；腾讯：" + e2.getMessage();
                if (hit != null && hit.data != null) {
                    sendTrend(res, hit.data, hit.at, false, true, msg);
                } else {
                    JSONObject o = new JSONObject();
                    try { o.put("ok", false); o.put("error", msg); }
                    catch (Exception ignored) { }
                    res.json(502, o.toString());
                }
                return;
            }
        }
        Slot fresh = new Slot(now, data);
        synchronized (trends) { trends.put(code, fresh); }
        sendTrend(res, fresh.data, fresh.at, false, false, "");
    }

    private static void sendTrend(LocalServer.Res res, JSONObject d, long at,
                                  boolean cached, boolean stale, String err) {
        try {
            JSONObject o = new JSONObject(d.toString());
            o.put("at", at);
            if (cached) o.put("cached", true);
            if (stale) { o.put("stale", true); o.put("error", err); }
            res.json(200, o.toString());
        } catch (Exception e) {
            res.json(200, d.toString());
        }
    }

    /* 同花顺 last.js 是 JSONP：quotebridge_v6_time_hs_xxxxxx_last({...}) */
    private static JSONObject trendThs(String code) throws Exception {
        Http.R r = Http.get("http://d.10jqka.com.cn/v6/time/hs_" + code + "/last.js",
                Http.h("Referer", "http://stockpage.10jqka.com.cn/"), 10000);
        if (r.status != 200 || r.body.length == 0) throw new Exception("HTTP " + r.status);
        String txt = r.text().trim();
        Matcher m = Pattern.compile("\\(([\\s\\S]*)\\)\\s*;?\\s*$").matcher(txt);
        if (!m.find()) throw new Exception("同花顺分时格式变了");
        JSONObject o = new JSONObject(m.group(1)).optJSONObject("hs_" + code);
        if (o == null) throw new Exception("同花顺没给 " + code + " 的分时");
        String data = o.optString("data", "");
        JSONArray rows = new JSONArray();
        for (String seg : data.split(";")) {
            String[] f = seg.split(",", -1);
            if (f.length < 4) continue;
            String t = f[0].replaceAll("\\D", "");
            Double price = num(f[1]);
            if (!t.matches("\\d{4}") || price == null || !(price > 0)) continue;
            JSONObject row = new JSONObject();
            row.put("t", t);
            row.put("price", price);
            putNum(row, "avg", f[3]);
            putNum(row, "amount", f[2]);
            putNum(row, "vol", f.length > 4 ? f[4] : "");
            rows.put(row);
        }
        if (rows.length() < 2) throw new Exception("同花顺分时只有 " + rows.length() + " 个点");
        JSONObject out = baseTrend(code, rows);
        out.put("name", o.optString("name", ""));
        putNum(out, "pre", o.optString("pre", ""));
        out.put("date", o.optString("date", ""));
        out.put("src", "同花顺");
        return out;
    }

    /* 腾讯 minute/query 给的是累计量额，均价自己除 */
    private static JSONObject trendTencent(String code) throws Exception {
        String sym = (code.startsWith("6") || code.startsWith("9") ? "sh"
                : (code.startsWith("8") || code.startsWith("4") ? "bj" : "sz")) + code;
        Http.R r = Http.get("https://web.ifzq.gtimg.cn/appstock/app/minute/query?code=" + sym,
                Http.h("Referer", "https://gu.qq.com/"), 10000);
        if (r.status != 200 || r.body.length == 0) throw new Exception("HTTP " + r.status);
        JSONObject j = new JSONObject(r.text());
        JSONObject all = j.optJSONObject("data");
        JSONObject o = all == null ? null : all.optJSONObject(sym);
        JSONObject d = o == null ? null : o.optJSONObject("data");
        JSONArray arr = d == null ? null : d.optJSONArray("data");
        JSONObject qtAll = o == null ? null : o.optJSONObject("qt");
        JSONArray qt = qtAll == null ? null : qtAll.optJSONArray(sym);
        JSONArray rows = new JSONArray();
        if (arr != null) {
            for (int i = 0; i < arr.length(); i++) {
                String[] f = arr.optString(i, "").trim().split("\\s+");
                if (f.length < 4) continue;
                String t = f[0].replaceAll("\\D", "");
                Double price = num(f[1]), vol = num(f[2]), amount = num(f[3]);
                if (!t.matches("\\d{4}") || price == null || !(price > 0)) continue;
                double avg = (amount != null && vol != null && amount > 0 && vol > 0)
                        ? amount / (vol * 100) : price;
                JSONObject row = new JSONObject();
                row.put("t", t);
                row.put("price", price);
                row.put("avg", avg);
                putNum(row, "amount", f[3]);
                row.put("vol", vol == null ? JSONObject.NULL : vol * 100);
                rows.put(row);
            }
        }
        if (rows.length() < 2) throw new Exception("腾讯分时只有 " + rows.length() + " 个点");
        JSONObject out = baseTrend(code, rows);
        out.put("name", qt == null ? "" : qt.optString(1, ""));
        putNum(out, "pre", qt == null ? "" : qt.optString(4, ""));
        out.put("date", d == null ? "" : d.optString("date", ""));
        out.put("src", "腾讯");
        return out;
    }

    private static JSONObject baseTrend(String code, JSONArray rows) throws Exception {
        JSONObject o = new JSONObject();
        o.put("ok", true);
        o.put("code", code);
        o.put("n", rows.length());
        o.put("rows", rows);
        return o;
    }

    /* ---------------- 小工具 ---------------- */

    /** 跟 server.js 的 trendNum / boardNum 一样：只留数字、点、负号，剩下的交给 parseFloat */
    private static Double num(String s) {
        String v = String.valueOf(s == null ? "" : s).replaceAll("[^0-9.\\-]", "");
        if (v.isEmpty()) return null;
        try {
            double d = Double.parseDouble(v);
            return (Double.isNaN(d) || Double.isInfinite(d)) ? null : d;
        } catch (Exception e) {
            return null;
        }
    }

    private static void putNum(JSONObject o, String key, String v) {
        try {
            Double d = num(v);
            o.put(key, d == null ? JSONObject.NULL : d);
        } catch (Exception ignored) { }
    }
}
