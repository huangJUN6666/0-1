/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
package com.shenxiandao.alpha;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.ConsoleMessage;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import android.widget.Toast;

/**
 * 一个壳：起本地服务 → WebView 打开 http://127.0.0.1:端口/。
 *
 * 刻意不做原生 UI —— 页面是同一份，桌面和手机看到的应该是同一套东西，
 * 否则改一个功能要改两遍，两边迟早对不上。
 */
public class MainActivity extends Activity {

    private WebView web;
    private LocalServer server;
    private FrameLayout root;
    private LinearLayout splash;
    private long lastBackAt;
    /* 后台线程回来时 Activity 可能已经销毁（配置变更 / 系统回收），
     * 这时候 web 已经被置空，直接 loadUrl 会 NPE 崩掉 —— 上一版就这么崩过。 */
    private volatile boolean alive = true;

    @SuppressLint("SetJavaScriptEnabled")
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        /* 不复用连接：东财 push2 在 HTTP/2 上会偶发提前 RST，
         * 连接池复用同一条连接时第二发必挂，关掉复用最省心（都是小请求，代价可以忽略）。 */
        System.setProperty("http.keepAlive", "false");

        /* 深色状态栏，页面本身是 #070a10 */
        Window w = getWindow();
        w.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS);
        w.setStatusBarColor(Color.parseColor("#070a10"));
        w.setNavigationBarColor(Color.parseColor("#070a10"));
        if (Build.VERSION.SDK_INT >= 21) {
            w.setNavigationBarDividerColor(Color.parseColor("#070a10"));
        }

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.parseColor("#070a10"));

        web = new WebView(this);
        web.setBackgroundColor(Color.parseColor("#070a10"));
        web.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        root.addView(web);

        splash = buildSplash();
        root.addView(splash);

        setContentView(root);

        /* targetSdk 35 起，Android 15 会强制「边到边」：窗口不再自动躲开系统栏，
         * 内容直接画到状态栏和手势条底下 —— 实测时钟压在左上角 logo 上、
         * 底部手势条把页面底栏第二行切掉一半。
         *
         * 这里不跟系统较劲，只把系统栏占的高度让出来：给根容器加内边距，
         * 页面拿到的 100dvh 就等于「真正能看见」的那块区域。
         * 系统栏那一条露出的是窗口底色（跟页面同一个 #070a10），看不出接缝。 */
        root.setOnApplyWindowInsetsListener((v, insets) -> {
            v.setPadding(0, insets.getSystemWindowInsetTop(), 0, insets.getSystemWindowInsetBottom());
            return insets;
        });
        root.requestApplyInsets();

        WebSettings s = web.getSettings();
        /* 只有 debuggable 包才开远程调试：装到手机上给用户用时是关的 */
        if ((getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true);
        }
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setJavaScriptCanOpenWindowsAutomatically(true);
        s.setSupportMultipleWindows(false);
        s.setLoadWithOverviewMode(false);
        s.setUseWideViewPort(true);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setMediaPlaybackRequiresUserGesture(false);   /* 片头要自动播 */
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        if (Build.VERSION.SDK_INT >= 21) {
            s.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        }
        s.setUserAgentString(s.getUserAgentString() + " AlphaAndroid/1.0");
        CookieManager.getInstance().setAcceptCookie(true);

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                String host = u.getHost() == null ? "" : u.getHost();
                /* 站内（本地服务）自己处理，站外丢给系统浏览器 —— 新闻链接不能把壳顶掉 */
                if ("127.0.0.1".equals(host) || "localhost".equals(host)) return false;
                try {
                    startActivity(new Intent(Intent.ACTION_VIEW, u));
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "打不开这个链接", Toast.LENGTH_SHORT).show();
                }
                return true;
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                if (splash != null) {
                    splash.animate().alpha(0f).setDuration(180).withEndAction(() -> {
                        if (splash != null) splash.setVisibility(View.GONE);
                    }).start();
                }
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage m) {
                Logx.i("js " + m.message() + " @" + m.lineNumber());
                return true;
            }
        });

        /* 本地服务起在后台线程：ServerSocket 绑定很快，但别赌主线程 */
        new Thread(() -> {
            try {
                Assets assets = new Assets(getAssets());
                ApiProxy api = new ApiProxy(this);
                final LocalServer srv = LocalServer.start(assets, api);
                if (!alive) {           /* 服务起好之前页面就没了，别把服务漏在这儿 */
                    srv.stop();
                    return;
                }
                server = srv;
                final String url = srv.baseUrl() + "/index.html";
                runOnUiThread(() -> {
                    if (!alive || isFinishing() || isDestroyed() || web == null) return;
                    Logx.i("local server " + url);
                    web.loadUrl(url);
                });
            } catch (Exception e) {
                Logx.e("start server failed", e);
                runOnUiThread(() -> {
                    if (!alive || isFinishing() || isDestroyed()) return;
                    if (splash != null) splash.setVisibility(View.GONE);
                    Toast.makeText(MainActivity.this, "本地服务起不来：" + e, Toast.LENGTH_LONG).show();
                });
            }
        }, "local-http-start").start();
    }

    private LinearLayout buildSplash() {
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER);
        box.setBackgroundColor(Color.parseColor("#070a10"));
        box.setLayoutParams(new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        TextView mark = new TextView(this);
        mark.setText("0-1");
        mark.setTextSize(34);
        mark.setTextColor(Color.parseColor("#7aa7ff"));
        mark.setGravity(Gravity.CENTER);
        box.addView(mark);

        TextView tip = new TextView(this);
        tip.setText("正在启动本地数据服务…");
        tip.setTextSize(12.5f);
        tip.setTextColor(Color.parseColor("#93a1b8"));
        tip.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = 14;
        box.addView(tip, lp);

        ProgressBar bar = new ProgressBar(this, null, android.R.attr.progressBarStyleSmall);
        LinearLayout.LayoutParams bp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        bp.topMargin = 18;
        box.addView(bar, bp);

        return box;
    }

    @Override
    public boolean onKeyDown(int keyCode, KeyEvent event) {
        if (keyCode == KeyEvent.KEYCODE_BACK) {
            /* 单页应用没有「上一页」，但页面自己知道现在盖着什么：弹层、二级页。
             * 安卓的系统返回手势（从左往右划）也走这里 —— 手指一划就把整个 App
             * 退掉是不对的，得先问页面一句「这一下你处理得了吗」。
             * 页面说没处理（已经在选股首页、没有弹层），才轮到「再按一次退出」。 */
            final WebView w = web;
            if (w == null) {
                doubleBackExit();
                return true;
            }
            try {
                w.evaluateJavascript(
                    "(function(){try{return !!(window.appBack&&appBack());}catch(e){return false;}})()",
                    value -> { if (!"true".equals(value)) doubleBackExit(); });
            } catch (Exception e) {
                doubleBackExit();
            }
            return true;
        }
        return super.onKeyDown(keyCode, event);
    }

    /** 页面也回不去了：两秒内再按一次才真的退出 */
    private void doubleBackExit() {
        long now = System.currentTimeMillis();
        if (now - lastBackAt < 2000) {
            finish();
        } else {
            lastBackAt = now;
            Toast.makeText(this, "再按一次退出", Toast.LENGTH_SHORT).show();
        }
    }

    /** 页面里的 /api/quit（桌面版用来关窗口）在这里就是退出 App */
    void quitApp() {
        runOnUiThread(this::finish);
    }

    @Override
    protected void onDestroy() {
        alive = false;
        if (server != null) {
            server.stop();
            server = null;
        }
        if (web != null) {
            web.stopLoading();
            root.removeView(web);
            web.destroy();
            web = null;
        }
        super.onDestroy();
    }
}
