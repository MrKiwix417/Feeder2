import CoreBluetooth
import UIKit
import WebKit

/// Pont Bluetooth iPhone : même contrat que le pont Android de FEEDER APP.
///
/// JavaScript → natif : window.webkit.messageHandlers.LotusIOS.postMessage({ m, id, arg })
///   m = "pick" | "connect" (arg = identifiant) | "disconnect" | "startNotifications" | "write" (arg = trame en hexadécimal)
/// Natif → JavaScript :
///   window.__lotusAndroid.resolve(id, ok, valeur)   réponse à chaque appel
///   window.__lotusAndroid.onData(hex)               notification reçue du distributeur
///   window.__lotusAndroid.onDisconnected()          liaison perdue
///
/// Service FFE0 · écriture FFE1 (avec accusé) · notifications FFE2. Une seule écriture à la fois.
final class BleBridge: NSObject, WKScriptMessageHandler, CBCentralManagerDelegate, CBPeripheralDelegate {
    static let serviceUUID = CBUUID(string: "FFE0")
    static let writeUUID   = CBUUID(string: "FFE1")
    static let notifyUUID  = CBUUID(string: "FFE2")

    private static let pickScanSeconds: TimeInterval = 30
    private static let connectSeconds: TimeInterval  = 15
    private static let writeSeconds: TimeInterval    = 6
    private static let notifySeconds: TimeInterval   = 8
    private static let stateWaitSeconds: TimeInterval = 5

    weak var webView: WKWebView?
    weak var host: UIViewController?

    private var central: CBCentralManager?
    private var stateWaiters: [(CBManagerState) -> Void] = []

    // Recherche (choix du distributeur)
    private var pickId: String?
    private var picker: DevicePickerController?
    private var pickTimer: Timer?
    private var discovered: [UUID: CBPeripheral] = [:]

    // Liaison
    private var peripheral: CBPeripheral?
    private var writeChar: CBCharacteristic?
    private var notifyChar: CBCharacteristic?
    private var linkUp = false
    private var userDisconnect = false
    private var connectId: String?
    private var connectTimer: Timer?
    private var scanTarget: UUID?          // distributeur à retrouver par une courte recherche
    private var notifyId: String?
    private var notifyTimer: Timer?
    private var writeId: String?
    private var writeTimer: Timer?
    private var staleWriteAcks = 0         // accusés en retard d'écritures déjà déclarées en échec
    private var disconnectId: String?

    // MARK: - Messages venant du JavaScript

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard let body = message.body as? [String: Any],
              let method = body["m"] as? String,
              let id = body["id"] as? String else { return }
        let arg = body["arg"] as? String ?? ""
        switch method {
        case "pick":               pick(id)
        case "connect":            connect(id, deviceId: arg)
        case "disconnect":         disconnect(id)
        case "startNotifications": startNotifications(id)
        case "write":              write(id, hex: arg)
        default:                   reject(id, "Commande inconnue.")
        }
    }

    /// Page rechargée : tout ce qui était en cours n'a plus de destinataire.
    func reset() {
        closePicker()
        pickId = nil
        pickTimer?.invalidate(); pickTimer = nil
        connectId = nil; notifyId = nil; writeId = nil; disconnectId = nil
        connectTimer?.invalidate(); notifyTimer?.invalidate(); writeTimer?.invalidate()
        scanTarget = nil
        stopScanIfIdle()
        if let c = central, let p = peripheral { userDisconnect = true; c.cancelPeripheralConnection(p) }
        clearLink(reason: nil)
    }

    // MARK: - État du Bluetooth

    private func ensureCentral() -> CBCentralManager {
        if let c = central { return c }
        // Créé au premier besoin : c'est à ce moment qu'iOS demande l'autorisation Bluetooth.
        let c = CBCentralManager(delegate: self, queue: .main,
                                 options: [CBCentralManagerOptionShowPowerAlertKey: false])
        central = c
        return c
    }

    /// Exécute « action » dès que le Bluetooth est prêt, sinon rejette l'appel avec un message clair.
    private func whenReady(_ id: String, _ action: @escaping () -> Void) {
        let c = ensureCentral()
        switch c.state {
        case .poweredOn:
            action()
        case .unknown, .resetting:
            stateWaiters.append { [weak self] state in
                guard let self = self else { return }
                if state == .poweredOn { action() } else { self.reject(id, Self.stateMessage(state)) }
            }
            // Première utilisation : on laisse à l'utilisateur le temps de répondre à la demande d'autorisation.
            let wait: TimeInterval = CBManager.authorization == .notDetermined ? 60 : Self.stateWaitSeconds
            DispatchQueue.main.asyncAfter(deadline: .now() + wait) { [weak self] in
                guard let self = self, let c = self.central else { return }
                self.flushStateWaiters(c.state)
            }
        default:
            reject(id, Self.stateMessage(c.state))
        }
    }

    private func flushStateWaiters(_ state: CBManagerState) {
        let waiters = stateWaiters
        stateWaiters.removeAll()
        waiters.forEach { $0(state) }
    }

    private static func stateMessage(_ state: CBManagerState) -> String {
        switch state {
        case .poweredOff:   return "Bluetooth désactivé : activez-le puis réessayez."
        case .unauthorized: return "Accès au Bluetooth refusé : Réglages → Feeder → activez Bluetooth."
        case .unsupported:  return "Bluetooth Low Energy indisponible sur cet appareil."
        default:            return "Bluetooth indisponible : réessayez dans un instant."
        }
    }

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        if central.state != .unknown && central.state != .resetting {
            flushStateWaiters(central.state)
        }
        guard central.state != .poweredOn else { return }
        // Bluetooth coupé : iOS a fermé les liaisons sans prévenir chaque appareil.
        if pickId != nil { finishPick(nil, message: Self.stateMessage(central.state)) }
        if connectId != nil { failConnect(Self.stateMessage(central.state)); return }
        if peripheral != nil {
            let wasUp = linkUp
            clearLink(reason: "Liaison coupée.")
            if let d = disconnectId { disconnectId = nil; resolve(d, true, "") }
            if wasUp && !userDisconnect { notifyDisconnected() }
        }
    }

    // MARK: - Choix du distributeur

    private func pick(_ id: String) {
        if pickId != nil { reject(id, "Une recherche est déjà en cours."); return }
        whenReady(id) { [weak self] in self?.startPick(id) }
    }

    private func startPick(_ id: String) {
        guard var top = host else { reject(id, "Erreur interne."); return }
        while let presented = top.presentedViewController { top = presented }

        pickId = id
        discovered.removeAll()
        let list = DevicePickerController(style: .insetGrouped)
        list.onSelect = { [weak self] entry in self?.finishPick(entry, message: nil) }
        list.onCancel = { [weak self] in self?.finishPick(nil, message: "Sélection annulée.") }
        list.onRescan = { [weak self] in self?.startPickScan() }
        picker = list

        let nav = UINavigationController(rootViewController: list)
        if #available(iOS 15.0, *), let sheet = nav.sheetPresentationController {
            sheet.detents = [.medium(), .large()]
            sheet.prefersGrabberVisible = true
        }
        nav.presentationController?.delegate = list     // glisser vers le bas = annuler
        top.present(nav, animated: true)
        startPickScan()
    }

    private func startPickScan() {
        guard pickId != nil, let c = central, c.state == .poweredOn else { return }
        picker?.setSearching(true)
        c.scanForPeripherals(withServices: [Self.serviceUUID],
                             options: [CBCentralManagerScanOptionAllowDuplicatesKey: true])
        pickTimer?.invalidate()
        pickTimer = Self.timer(Self.pickScanSeconds) { [weak self] in
            guard let self = self else { return }
            self.pickTimer = nil
            self.stopScanIfIdle()
            self.picker?.setSearching(false)
        }
    }

    private func finishPick(_ entry: DevicePickerController.Entry?, message: String?) {
        guard let id = pickId else { return }
        pickId = nil
        pickTimer?.invalidate()
        pickTimer = nil
        stopScanIfIdle()
        closePicker()
        if let e = entry {
            resolve(id, true, Self.json(["deviceId": e.id.uuidString, "name": e.name]))
        } else {
            reject(id, message ?? "Sélection annulée.")
        }
    }

    private func closePicker() {
        guard let list = picker else { return }
        picker = nil
        list.markFinished()
        if let nav = list.navigationController, nav.presentingViewController != nil {
            nav.dismiss(animated: true)
        }
    }

    func centralManager(_ central: CBCentralManager, didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any], rssi RSSI: NSNumber) {
        discovered[peripheral.identifier] = peripheral

        if let target = scanTarget, peripheral.identifier == target {
            scanTarget = nil
            stopScanIfIdle()
            beginConnect(peripheral)
        }

        if pickId != nil, let list = picker {
            let name = (advertisementData[CBAdvertisementDataLocalNameKey] as? String) ?? peripheral.name ?? "Lotus"
            let value = RSSI.intValue
            list.upsert(id: peripheral.identifier, name: name, rssi: (value == 127 || value == 0) ? nil : value)
        }
    }

    /// Arrête la recherche si plus personne n'en a besoin.
    private func stopScanIfIdle() {
        guard let c = central, c.isScanning else { return }
        let pickNeedsScan = pickId != nil && pickTimer != nil
        if !pickNeedsScan && scanTarget == nil { c.stopScan() }
    }

    // MARK: - Connexion

    private func connect(_ id: String, deviceId: String) {
        whenReady(id) { [weak self] in self?.startConnect(id, deviceId: deviceId) }
    }

    private func startConnect(_ id: String, deviceId: String) {
        guard let c = central else { reject(id, "Bluetooth indisponible."); return }
        guard let uuid = UUID(uuidString: deviceId) else {
            reject(id, "Identifiant Bluetooth invalide : recherchez le distributeur à nouveau.")
            return
        }
        if connectId != nil { failConnect("Connexion remplacée par une nouvelle demande.") }
        if let old = peripheral {            // une seule liaison à la fois
            userDisconnect = true
            c.cancelPeripheralConnection(old)
            clearLink(reason: "Liaison coupée.")
        }

        connectId = id
        userDisconnect = false
        connectTimer?.invalidate()
        connectTimer = Self.timer(Self.connectSeconds) { [weak self] in
            self?.failConnect("Le distributeur ne répond pas (délai de connexion dépassé).")
        }

        if let known = discovered[uuid] ?? c.retrievePeripherals(withIdentifiers: [uuid]).first {
            beginConnect(known)
        } else {
            // Inconnu de ce téléphone pour l'instant : on le cherche pendant le délai de connexion.
            scanTarget = uuid
            c.scanForPeripherals(withServices: [Self.serviceUUID], options: nil)
        }
    }

    private func beginConnect(_ p: CBPeripheral) {
        guard connectId != nil, let c = central else { return }
        peripheral = p
        p.delegate = self
        c.connect(p, options: nil)
    }

    private func failConnect(_ message: String) {
        guard let id = connectId else { return }
        connectId = nil
        connectTimer?.invalidate()
        connectTimer = nil
        if scanTarget != nil { scanTarget = nil; stopScanIfIdle() }
        if let c = central, let p = peripheral {
            userDisconnect = true
            c.cancelPeripheralConnection(p)
        }
        clearLink(reason: "Liaison coupée.")
        reject(id, message)
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard peripheral === self.peripheral, connectId != nil else { return }
        peripheral.discoverServices([Self.serviceUUID])
    }

    func centralManager(_ central: CBCentralManager, didFailToConnect peripheral: CBPeripheral, error: Error?) {
        guard peripheral === self.peripheral else { return }
        failConnect("Impossible d'ouvrir la liaison Bluetooth.")
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard peripheral === self.peripheral, connectId != nil else { return }
        if let e = error {
            failConnect("Découverte des services échouée (\(e.localizedDescription)).")
            return
        }
        guard let service = peripheral.services?.first(where: { $0.uuid == Self.serviceUUID }) else {
            failConnect("Service Lotus (FFE0) introuvable : est-ce bien un distributeur Lotus V7 ?")
            return
        }
        peripheral.discoverCharacteristics([Self.writeUUID, Self.notifyUUID], for: service)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverCharacteristicsFor service: CBService, error: Error?) {
        guard peripheral === self.peripheral, connectId != nil else { return }
        let chars = service.characteristics ?? []
        guard error == nil,
              let w = chars.first(where: { $0.uuid == Self.writeUUID }),
              let n = chars.first(where: { $0.uuid == Self.notifyUUID }) else {
            failConnect("Caractéristiques FFE1/FFE2 introuvables.")
            return
        }
        writeChar = w
        notifyChar = n
        linkUp = true
        staleWriteAcks = 0
        connectTimer?.invalidate()
        connectTimer = nil
        let id = connectId!
        connectId = nil
        // Taille d'un paquet négociée par iOS (+3 octets d'en-tête ATT), comme le « mtu » d'Android.
        let mtu = peripheral.maximumWriteValueLength(for: .withoutResponse) + 3
        resolve(id, true, "{\"mtu\":\(mtu)}")
    }

    func centralManager(_ central: CBCentralManager, didDisconnectPeripheral peripheral: CBPeripheral, error: Error?) {
        guard peripheral === self.peripheral else { return }      // ancienne liaison déjà oubliée
        if connectId != nil {
            failConnect("Liaison coupée pendant la connexion.")
            return
        }
        let wasUp = linkUp
        clearLink(reason: "Liaison coupée.")
        if let d = disconnectId { disconnectId = nil; resolve(d, true, "") }
        if wasUp && !userDisconnect { notifyDisconnected() }
    }

    /// Oublie la liaison et rejette les opérations en attente.
    private func clearLink(reason: String?) {
        peripheral?.delegate = nil
        peripheral = nil
        writeChar = nil
        notifyChar = nil
        linkUp = false
        staleWriteAcks = 0
        if let n = notifyId {
            notifyId = nil
            notifyTimer?.invalidate()
            if let r = reason { reject(n, r) }
        }
        if let w = writeId {
            writeId = nil
            writeTimer?.invalidate()
            if let r = reason { reject(w, r) }
        }
    }

    private func notifyDisconnected() {
        js("window.__lotusAndroid&&window.__lotusAndroid.onDisconnected()")
    }

    // MARK: - Déconnexion

    private func disconnect(_ id: String) {
        guard let c = central, let p = peripheral else { resolve(id, true, ""); return }
        if connectId != nil {
            failConnect("Connexion annulée.")
            resolve(id, true, "")
            return
        }
        if let previous = disconnectId { resolve(previous, true, "") }
        disconnectId = id
        userDisconnect = true
        c.cancelPeripheralConnection(p)
        // Si iOS tarde à confirmer, on considère la liaison fermée (comme Android).
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self] in
            guard let self = self, self.disconnectId == id else { return }
            self.disconnectId = nil
            if self.peripheral === p { self.clearLink(reason: "Liaison coupée.") }
            self.resolve(id, true, "")
        }
    }

    // MARK: - Notifications

    private func startNotifications(_ id: String) {
        guard linkUp, let p = peripheral, let n = notifyChar else {
            reject(id, "Distributeur non connecté.")
            return
        }
        if n.isNotifying { resolve(id, true, ""); return }
        if let previous = notifyId { reject(previous, "Demande remplacée.") }
        notifyId = id
        p.setNotifyValue(true, for: n)
        notifyTimer?.invalidate()
        notifyTimer = Self.timer(Self.notifySeconds) { [weak self] in
            guard let self = self, let pending = self.notifyId else { return }
            self.notifyId = nil
            self.reject(pending, "Activation des notifications impossible.")
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateNotificationStateFor characteristic: CBCharacteristic, error: Error?) {
        guard peripheral === self.peripheral, characteristic.uuid == Self.notifyUUID, let id = notifyId else { return }
        notifyId = nil
        notifyTimer?.invalidate()
        if error != nil || !characteristic.isNotifying {
            reject(id, "Activation des notifications impossible.")
        } else {
            resolve(id, true, "")
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didUpdateValueFor characteristic: CBCharacteristic, error: Error?) {
        guard peripheral === self.peripheral, characteristic.uuid == Self.notifyUUID,
              error == nil, let value = characteristic.value, !value.isEmpty else { return }
        js("window.__lotusAndroid&&window.__lotusAndroid.onData(\"\(Self.hex(value))\")")
    }

    // MARK: - Écriture

    private func write(_ id: String, hex: String) {
        guard linkUp, let p = peripheral, let w = writeChar else {
            reject(id, "Distributeur non connecté.")
            return
        }
        if writeId != nil { reject(id, "Une écriture est déjà en cours."); return }
        guard let data = Self.bytes(fromHex: hex), !data.isEmpty else {
            reject(id, "Trame invalide.")
            return
        }
        writeId = id
        p.writeValue(data, for: w, type: .withResponse)
        writeTimer?.invalidate()
        writeTimer = Self.timer(Self.writeSeconds) { [weak self] in
            guard let self = self, let pending = self.writeId else { return }
            self.writeId = nil
            self.staleWriteAcks += 1      // son accusé, s'il arrive, ne doit pas valider l'écriture suivante
            self.reject(pending, "Écriture sans accusé (délai dépassé).")
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didWriteValueFor characteristic: CBCharacteristic, error: Error?) {
        guard peripheral === self.peripheral, characteristic.uuid == Self.writeUUID else { return }
        if staleWriteAcks > 0 { staleWriteAcks -= 1; return }
        guard let id = writeId else { return }
        writeId = nil
        writeTimer?.invalidate()
        if error != nil {
            reject(id, "Écriture Bluetooth impossible.")
        } else {
            resolve(id, true, "")
        }
    }

    // MARK: - Réponses au JavaScript

    private func resolve(_ id: String, _ ok: Bool, _ value: String) {
        js("window.__lotusAndroid&&window.__lotusAndroid.resolve(\(Self.quote(id)),\(ok ? "true" : "false"),\(Self.quote(value)))")
    }

    private func reject(_ id: String, _ message: String) {
        resolve(id, false, message)
    }

    private func js(_ script: String) {
        webView?.evaluateJavaScript(script, completionHandler: nil)
    }

    // MARK: - Outils

    /// Minuterie qui tourne aussi pendant que l'utilisateur fait défiler une liste.
    private static func timer(_ seconds: TimeInterval, _ block: @escaping () -> Void) -> Timer {
        let t = Timer(timeInterval: seconds, repeats: false) { _ in block() }
        RunLoop.main.add(t, forMode: .common)
        return t
    }

    /// Chaîne JavaScript correctement échappée (comme JSONObject.quote sur Android).
    private static func quote(_ s: String) -> String {
        if let data = try? JSONSerialization.data(withJSONObject: [s], options: []),
           let text = String(data: data, encoding: .utf8), text.count >= 2 {
            return String(text.dropFirst().dropLast())
        }
        return "\"\""
    }

    private static func json(_ dict: [String: String]) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
              let text = String(data: data, encoding: .utf8) else { return "{}" }
        return text
    }

    private static let hexDigits = Array("0123456789abcdef".utf8)

    private static func hex(_ data: Data) -> String {
        var out = [UInt8]()
        out.reserveCapacity(data.count * 2)
        for b in data {
            out.append(hexDigits[Int(b >> 4)])
            out.append(hexDigits[Int(b & 0x0F)])
        }
        return String(decoding: out, as: UTF8.self)
    }

    private static func bytes(fromHex hex: String) -> Data? {
        let chars = Array(hex.utf8)
        guard chars.count % 2 == 0 else { return nil }
        var data = Data(capacity: chars.count / 2)
        var i = 0
        while i < chars.count {
            guard let hi = nibble(chars[i]), let lo = nibble(chars[i + 1]) else { return nil }
            data.append(hi << 4 | lo)
            i += 2
        }
        return data
    }

    private static func nibble(_ c: UInt8) -> UInt8? {
        switch c {
        case 48...57:  return c - 48         // 0-9
        case 97...102: return c - 87         // a-f
        case 65...70:  return c - 55         // A-F
        default:       return nil
        }
    }
}
