import Foundation

enum ConnectionState: Equatable {
    case disconnected
    case connecting
    case connected
    case error(String)

    var label: String {
        switch self {
        case .disconnected: "Offline"
        case .connecting: "Connecting..."
        case .connected: "Online"
        case .error(let msg): "Error: \(msg)"
        }
    }

    var isConnected: Bool {
        if case .connected = self { return true }
        return false
    }
}

enum InferenceMode: String, CaseIterable, Codable {
    case onDevice = "on_device"
    case server = "server"

    var label: String {
        switch self {
        case .onDevice: "On-Device"
        case .server: "Cloud"
        }
    }
}

struct RegisterRequest: Codable {
    let name: String
    let platform: String
    let hardware: HardwareInfo
    let deviceId: String?
    /// Measured profile: lets the server score models for this device and tell whether the app is current.
    var profile: DeviceProfilePayload? = nil
}

struct DeviceProfilePayload: Codable {
    let os: String
    let formFactor: String
    let cpuModel: String
    let cpuCores: Int
    let ramTotalGB: Double
    let diskTotalGB: Double?
    let gpus: [String]
    let appVersion: String?

    init(os: String, formFactor: String, cpuModel: String, cpuCores: Int, ramTotalGB: Double, diskTotalGB: Double?, appVersion: String?) {
        self.os = os; self.formFactor = formFactor; self.cpuModel = cpuModel; self.cpuCores = cpuCores
        self.ramTotalGB = ramTotalGB; self.diskTotalGB = diskTotalGB; self.gpus = []; self.appVersion = appVersion
    }
}

/// A newer app build offered by the server. iOS apps cannot install themselves; the user is pointed to it.
struct UpdateOffer: Codable, Equatable {
    let version: String
    let url: String
    let llamaCpp: String?
}

struct HardwareInfo: Codable {
    let cpuModel: String
    let cpuCores: Int
    let ramGB: Int
    let storageGB: Int
}

struct RegisterResponse: Codable {
    let id: String
    let token: String?
    let message: String
    let wsEndpoint: String?
    let update: UpdateOffer?
}
