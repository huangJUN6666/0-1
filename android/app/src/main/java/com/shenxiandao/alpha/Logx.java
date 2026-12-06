package com.shenxiandao.alpha;

import android.util.Log;

final class Logx {
    private static final String TAG = "0-1";

    static void i(String m) {
        Log.i(TAG, m);
    }

    static void w(String m) {
        Log.w(TAG, m);
    }

    static void e(String m, Throwable t) {
        Log.e(TAG, m, t);
    }
}
