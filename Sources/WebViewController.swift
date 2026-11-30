import UIKit
import WebKit

/// Couleur de fond de l'app (identique à Android : #FAF9F5).
let feederBackground = UIColor(red: 0xFA / 255.0, green: 0xF9 / 255.0, blue: 0xF5 / 255.0, alpha: 1)

/// Affiche les pages de l'app (dossier « www » embarqué) et relie le JavaScript au Bluetooth natif.
/// Les pages sont servies à l'adresse feeder://app/… (et non file://) pour que le stockage local
/// (code mémorisé, jeton, réglages) et le chargement du firmware embarqué fonctionnent comme sur Android.
final class WebViewController: UIViewController, WKNavigationDelegate {
    private var web: WKWebView!
    private let ble = BleBridge()

    override func loadView() {
        let root = UIView()
        root.backgroundColor = feederBackground
        view = root
    }

    override func viewDidLoad() {
        super.viewDidLoad()

        let contents = WKUserContentController()
        contents.add(WeakScriptHandler(ble), name: "LotusIOS")   // nom attendu par lotus-ble.js

        let config = WKWebViewConfiguration()
        config.userContentController = contents
        config.setURLSchemeHandler(AssetSchemeHandler(), forURLScheme: AssetSchemeHandler.scheme)
        config.websiteDataStore = .default()                      // stockage local persistant

        web = WKWebView(frame: .zero, configuration: config)
        web.isOpaque = false
        web.backgroundColor = feederBackground
        web.scrollView.backgroundColor = feederBackground
        web.scrollView.bounces = false
        web.scrollView.contentInsetAdjustmentBehavior = .never
        web.allowsBackForwardNavigationGestures = false
        web.navigationDelegate = self
        web.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(web)

        // Comme sur Android : la page s'arrête aux zones sûres (encoche, barre d'accueil).
        let safe = view.safeAreaLayoutGuide
        NSLayoutConstraint.activate([
            web.topAnchor.constraint(equalTo: safe.topAnchor),
            web.bottomAnchor.constraint(equalTo: safe.bottomAnchor),
            web.leadingAnchor.constraint(equalTo: safe.leadingAnchor),
            web.trailingAnchor.constraint(equalTo: safe.trailingAnchor),
        ])

        ble.webView = web
        ble.host = self
        loadApp()
    }

    private func loadApp() {
        if let url = URL(string: "\(AssetSchemeHandler.scheme)://app/index.html") {
            web.load(URLRequest(url: url))
        }
    }

    override var preferredStatusBarStyle: UIStatusBarStyle { .darkContent }

    // MARK: - Navigation

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url, let scheme = url.scheme?.lowercased() else {
            decisionHandler(.cancel)
            return
        }
        if scheme == AssetSchemeHandler.scheme || scheme == "about" || scheme == "blob" || scheme == "data" {
            decisionHandler(.allow)
            return
        }
        // Lien externe (site, e-mail, téléphone) : ouvert hors de l'app.
        decisionHandler(.cancel)
        if UIApplication.shared.canOpenURL(url) {
            UIApplication.shared.open(url)
        }
    }

    /// iOS peut arrêter le moteur web quand l'app est en arrière-plan : on recharge proprement.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        ble.reset()
        loadApp()
    }
}

/// Évite que WKUserContentController retienne le pont Bluetooth (cycle mémoire).
final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
    private weak var target: WKScriptMessageHandler?

    init(_ target: WKScriptMessageHandler) {
        self.target = target
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}
