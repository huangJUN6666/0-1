/* ============================================================
 * 0-1 · 量化辅助看盘工具
 * 作者：神仙道        联系：QQ / 微信 1974147300
 * 这套代码从策略到界面都是一点点磨出来的，可以读、可以学，
 * 转售或换皮之前请先跟作者打个招呼。
 * 原创标记：SXD-1974147300
 * ============================================================ */
import SwiftUI
import Combine
import UIKit
import WebKit

/*
 壳：本地服务 + WKWebView。
 服务只绑 127.0.0.1，端口由系统随机分配，起完把 URL 交给 WebView。
 不走 file:// 是因为 localStorage 的 origin 会变成 opaque，用户配置每次重开都丢。
*/

@main
struct AlphaApp: App {
    @StateObject private var boot = Boot()

    var body: some Scene {
        WindowGroup {
            RootView(boot: boot)
                .preferredColorScheme(.dark)
                .onAppear { boot.start() }
        }
    }
}

final class Boot: ObservableObject {
    @Published var url: URL? = nil
    @Published var error: String? = nil
    private var server: LocalServer? = nil

    func start() {
        if server != nil || url != nil { return }
        DispatchQueue.global(qos: .userInitiated).async {
            let assets = Assets()
            guard assets.ready else {
                DispatchQueue.main.async {
                    self.error = "包里没有 www/index.html，先跑 node ios/scripts/sync-assets.js"
                }
                return
            }
            let store = Store()
            let api = ApiProxy(store: store, kline: KLine())
            let s = LocalServer(assets: assets, api: api)
            do {
                try s.start()
                DispatchQueue.main.async {
                    self.server = s
                    self.url = URL(string: s.baseURL + "/")
                }
            } catch {
                DispatchQueue.main.async {
                    self.error = "本地服务起不来：\(error.localizedDescription)"
                }
            }
        }
    }
}

struct RootView: View {
    @ObservedObject var boot: Boot

    var body: some View {
        ZStack {
            Color(red: 0.05, green: 0.07, blue: 0.10).ignoresSafeArea()
            if let u = boot.url {
                // 不忽略安全区，刘海和底部横条留给系统
                WebPanel(url: u)
            } else if let e = boot.error {
                VStack(spacing: 10) {
                    Text("启动失败").font(.system(size: 17, weight: .semibold))
                    Text(e).font(.system(size: 13)).multilineTextAlignment(.center)
                        .foregroundColor(.secondary)
                }
                .padding(24)
            } else {
                VStack(spacing: 12) {
                    ProgressView()
                    Text("正在启动本地服务…").font(.system(size: 13))
                        .foregroundColor(.secondary)
                }
            }
        }
    }
}

struct WebPanel: UIViewRepresentable {
    let url: URL

    func makeUIView(context: Context) -> WKWebView {
        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        // 页面靠 UA 判断是不是在壳里跑，跟安卓的 AlphaAndroid 一个用法
        cfg.applicationNameForUserAgent = "AlphaIOS/1.0"

        let wv = WKWebView(frame: .zero, configuration: cfg)
        wv.navigationDelegate = context.coordinator
        wv.uiDelegate = context.coordinator
        wv.allowsBackForwardNavigationGestures = false
        wv.scrollView.bounces = false
        wv.scrollView.contentInsetAdjustmentBehavior = .never
        wv.backgroundColor = UIColor(red: 0.05, green: 0.07, blue: 0.10, alpha: 1)
        wv.isOpaque = false
        wv.load(URLRequest(url: url))
        context.coordinator.attach(wv)
        return wv
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    func makeCoordinator() -> Coordinator { Coordinator() }

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, UIGestureRecognizerDelegate {
        private weak var web: WKWebView?

        func attach(_ wv: WKWebView) {
            web = wv
            // 没有实体返回键，左边缘右滑触发页面的 appBack()
            let edge = UIScreenEdgePanGestureRecognizer(target: self, action: #selector(onEdge(_:)))
            edge.edges = .left
            edge.delegate = self
            wv.addGestureRecognizer(edge)
        }

        @objc private func onEdge(_ g: UIScreenEdgePanGestureRecognizer) {
            if g.state == .ended { goBack() }
        }

        func goBack() {
            web?.evaluateJavaScript("(function(){try{return appBack?appBack():false}catch(e){return false}})()",
                                    completionHandler: nil)
        }

        func gestureRecognizer(_ g: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool {
            return true
        }

        // 站内放行，外链交给 Safari
        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                     decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
            guard let u = action.request.url else {
                decisionHandler(.allow)
                return
            }
            let internalHost = (u.host == "127.0.0.1" || u.host == "localhost")
            if action.navigationType == .linkActivated && !internalHost {
                UIApplication.shared.open(u, options: [:], completionHandler: nil)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }

        func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                     for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
            if let u = action.request.url, let h = u.host, h != "127.0.0.1" {
                UIApplication.shared.open(u, options: [:], completionHandler: nil)
            }
            return nil
        }

        // 加载失败时把 NSError 的 domain/code 画出来，白屏时至少知道卡在哪
        // -1022 ATS、-1004 端口没起、-1100 资源缺失
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!,
                     withError error: Error) {
            showLoadError(webView, error)
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            showLoadError(webView, error)
        }

        private func showLoadError(_ webView: WKWebView, _ error: Error) {
            let ns = error as NSError
            let hint: String
            switch ns.code {
            case -1022:
                hint = "ATS 拦了明文 HTTP，Info.plist 里要有 NSAllowsArbitraryLoads / NSAllowsLocalNetworking"
            case -1004:
                hint = "连不上本地端口，服务没起来或者已经退出，重启试试"
            case 404, -1100:
                hint = "服务在，但读不到 www/index.html，构建前忘了同步资源"
            default:
                hint = "把下面这行连同机型、iOS 版本一起发出来"
            }
            let html = """
            <meta name="viewport" content="width=device-width, initial-scale=1">
            <body style="background:#0e141f;color:#e6edf7;font:15px -apple-system;padding:24px;line-height:1.7">
            <h3 style="margin:0 0 10px">页面没能加载</h3>
            <p style="color:#ff8b7a;font-family:ui-monospace,monospace">\(ns.domain) \(ns.code)</p>
            <p>\(ns.localizedDescription)</p>
            <p style="color:#8fa3bf;font-size:13px">\(hint)</p>
            </body>
            """
            webView.loadHTMLString(html, baseURL: nil)
        }
    }
}
