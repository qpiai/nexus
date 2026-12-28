import Foundation

/// Keeps the latest conversation per model on the device (JSON files in Application Support) so it
/// survives leaving the chat or the app. Images are not stored. Written atomically.
enum ChatHistoryStore {
    struct Turn: Codable, Equatable {
        let role: String
        let content: String
    }

    static let maxTurns = 100
    static let maxChars = 50_000

    private static func directory() -> URL? {
        guard let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else { return nil }
        let dir = base.appendingPathComponent("ChatHistory", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private static func fileURL(_ modelKey: String) -> URL? {
        // File-name safe key: keep letters, digits, dot, dash, underscore.
        let safe = String(modelKey.unicodeScalars.map { CharacterSet.alphanumerics.contains($0) || ".-_".unicodeScalars.contains($0) ? Character($0) : "_" }.suffix(120))
        return directory()?.appendingPathComponent("\(safe).json")
    }

    static func load(modelKey: String) -> [Turn] {
        guard let url = fileURL(modelKey), let data = try? Data(contentsOf: url),
              let turns = try? JSONDecoder().decode([Turn].self, from: data) else { return [] }
        return turns.filter { ($0.role == "user" || $0.role == "assistant") && !$0.content.isEmpty }
    }

    static func save(modelKey: String, turns: [Turn]) {
        let kept = turns.filter { !$0.content.isEmpty }.suffix(maxTurns).map { Turn(role: $0.role, content: String($0.content.prefix(maxChars))) }
        guard !kept.isEmpty else { clear(modelKey: modelKey); return }
        guard let url = fileURL(modelKey), let data = try? JSONEncoder().encode(Array(kept)) else { return }
        try? data.write(to: url, options: .atomic)
    }

    static func clear(modelKey: String) {
        if let url = fileURL(modelKey) { try? FileManager.default.removeItem(at: url) }
    }
}
