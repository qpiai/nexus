import Foundation

/// The server's safety-checked verdict for one model on this device (best | safe | tight | too_big).
struct Recommendation: Codable, Equatable {
    let verdict: String
    let label: String
    let reason: String
    /// 1 = best pick, 2-3 = alternatives; nil for the rest (shown under "Show all models").
    var pick: Int? = nil
    var isBest: Bool { verdict == "best" }
    /// Lower sorts first: the pick, then models that fit, then tight, then too big.
    var rank: Int { (pick ?? 9) * 10 + { switch verdict { case "best": return 0; case "safe": return 1; case "tight": return 2; default: return 3 } }() }
}

struct MobileModel: Codable, Identifiable, Equatable {
    let id: String
    let name: String
    let file: String
    let sizeBytes: Int64
    let sizeMB: Int
    let quantization: String
    let method: String
    let downloadUrl: String
    let recommendedRamGB: Int
    let mobileCompatible: Bool
    var recommendation: Recommendation? = nil

    enum CodingKeys: String, CodingKey {
        case id, name, file, quantization, method, recommendation
        case sizeBytes = "size_bytes"
        case sizeMB = "size_mb"
        case downloadUrl = "download_url"
        case recommendedRamGB = "recommended_ram_gb"
        case mobileCompatible = "mobile_compatible"
    }
}

struct MobileModelsResponse: Codable {
    let models: [MobileModel]
}

struct ServerModel: Codable, Identifiable, Equatable {
    var id: String { file }
    let name: String
    let file: String
    let method: String
    let sizeMB: Int
    var recommendation: Recommendation? = nil
}

struct ServerModelsResponse: Codable {
    let models: [ServerModel]
}
