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
import android.content.ClipData;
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
import android.webkit.ValueCallback;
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
    /* 页面 <input type="file"> 的回调：系统文件选择器返回后要把结果交回去，
     * 不交的话 WebView 会一直挂在那次选择上，后面再点都没反应。 */
    private ValueCallback<Uri[]> filePathCallback;
    private static final int REQ_FILE_CHOOSER = 1001;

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
        /* 文件选择器（系统 DocumentsUI）交回来的是 content:// Uri，WebView 要读它就得允许
         * content 访问；页面仍然只加载本地 127.0.0.1，不会被外站利用。 */
        s.setAllowContentAccess(true);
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

            /* 页面里点「选择文件」（<input type="file">）走这里。
             * WebView 默认不处理文件选择 —— 不接这一步，点了就是「没反应」。
             * 这里调系统文件选择器（Storage Access Framework，ACTION_OPEN_DOCUMENT）：
             * 界面和微信「从手机选择文件」是同一个（最近文件 / 下载 / 文档 / 手机存储），
             * 走系统授权，不需要申请任何存储权限，Android 8~15 都通用。
             * 参照 GitHub 上 faisalvv/FileUploader 的 onShowFileChooser 写法，
             * 改成 SAF 单一路径（不用老的 GET_CONTENT，也省掉相机/相册分支）。 */
            @Override
            public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                             FileChooserParams params) {
                if (filePathCallback != null) {
                    filePathCallback.onReceiveValue(null);
                    filePathCallback = null;
                }
                filePathCallback = callback;
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                    intent.addCategory(Intent.CATEGORY_OPENABLE);
                    /* 类型不过滤：.py 在不少机型上 MIME 认不出来，按类型滤反而选不到；
                     * 页面自己会按扩展名 / 内容判断文件类型。 */
                    intent.setType("*/*");
                    if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
                        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                    }
                    startActivityForResult(intent, REQ_FILE_CHOOSER);
                    return true;
                } catch (Exception e) {
                    /* 个别定制 ROM 没有 DocumentsUI：退回老式 GET_CONTENT */
                    try {
                        Intent fallback = new Intent(Intent.ACTION_GET_CONTENT);
                        fallback.addCategory(Intent.CATEGORY_OPENABLE);
                        fallback.setType("*/*");
                        startActivityForResult(Intent.createChooser(fallback, "选择策略文件"), REQ_FILE_CHOOSER);
                        return true;
                    } catch (Exception e2) {
                        filePathCallback = null;
                        Toast.makeText(MainActivity.this, "打不开文件选择器", Toast.LENGTH_SHORT).show();
                        return false;
                    }
                }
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

    /* 系统文件选择器选完回到这里：把选中的 Uri 交回给页面的 <input type="file">。
     * 取消 / 没选任何文件也要回 null —— 不回的话 WebView 会一直等着这次选择。 */
    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_FILE_CHOOSER) {
            if (filePathCallback != null) {
                Uri[] result = null;
                if (resultCode == RESULT_OK && data != null) {
                    ClipData clip = data.getClipData();
                    if (clip != null && clip.getItemCount() > 0) {
                        result = new Uri[clip.getItemCount()];
                        for (int i = 0; i < clip.getItemCount(); i++) {
                            result[i] = clip.getItemAt(i).getUri();
                        }
                    } else if (data.getData() != null) {
                        result = new Uri[]{ data.getData() };
                    }
                }
                filePathCallback.onReceiveValue(result);
                filePathCallback = null;
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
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
        if (filePathCallback != null) {
            try { filePathCallback.onReceiveValue(null); } catch (Exception e) { /* 忽略 */ }
            filePathCallback = null;
        }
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
