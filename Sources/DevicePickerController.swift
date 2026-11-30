import UIKit

/// Liste des distributeurs trouvés à proximité (équivalent de la fenêtre « Recherche du distributeur… » d'Android).
final class DevicePickerController: UITableViewController, UIAdaptivePresentationControllerDelegate {
    struct Entry {
        let id: UUID
        var name: String
        var rssi: Int?
    }

    var onSelect: ((Entry) -> Void)?
    var onCancel: (() -> Void)?
    var onRescan: (() -> Void)?

    private var entries: [Entry] = []
    private var searching = true
    private var finished = false
    private var reloadScheduled = false

    override func viewDidLoad() {
        super.viewDidLoad()
        tableView.backgroundColor = feederBackground
        navigationItem.leftBarButtonItem = UIBarButtonItem(title: "Annuler", style: .plain,
                                                           target: self, action: #selector(cancelTapped))
        refreshHeader()
    }

    // MARK: - Mise à jour par le pont Bluetooth

    func upsert(id: UUID, name: String, rssi: Int?) {
        if let i = entries.firstIndex(where: { $0.id == id }) {
            entries[i].name = name
            if let r = rssi { entries[i].rssi = r }
        } else {
            entries.append(Entry(id: id, name: name, rssi: rssi))
        }
        scheduleReload()
    }

    func setSearching(_ on: Bool) {
        searching = on
        refreshHeader()
        tableView.reloadData()
    }

    /// Appelé quand le pont ferme la liste lui-même : plus aucun rappel ne doit partir.
    func markFinished() {
        finished = true
    }

    private func refreshHeader() {
        guard isViewLoaded else { return }
        if searching {
            title = "Recherche du distributeur…"
            let spinner = UIActivityIndicatorView(style: .medium)
            spinner.startAnimating()
            navigationItem.rightBarButtonItem = UIBarButtonItem(customView: spinner)
        } else {
            title = entries.isEmpty ? "Aucun distributeur trouvé" : "Distributeurs à proximité"
            navigationItem.rightBarButtonItem = UIBarButtonItem(title: "Relancer", style: .plain,
                                                                target: self, action: #selector(rescanTapped))
        }
    }

    /// Les annonces arrivent plusieurs fois par seconde : on regroupe les mises à jour de la liste.
    private func scheduleReload() {
        guard !reloadScheduled else { return }
        reloadScheduled = true
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
            guard let self = self else { return }
            self.reloadScheduled = false
            if self.isViewLoaded { self.tableView.reloadData() }
        }
    }

    // MARK: - Actions

    @objc private func cancelTapped() {
        guard !finished else { return }
        finished = true
        onCancel?()
    }

    @objc private func rescanTapped() {
        guard !finished else { return }
        onRescan?()
    }

    /// Fermeture en glissant la fenêtre vers le bas = annulation.
    func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
        guard !finished else { return }
        finished = true
        onCancel?()
    }

    // MARK: - Tableau

    override func numberOfSections(in tableView: UITableView) -> Int {
        return 1
    }

    override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int {
        return max(entries.count, 1)
    }

    override func tableView(_ tableView: UITableView, titleForFooterInSection section: Int) -> String? {
        return "Approchez le téléphone du distributeur et vérifiez qu'il est sous tension."
    }

    override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
        let cell = tableView.dequeueReusableCell(withIdentifier: "device")
            ?? UITableViewCell(style: .subtitle, reuseIdentifier: "device")
        cell.detailTextLabel?.textColor = .secondaryLabel
        if entries.isEmpty {
            cell.textLabel?.text = searching ? "Recherche en cours…" : "Aucun distributeur trouvé"
            cell.textLabel?.textColor = .secondaryLabel
            cell.detailTextLabel?.text = searching ? "Le Bluetooth du téléphone cherche les distributeurs Lotus." : "Touchez « Relancer » pour chercher à nouveau."
            cell.selectionStyle = .none
            cell.accessoryType = .none
        } else {
            let e = entries[indexPath.row]
            cell.textLabel?.text = e.name
            cell.textLabel?.textColor = .label
            cell.detailTextLabel?.text = e.rssi.map { "Signal \(Self.signalWord($0)) (\($0) dBm)" } ?? "Signal inconnu"
            cell.selectionStyle = .default
            cell.accessoryType = .disclosureIndicator
        }
        return cell
    }

    override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
        tableView.deselectRow(at: indexPath, animated: true)
        guard !finished, indexPath.row < entries.count else { return }
        finished = true
        onSelect?(entries[indexPath.row])
    }

    private static func signalWord(_ rssi: Int) -> String {
        if rssi >= -60 { return "excellent" }
        if rssi >= -72 { return "bon" }
        if rssi >= -84 { return "faible" }
        return "très faible"
    }
}
