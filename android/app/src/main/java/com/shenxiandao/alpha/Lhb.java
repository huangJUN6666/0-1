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

import java.io.IOException;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * 龙虎榜 —— server.js 里 /api/lhb 的 Java 版，返回结构一字不差。
 *
 * 三家互补：
 *   东财   主榜，字段最全（买卖额、成交占比、换手、上榜原因、席位解读）；
 *   同花顺 全市场名单更齐，补东财漏掉的票和缺的价量；
 *   淘股吧 没有结构化榜单，取「【个股】龙虎榜讨论区」的浏览/回复当热度。
 * 单源失败不致命：能出一家就出，warn 里写清楚缺谁。
 */
final class Lhb {

    private static final long TTL = 60 * 1000L;
    private static final long SEAT_TTL = 120 * 1000L;

    private static final class Slot {
        long at;
        JSONObject data;
        Slot(long at, JSONObject data) { this.at = at; this.data = data; }
    }

    private final Map<String, Slot> cache = new HashMap<>();
    private final Map<String, Slot> seatCache = new HashMap<>();

    void lhb(String date, String refresh, LocalServer.Res res) {
        String d = (date != null && date.matches("\\d{4}-\\d{2}-\\d{2}")) ? date : latestDay();
        boolean force = "1".equals(refresh);
        long now = System.currentTimeMillis();
        Slot hit;
        synchronized (cache) { hit = cache.get(d); }
        if (!force && hit != null && now - hit.at < TTL) {
            res.json(200, hit.data.toString());
            return;
        }
        try {
            JSONObject out = one(d);
            synchronized (cache) { cache.put(d, new Slot(now, out)); }
            res.json(200, out.toString());
        } catch (Exception e) {
            if (hit != null) {
                /* 抓不到就把上一次的吐出去，界面上至少不是一片空白 */
                try {
                    JSONObject o = new JSONObject(hit.data.toString());
                    o.put("at", hit.at);
                    o.put("stale", true);
                    o.put("error", String.valueOf(e.getMessage()));
                    res.json(200, o.toString());
                    return;
                } catch (Exception ignored) { }
            }
            JSONObject o = new JSONObject();
            try {
                o.put("ok", false);
                o.put("date", d);
                o.put("error", String.valueOf(e.getMessage()));
            } catch (Exception ignored) { }
            res.json(502, o.toString());
        }
    }

    /* ---------------- 席位：买卖各前五营业部 ---------------- */

    void seats(String rawCode, String date, String refresh, LocalServer.Res res) {
        String code = trimCode(rawCode);
        if (code.length() != 6) {
            res.json(400, "{\"ok\":false,\"error\":\"代码要是 6 位\"}");
            return;
        }
        String d = (date != null && date.matches("\\d{4}-\\d{2}-\\d{2}")) ? date : latestDay();
        boolean force = "1".equals(refresh);
        long now = System.currentTimeMillis();
        String key = code + "|" + d;
        Slot hit;
        synchronized (seatCache) { hit = seatCache.get(key); }
        if (!force && hit != null && now - hit.at < SEAT_TTL) {
            res.json(200, hit.data.toString());
            return;
        }
        try {
            JSONArray buy = seatSide("RPT_BILLBOARD_DAILYDETAILSBUY", code, d, "buy");
            JSONArray sell = seatSide("RPT_BILLBOARD_DAILYDETAILSSELL", code, d, "sell");
            if (buy.length() == 0 && sell.length() == 0) {
                throw new IOException("这一天查不到席位明细");
            }
            double buyTotal = sumOf(buy, "buy");
            double sellTotal = sumOf(sell, "sell");
            int buyInstN = 0, sellInstN = 0;
            double buyInstAmt = 0, sellInstAmt = 0;
            for (int i = 0; i < buy.length(); i++) {
                JSONObject o = buy.optJSONObject(i);
                if (o != null && o.optBoolean("inst")) {
                    buyInstN++;
                    buyInstAmt += o.optDouble("buy", 0);
                }
            }
            for (int i = 0; i < sell.length(); i++) {
                JSONObject o = sell.optJSONObject(i);
                if (o != null && o.optBoolean("inst")) {
                    sellInstN++;
                    sellInstAmt += o.optDouble("sell", 0);
                }
            }

            JSONObject stat = new JSONObject();
            stat.put("buyTotal", buyTotal);
            stat.put("sellTotal", sellTotal);
            stat.put("net", buyTotal - sellTotal);
            stat.put("buyInstN", buyInstN);
            stat.put("sellInstN", sellInstN);
            stat.put("buyInstAmt", buyInstAmt);
            stat.put("sellInstAmt", sellInstAmt);
            stat.put("netInst", buyInstAmt - sellInstAmt);

            JSONObject out = new JSONObject();
            out.put("ok", true);
            out.put("code", code);
            out.put("date", d);
            out.put("at", now);
            out.put("buy", buy);
            out.put("sell", sell);
            out.put("stat", stat);
            out.put("warn", "");

            synchronized (seatCache) { seatCache.put(key, new Slot(now, out)); }
            res.json(200, out.toString());
        } catch (Exception e) {
            JSONObject o = new JSONObject();
            try {
                o.put("ok", false);
                o.put("code", code);
                o.put("date", d);
                o.put("error", String.valueOf(e.getMessage()));
            } catch (Exception ignored) { }
            res.json(502, o.toString());
        }
    }

    private JSONArray seatSide(String report, String code, String date, String side) throws Exception {
        /* 代码这格东财只认双引号，单引号会回「参数预处理错误」 */
        String filter = "(TRADE_DATE='" + date + "')(SECURITY_CODE=\"" + code + "\")";
        String url = "https://datacenter-web.eastmoney.com/api/data/v1/get"
                + "?reportName=" + report + "&columns=ALL"
                + "&filter=" + URLEncoder.encode(filter, "UTF-8")
                + "&pageNumber=1&pageSize=10&source=WEB&client=WEB";
        Http.R r = Http.get(url, Http.h(
                "Referer", "https://data.eastmoney.com/",
                "Accept", "application/json, text/plain, */*"), 12000);
        if (r.status != 200) throw new IOException("东财 HTTP " + r.status);

        JSONArray out = new JSONArray();
        JSONObject j = new JSONObject(new String(r.body, StandardCharsets.UTF_8));
        JSONObject result = j.optJSONObject("result");
        if (result == null) return out;
        JSONArray arr = result.optJSONArray("data");
        if (arr == null) return out;

        List<JSONObject> list = new ArrayList<>();
        boolean isBuy = "buy".equals(side);
        for (int i = 0; i < arr.length(); i++) {
            JSONObject x = arr.optJSONObject(i);
            if (x == null) continue;
            String nm = text(x.optString("OPERATEDEPT_NAME"));
            JSONObject o = new JSONObject();
            o.put("name", nm);
            putNum(o, "buy", num(x, "BUY"));
            putNum(o, "sell", num(x, "SELL"));
            putNum(o, "net", num(x, "NET"));
            putNum(o, "ratio", num(x, isBuy ? "TOTAL_BUYRIO" : "TOTAL_SELLRIO"));
            /* 「机构专用」是交易所给机构席位的统一名称；股通是北向，单独标 */
            o.put("inst", nm.contains("机构专用") || nm.contains("机构席位"));
            o.put("north", nm.contains("股通专用"));
            list.add(o);
        }
        final String k = isBuy ? "buy" : "sell";
        list.sort((a, b) -> Double.compare(b.optDouble(k, 0), a.optDouble(k, 0)));
        for (JSONObject o : list) out.put(o);
        return out;
    }

    private static double sumOf(JSONArray arr, String k) {
        double s = 0;
        for (int i = 0; i < arr.length(); i++) {
            JSONObject o = arr.optJSONObject(i);
            if (o != null) s += o.optDouble(k, 0);
        }
        return s;
    }

    /* ---------------- 合并 ---------------- */

    private JSONObject one(String date) throws Exception {
        StringBuilder warn = new StringBuilder();
        List<JSONObject> em = new ArrayList<>();
        List<JSONObject> ths = new ArrayList<>();
        Map<String, JSONObject> tgb = new HashMap<>();
        int[] cnt = new int[2];

        try { em = em(date); } catch (Exception e) { addWarn(warn, "东财：" + e.getMessage()); }
        try { ths = ths(); } catch (Exception e) { addWarn(warn, "同花顺：" + e.getMessage()); }
        try { tgb = tgb(); } catch (Exception e) { addWarn(warn, "淘股吧：" + e.getMessage()); }
        cnt[0] = em.size();
        cnt[1] = ths.size();

        if (em.isEmpty() && ths.isEmpty()) {
            throw new IOException("三个源都没取到龙虎榜"
                    + (warn.length() > 0 ? "（" + warn + "）" : ""));
        }

        Map<String, JSONObject> byCode = new LinkedHashMap<>();
        for (JSONObject r : em) byCode.put(r.optString("code"), r);
        for (JSONObject r : ths) {
            String code = r.optString("code");
            JSONObject old = byCode.get(code);
            if (old != null) {
                /* 净买额两边口径不同，以东财为准，只补空着的字段 */
                if (isNull(old, "net") && !isNull(r, "net")) old.put("net", r.optDouble("net"));
                if (isNull(old, "deal") && !isNull(r, "deal")) old.put("deal", r.optDouble("deal"));
                if (isNull(old, "price") && !isNull(r, "price")) old.put("price", r.optDouble("price"));
                if (isNull(old, "chg") && !isNull(r, "chg")) old.put("chg", r.optDouble("chg"));
                if (old.optString("name").isEmpty()) old.put("name", r.optString("name"));
                addSrc(old, "ths");
            } else {
                JSONObject o = base(r.optString("code"), r.optString("name"));
                copy(r, o, "price");
                copy(r, o, "chg");
                copy(r, o, "net");
                copy(r, o, "deal");
                addSrc(o, "ths");
                byCode.put(code, o);
            }
        }

        List<JSONObject> rows = new ArrayList<>(byCode.values());
        for (JSONObject r : rows) {
            JSONObject h = tgb.get(r.optString("name"));
            if (h != null) {
                r.put("views", h.optLong("views"));
                r.put("replies", h.optLong("replies"));
                r.put("viewDay", h.optString("day"));
                addSrc(r, "tgb");
            }
        }

        rows.sort((a, b) -> {
            double an = isNull(a, "net") ? Double.NEGATIVE_INFINITY : a.optDouble("net");
            double bn = isNull(b, "net") ? Double.NEGATIVE_INFINITY : b.optDouble("net");
            if (bn != an) return Double.compare(bn, an);
            double ad = isNull(a, "deal") ? 0 : a.optDouble("deal");
            double bd = isNull(b, "deal") ? 0 : b.optDouble("deal");
            return Double.compare(bd, ad);
        });

        double netSum = 0;
        int inN = 0, outN = 0, hotN = 0;
        JSONObject top = null;
        for (JSONObject r : rows) {
            double v = isNull(r, "net") ? 0 : r.optDouble("net");
            netSum += v;
            if (v > 0) inN++;
            else if (v < 0) outN++;
            if (!isNull(r, "views")) hotN++;
            if (top == null && !isNull(r, "net")) top = r;
        }

        JSONObject stat = new JSONObject();
        stat.put("total", rows.size());
        stat.put("inN", inN);
        stat.put("outN", outN);
        stat.put("netSum", netSum);
        stat.put("hotN", hotN);
        stat.put("topCode", top == null ? "" : top.optString("code"));
        stat.put("topName", top == null ? "" : top.optString("name"));
        putNum(stat, "topNet", top == null || isNull(top, "net") ? null : top.optDouble("net"));

        JSONObject src = new JSONObject();
        src.put("em", cnt[0]);
        src.put("ths", cnt[1]);
        src.put("tgb", tgb.size());

        JSONObject out = new JSONObject();
        out.put("ok", true);
        out.put("date", date);
        out.put("at", System.currentTimeMillis());
        out.put("rows", new JSONArray(rows));
        out.put("stat", stat);
        out.put("src", src);
        out.put("warn", warn.toString());
        return out;
    }

    /* ---------------- 东财：主榜 ---------------- */

    private List<JSONObject> em(String date) throws Exception {
        String filter = URLEncoder.encode("(TRADE_DATE='" + date + "')", "UTF-8");
        String url = "https://datacenter-web.eastmoney.com/api/data/v1/get"
                + "?reportName=RPT_DAILYBILLBOARD_DETAILSNEW&columns=ALL"
                + "&filter=" + filter
                + "&pageNumber=1&pageSize=500&source=WEB&client=WEB";
        Http.R r = Http.get(url, Http.h(
                "Referer", "https://data.eastmoney.com/",
                "Accept", "application/json, text/plain, */*"), 15000);
        if (r.status != 200) throw new IOException("东财 HTTP " + r.status);
        JSONObject j = new JSONObject(new String(r.body, StandardCharsets.UTF_8));
        if (!j.optBoolean("success")) throw new IOException("东财没有 " + date + " 的榜");
        JSONObject result = j.optJSONObject("result");
        if (result == null) throw new IOException("东财没有 " + date + " 的榜");
        JSONArray arr = result.optJSONArray("data");
        if (arr == null) throw new IOException("东财没有 " + date + " 的榜");

        Map<String, JSONObject> map = new LinkedHashMap<>();
        for (int i = 0; i < arr.length(); i++) {
            JSONObject x = arr.optJSONObject(i);
            if (x == null) continue;
            String code = trimCode(x.optString("SECURITY_CODE"));
            if (code.length() != 6) continue;
            JSONObject row = base(code, text(x.optString("SECURITY_NAME_ABBR")));
            addSrc(row, "em");
            putNum(row, "price", num(x, "CLOSE_PRICE"));
            putNum(row, "chg", num(x, "CHANGE_RATE"));
            putNum(row, "net", num(x, "BILLBOARD_NET_AMT"));
            putNum(row, "buy", num(x, "BILLBOARD_BUY_AMT"));
            putNum(row, "sell", num(x, "BILLBOARD_SELL_AMT"));
            putNum(row, "deal", num(x, "BILLBOARD_DEAL_AMT"));
            putNum(row, "dealRatio", num(x, "DEAL_AMOUNT_RATIO"));
            putNum(row, "turnover", num(x, "TURNOVERRATE"));
            row.put("reason", text(x.optString("EXPLANATION")));
            row.put("explain", text(x.optString("EXPLAIN")));
            putNum(row, "d1", num(x, "D1_CLOSE_ADJCHRATE"));
            putNum(row, "d2", num(x, "D2_CLOSE_ADJCHRATE"));
            putNum(row, "d5", num(x, "D5_CLOSE_ADJCHRATE"));
            putNum(row, "d10", num(x, "D10_CLOSE_ADJCHRATE"));
            row.put("market", text(x.optString("TRADE_MARKET")));

            JSONObject old = map.get(code);
            if (old == null) { map.put(code, row); continue; }
            /* 同一只票多条上榜原因：净买额大的当主记录，原因拼起来 */
            double rn = isNull(row, "net") ? 0 : Math.abs(row.optDouble("net"));
            double on = isNull(old, "net") ? 0 : Math.abs(old.optDouble("net"));
            if (rn > on) {
                row.put("reason", join(old.optString("reason"), row.optString("reason")));
                map.put(code, row);
            } else if (!row.optString("reason").isEmpty()
                    && !old.optString("reason").contains(row.optString("reason"))) {
                old.put("reason", join(old.optString("reason"), row.optString("reason")));
            }
        }
        List<JSONObject> out = new ArrayList<>(map.values());
        if (out.isEmpty()) throw new IOException("东财没有 " + date + " 的榜");
        return out;
    }

    /* ---------------- 同花顺：补名单 ---------------- */

    private List<JSONObject> ths() throws Exception {
        Http.R r = Http.get("https://data.10jqka.com.cn/market/longhu/", Http.h(
                "Referer", "https://data.10jqka.com.cn/",
                "Accept", "text/html,application/xhtml+xml"), 15000);
        if (r.status != 200) throw new IOException("同花顺 HTTP " + r.status);
        String html = r.text("GBK");

        List<JSONObject> out = new ArrayList<>();
        Matcher tr = Pattern.compile("<tr[^>]*>([\\s\\S]*?)</tr>").matcher(html);
        while (tr.find()) {
            List<String> tds = new ArrayList<>();
            Matcher td = Pattern.compile("<td[^>]*>([\\s\\S]*?)</td>").matcher(tr.group(1));
            while (td.find()) tds.add(text(td.group(1)));
            if (tds.size() < 7 || !tds.get(1).matches("\\d{6}")) continue;
            JSONObject o = base(tds.get(1), tds.get(2));
            putNum(o, "price", numText(tds.get(3)));
            putNum(o, "chg", numText(tds.get(4).replace("%", "")));
            putNum(o, "deal", money(tds.get(5)));
            putNum(o, "net", money(tds.get(6)));
            addSrc(o, "ths");
            out.add(o);
        }
        if (out.isEmpty()) throw new IOException("同花顺页面没解析出数据");
        return out;
    }

    /* ---------------- 淘股吧：讨论热度 ---------------- */

    private Map<String, JSONObject> tgb() throws Exception {
        Http.R r = Http.get("https://www.tgb.cn/blog/10172236", Http.h(
                "Referer", "https://www.tgb.cn/",
                "Accept", "text/html"), 15000);
        if (r.status != 200) throw new IOException("淘股吧 HTTP " + r.status);
        String html = new String(r.body, StandardCharsets.UTF_8);

        Map<String, JSONObject> map = new HashMap<>();
        Matcher m = Pattern.compile(
                "title=\"【([^】]{1,20})】龙虎榜讨论区\"[\\s\\S]{0,400}?"
                        + "tittle_llhf[^>]*>(\\d+)\\s*/\\s*(\\d+)[\\s\\S]{0,160}?"
                        + "tittle_fbshijian[^>]*>(\\d{4}-\\d{2}-\\d{2})").matcher(html);
        while (m.find()) {
            try {
                JSONObject o = new JSONObject();
                o.put("views", Long.parseLong(m.group(2)));
                o.put("replies", Long.parseLong(m.group(3)));
                o.put("day", m.group(4));
                JSONObject old = map.get(m.group(1));
                /* 同一只票可能开过好几个帖，取日期最新的那个 */
                if (old == null || m.group(4).compareTo(old.optString("day")) > 0) {
                    map.put(text(m.group(1)), o);
                }
            } catch (Exception ignored) { }
        }
        if (map.isEmpty()) throw new IOException("淘股吧没有解析出讨论帖");
        return map;
    }

    /* ---------------- 小工具 ---------------- */

    private static JSONObject base(String code, String name) {
        JSONObject o = new JSONObject();
        try {
            o.put("code", code);
            o.put("name", name);
            o.put("price", JSONObject.NULL);
            o.put("chg", JSONObject.NULL);
            o.put("net", JSONObject.NULL);
            o.put("buy", JSONObject.NULL);
            o.put("sell", JSONObject.NULL);
            o.put("deal", JSONObject.NULL);
            o.put("dealRatio", JSONObject.NULL);
            o.put("turnover", JSONObject.NULL);
            o.put("reason", "");
            o.put("explain", "");
            o.put("d1", JSONObject.NULL);
            o.put("d2", JSONObject.NULL);
            o.put("d5", JSONObject.NULL);
            o.put("d10", JSONObject.NULL);
            o.put("market", "");
            o.put("srcs", new JSONArray());
        } catch (Exception ignored) { }
        return o;
    }

    private static void addSrc(JSONObject o, String s) {
        try {
            JSONArray a = o.optJSONArray("srcs");
            if (a == null) a = new JSONArray();
            for (int i = 0; i < a.length(); i++) if (s.equals(a.optString(i))) return;
            a.put(s);
            o.put("srcs", a);
        } catch (Exception ignored) { }
    }

    private static void copy(JSONObject from, JSONObject to, String k) {
        try {
            if (isNull(from, k)) return;
            if (from.get(k) instanceof Number) to.put(k, from.optDouble(k));
        } catch (Exception ignored) { }
    }

    private static boolean isNull(JSONObject o, String k) {
        return o == null || !o.has(k) || o.isNull(k);
    }

    private static void putNum(JSONObject o, String k, Double v) {
        try { o.put(k, v == null ? JSONObject.NULL : v); } catch (Exception ignored) { }
    }

    private static Double num(JSONObject o, String k) {
        if (isNull(o, k)) return null;
        double v = o.optDouble(k, Double.NaN);
        return Double.isNaN(v) ? null : v;
    }

    private static Double numText(String s) {
        try {
            String t = String.valueOf(s).replace(",", "").replaceAll("[^0-9.\\-]", "");
            if (t.isEmpty() || "-".equals(t) || ".".equals(t)) return null;
            double v = Double.parseDouble(t);
            return Double.isFinite(v) ? v : null;
        } catch (Exception e) {
            return null;
        }
    }

    /** 同花顺把金额写成「2.96亿 / 2010.96万」，折成元。 */
    private static Double money(String s) {
        Double v = numText(String.valueOf(s).replaceAll("[万亿]", ""));
        if (v == null) return null;
        if (String.valueOf(s).contains("亿")) return v * 1e8;
        if (String.valueOf(s).contains("万")) return v * 1e4;
        return v;
    }

    private static String trimCode(String s) {
        String t = String.valueOf(s == null ? "" : s).replaceAll("\\D", "");
        return t.length() > 6 ? t.substring(t.length() - 6) : t;
    }

    private static String text(String s) {
        return String.valueOf(s == null ? "" : s)
                .replaceAll("<[^>]+>", " ")
                .replace("&nbsp;", " ")
                .replace("&amp;", "&")
                .replace("&quot;", "\"")
                .replaceAll("\\s+", " ")
                .trim();
    }

    private static String join(String a, String b) {
        if (a == null || a.isEmpty()) return b == null ? "" : b;
        if (b == null || b.isEmpty()) return a;
        return a + "；" + b;
    }

    private static void addWarn(StringBuilder sb, String s) {
        if (sb.length() > 0) sb.append("；");
        sb.append(s);
    }

    private static String latestDay() {
        java.util.Calendar c = java.util.Calendar.getInstance();
        while (c.get(java.util.Calendar.DAY_OF_WEEK) == java.util.Calendar.SATURDAY
                || c.get(java.util.Calendar.DAY_OF_WEEK) == java.util.Calendar.SUNDAY) {
            c.add(java.util.Calendar.DAY_OF_MONTH, -1);
        }
        return String.format(java.util.Locale.US, "%04d-%02d-%02d",
                c.get(java.util.Calendar.YEAR),
                c.get(java.util.Calendar.MONTH) + 1,
                c.get(java.util.Calendar.DAY_OF_MONTH));
    }
}
