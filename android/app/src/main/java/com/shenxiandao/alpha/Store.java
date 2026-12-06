/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
package com.shenxiandao.alpha;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * 本机配置：对应桌面版的 data/secrets.json 与 data/store.json。
 * 手机上没有「配置目录」这个概念，就放应用私有目录（files/data）。
 */
final class Store {

    private final File dir;

    Store(File filesDir) {
        this.dir = new File(filesDir, "data");
        if (!dir.exists()) dir.mkdirs();
    }

    File file(String name) {
        return new File(dir, name);
    }

    synchronized String read(String name) {
        File f = file(name);
        if (!f.exists()) return "{}";
        try {
            FileInputStream in = new FileInputStream(f);
            try {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
                String s = new String(bos.toByteArray(), StandardCharsets.UTF_8).trim();
                return s.isEmpty() ? "{}" : s;
            } finally {
                in.close();
            }
        } catch (IOException e) {
            return "{}";
        }
    }

    synchronized void write(String name, String json) throws IOException {
        File f = file(name);
        File tmp = new File(dir, name + ".tmp");
        FileOutputStream out = new FileOutputStream(tmp);
        try {
            out.write(json.getBytes(StandardCharsets.UTF_8));
            out.flush();
            out.getFD().sync();
        } finally {
            out.close();
        }
        if (f.exists() && !f.delete()) {
            /* 删不掉就直接覆盖写，别把保存整个搞失败 */
            FileOutputStream o2 = new FileOutputStream(f);
            try {
                o2.write(json.getBytes(StandardCharsets.UTF_8));
            } finally {
                o2.close();
            }
            tmp.delete();
            return;
        }
        if (!tmp.renameTo(f)) {
            FileOutputStream o2 = new FileOutputStream(f);
            try {
                o2.write(json.getBytes(StandardCharsets.UTF_8));
            } finally {
                o2.close();
            }
            tmp.delete();
        }
    }
}
