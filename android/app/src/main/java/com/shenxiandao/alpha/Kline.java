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
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;

/**
 * 历史日 K：回测、因子、数一数二、量比全都吃这一份数据。
 *
 * 数据源跟桌面版一致：腾讯 ifzq（前复权）为主，新浪（不复权）兜底。
 * 东财 push2his 不在这里用 —— 它按 TLS 指纹拒连，桌面版也绕不过去。
 * 缓存按代码一天一份，落在 files/kline/{code}.json。
 */
final class Kline {

    private final File dir;
    private final ExecutorService pool = Executors.newFixedThreadPool(4);

    Kline(File filesDir) {
        dir = new File(filesDir, "kline");
        if (!dir.exists()) dir.mkdirs();
    }

    File dir() {
        return dir;
    }

    static String today() {
        return new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date());
    }

    static String txCode(String code) {
        String c = String.valueOf(code).replaceAll("\\D", "");
        if (c.length() > 6) c = c.substring(c.length() - 6);
        if (c.matches("^[69].*") || c.matches("^5.*")) return "sh" + c;
        if (c.matches("^[48].*")) return "bj" + c;
        return "sz" + c;
    }

    /** 一只票：先看今天的缓存，没有就拉，拉到就写缓存。 */
    JSONArray one(String code, int days) {
        JSONArray cached = readCache(code, days);
        if (cached != null) return cached;

        JSONArray bars = fromTencent(code, days);
        if (bars.length() == 0) bars = fromSina(code, days);
        if (bars.length() > 0) writeCache(code, bars);
        return bars;
    }

    /** 批量：4 路并发，跟桌面版一样（再高会被腾讯 WAF 拦）。 */
    JSONObject batch(List<String> codes, int days) {
        JSONObject out = new JSONObject();
        List<Future<?>> jobs = new ArrayList<>();
        for (final String code : codes) {
            jobs.add(pool.submit(() -> {
                JSONArray bars = new JSONArray();
                try {
                    bars = one(code, days);
                } catch (Exception e) {
                    Logx.w("kline " + code + " " + e);
                }
                synchronized (out) {
                    try {
                        out.put(code, bars);
                    } catch (Exception ignored) { }
                }
            }));
        }
        for (Future<?> f : jobs) {
            try {
                f.get();
            } catch (Exception ignored) { }
        }
        return out;
    }

    private JSONArray readCache(String code, int days) {
        File f = new File(dir, code + ".json");
        if (!f.exists()) return null;
        try {
            JSONObject o = new JSONObject(readFile(f));
            if (!today().equals(o.optString("at"))) return null;
            JSONArray bars = o.optJSONArray("bars");
            if (bars == null || bars.length() < Math.min(days, 30)) return null;
            /* 缓存里可能存了比这次要的多得多的天数，统一只回最近 N 根 */
            int from = Math.max(0, bars.length() - days);
            JSONArray cut = new JSONArray();
            for (int i = from; i < bars.length(); i++) cut.put(bars.get(i));
            return cut;
        } catch (Exception e) {
            return null;
        }
    }

    private void writeCache(String code, JSONArray bars) {
        try {
            JSONObject o = new JSONObject();
            o.put("code", code);
            o.put("at", today());
            o.put("bars", bars);
            File f = new File(dir, code + ".json");
            FileOutputStream fo = new FileOutputStream(f);
            try {
                fo.write(o.toString().getBytes(StandardCharsets.UTF_8));
            } finally {
                fo.close();
            }
        } catch (Exception e) {
            /* 缓存失败不影响返回 */
        }
    }

    private JSONArray fromTencent(String code, int days) {
        JSONArray out = new JSONArray();
        try {
            String tx = txCode(code);
            String url = "https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param="
                    + tx + ",day,,," + Math.min(1000, days) + ",qfq";
            Http.R r = Http.get(url, Http.h("Referer", "https://gu.qq.com/"), 15000);
            JSONObject j = new JSONObject(r.text());
            JSONObject d = j.optJSONObject("data");
            JSONObject item = d == null ? null : d.optJSONObject(tx);
            JSONArray raw = null;
            if (item != null) {
                raw = item.optJSONArray("qfqday");
                if (raw == null) raw = item.optJSONArray("day");
            }
            if (raw == null) return out;
            for (int i = 0; i < raw.length(); i++) {
                JSONArray a = raw.optJSONArray(i);
                if (a == null || a.length() < 6) continue;
                double close = num(a.optString(2));
                if (a.optString(0).isEmpty() || !(close > 0)) continue;
                JSONArray b = new JSONArray();
                b.put(a.optString(0));
                b.put(num(a.optString(1)));
                b.put(close);
                b.put(num(a.optString(3)));
                b.put(num(a.optString(4)));
                b.put(num(a.optString(5)));
                out.put(b);
            }
        } catch (Exception e) {
            Logx.w("tencent kline " + code + " " + e);
        }
        return out;
    }

    private JSONArray fromSina(String code, int days) {
        JSONArray out = new JSONArray();
        try {
            String sym = txCode(code);
            String url = "https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/"
                    + "CN_MarketData.getKLineData?symbol=" + sym
                    + "&scale=240&ma=no&datalen=" + Math.min(1000, days);
            Http.R r = Http.get(url, Http.h("Referer", "https://finance.sina.com.cn/"), 15000);
            String txt = r.text().trim();
            if (!txt.startsWith("[")) return out;
            JSONArray arr = new JSONArray(txt);
            for (int i = 0; i < arr.length(); i++) {
                JSONObject o = arr.optJSONObject(i);
                if (o == null) continue;
                double close = num(o.optString("close"));
                if (!(close > 0)) continue;
                JSONArray b = new JSONArray();
                b.put(o.optString("day"));
                b.put(num(o.optString("open")));
                b.put(close);
                b.put(num(o.optString("high")));
                b.put(num(o.optString("low")));
                /* 新浪给股数，统一换成手 */
                b.put(Math.round(num(o.optString("volume")) / 100));
                out.put(b);
            }
        } catch (Exception e) {
            Logx.w("sina kline " + code + " " + e);
        }
        return out;
    }

    /* ---------------- 5 日均量（量比的底座） ---------------- */

    JSONObject vol5Map() {
        JSONObject map = new JSONObject();
        File[] files = dir.listFiles((d, n) -> n.matches("^\\d{6}\\.json$"));
        if (files == null) return map;
        String today = today().replace("-", "");
        for (File f : files) {
            try {
                String code = f.getName().substring(0, 6);
                JSONObject o = new JSONObject(readFile(f));
                JSONArray bars = o.optJSONArray("bars");
                if (bars == null) continue;
                /* 今天那根是半截的，不能进「过去 5 日」 */
                List<Double> hist = new ArrayList<>();
                for (int i = 0; i < bars.length(); i++) {
                    JSONArray b = bars.optJSONArray(i);
                    if (b == null) continue;
                    String d = b.optString(0).replace("-", "");
                    if (d.compareTo(today) < 0) hist.add(b.optDouble(5, 0));
                }
                if (hist.size() < 6) continue;
                List<Double> v = hist.subList(hist.size() - 6, hist.size());
                boolean bad = false;
                for (double x : v) if (!(x > 0)) bad = true;
                if (bad) continue;
                double sumA = v.get(0) + v.get(1) + v.get(2) + v.get(3) + v.get(4);
                double sumB = v.get(1) + v.get(2) + v.get(3) + v.get(4) + v.get(5);
                JSONArray t = new JSONArray();
                t.put(Math.round(sumA));
                t.put(Math.round(sumB));
                t.put(Math.round(v.get(5)));
                map.put(code, t);
            } catch (Exception ignored) { }
        }
        return map;
    }

    private static String readFile(File f) throws IOException {
        FileInputStream in = new FileInputStream(f);
        try {
            byte[] buf = new byte[(int) Math.max(1024, f.length())];
            int off = 0;
            int n;
            while (off < buf.length && (n = in.read(buf, off, buf.length - off)) > 0) off += n;
            return new String(buf, 0, off, StandardCharsets.UTF_8);
        } finally {
            in.close();
        }
    }

    private static double num(String s) {
        try {
            return Double.parseDouble(String.valueOf(s).trim());
        } catch (Exception e) {
            return 0;
        }
    }
}
