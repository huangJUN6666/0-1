package com.shenxiandao.alpha;

import android.content.res.AssetManager;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * assets/www 下的静态资源。
 *
 * 页面就一份（跟 exe 用的是同一份 index.html），所以这里只负责原样吐字节，
 * 不做任何改写 —— 改页面只改根目录那一份，再跑 tools/android-assets.js 同步过来。
 */
final class Assets {

    /* 小文件缓存：index.html 700KB、data.js 60KB，每次刷新都从 APK 里读一遍太浪费。
     * 视频不缓存（2.3MB，而且是 Range 分段读的，缓存整块只会白占内存）。 */
    private static final int CACHE_MAX_BYTES = 512 * 1024;
    private static final int CACHE_MAX_ITEMS = 12;

    private final AssetManager am;
    private final LinkedHashMap<String, byte[]> cache =
            new LinkedHashMap<String, byte[]>(16, 0.75f, true) {
                @Override
                protected boolean removeEldestEntry(Map.Entry<String, byte[]> eldest) {
                    return size() > CACHE_MAX_ITEMS;
                }
            };

    Assets(AssetManager am) {
        this.am = am;
    }

    synchronized byte[] read(String path) throws IOException {
        byte[] hit = cache.get(path);
        if (hit != null) return hit;

        InputStream in = am.open("www/" + path);
        try {
            ByteArrayOutputStream bos = new ByteArrayOutputStream(Math.max(8192, in.available()));
            byte[] buf = new byte[16384];
            int n;
            while ((n = in.read(buf)) > 0) bos.write(buf, 0, n);
            byte[] out = bos.toByteArray();
            if (out.length <= CACHE_MAX_BYTES) cache.put(path, out);
            return out;
        } finally {
            try { in.close(); } catch (IOException ignored) { }
        }
    }

    /** 读一段（视频 Range 用）。返回实际读到的字节，读不到返回空数组。 */
    byte[] readRange(String path, long start, int len) throws IOException {
        InputStream in = am.open("www/" + path);
        try {
            long skip = start;
            while (skip > 0) {
                long s = in.skip(skip);
                if (s <= 0) return new byte[0];
                skip -= s;
            }
            byte[] buf = new byte[len];
            int off = 0;
            while (off < len) {
                int n = in.read(buf, off, len - off);
                if (n <= 0) break;
                off += n;
            }
            if (off == len) return buf;
            byte[] cut = new byte[off];
            System.arraycopy(buf, 0, cut, 0, off);
            return cut;
        } finally {
            try { in.close(); } catch (IOException ignored) { }
        }
    }

    /** 文件长度。优先 openFd —— 未压缩的 asset（mp4 / jpg / png 默认不压缩）能拿到精确长度，
     *  压缩过的只能退回 available()，那种文件本来也不走 Range。 */
    long size(String path) {
        try {
            android.content.res.AssetFileDescriptor fd = am.openFd("www/" + path);
            try {
                return fd.getLength();
            } finally {
                fd.close();
            }
        } catch (IOException ignored) {
            /* 落到下面 */
        }
        try {
            InputStream in = am.open("www/" + path);
            try {
                return in.available();
            } finally {
                in.close();
            }
        } catch (IOException e) {
            return -1;
        }
    }

    boolean exists(String path) {
        try {
            InputStream in = am.open("www/" + path);
            in.close();
            return true;
        } catch (IOException e) {
            return false;
        }
    }
}
