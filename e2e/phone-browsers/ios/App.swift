// An app that shows a page the way apps show links: in the system's own browser window, or in a web view of its own.
//   -mode safariview | web | web-grant | web-deny | web-open (hands every address that is not http to the phone)   -url <address>
//   -real 1: the phone's own microphone instead of the test microphone a simulator puts in its place
import SafariServices
import UIKit
import WebKit

final class WebController: UIViewController, WKUIDelegate, WKNavigationDelegate {
    let mode: String
    let url: URL
    init(mode: String, url: URL) { self.mode = mode; self.url = url; super.init(nibName: nil, bundle: nil) }
    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        let settings = WKWebViewConfiguration()
        settings.allowsInlineMediaPlayback = true
        if UserDefaults.standard.bool(forKey: "real") { settings.preferences.setValue(false, forKey: "mockCaptureDevicesEnabled") }
        let web = WKWebView(frame: view.bounds, configuration: settings)
        web.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        // "web" is an app that does nothing about it.
        if mode == "web-grant" || mode == "web-deny" { web.uiDelegate = self }
        if mode == "web-open" { web.navigationDelegate = self }
        view.addSubview(web)
        web.load(URLRequest(url: url))
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin, initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType, decisionHandler: @escaping (WKPermissionDecision) -> Void) {
        decisionHandler(mode == "web-grant" ? .grant : .deny)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = action.request.url, !["http", "https", "about"].contains(url.scheme ?? "") else { return decisionHandler(.allow) }
        decisionHandler(.cancel)
        UIApplication.shared.open(url)
    }
}

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let mode = UserDefaults.standard.string(forKey: "mode") ?? "web"
        let url = URL(string: UserDefaults.standard.string(forKey: "url") ?? "about:blank")!
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = UIViewController()
        window.rootViewController?.view.backgroundColor = .darkGray
        window.makeKeyAndVisible()
        self.window = window
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
            let shown: UIViewController = mode == "safariview" ? SFSafariViewController(url: url) : WebController(mode: mode, url: url)
            shown.modalPresentationStyle = .fullScreen
            window.rootViewController?.present(shown, animated: false)
        }
        return true
    }
}
