// Writes captions (SRT) for the speech in an audio file, with macOS's own on-device speech recognition (macOS 26 or later).
// Usage: swift transcribe.swift <audio file> <language, e.g. en-US> <output.srt> [--install]
// Exit codes: 2 = not possible here, 3 = the language has to be downloaded first (allowed with --install).
import AVFoundation
import Foundation
import Speech

struct Word { let text: String; let start: Double; let end: Double }

func stop(_ code: Int32, _ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

let args = CommandLine.arguments
guard args.count >= 4 else { stop(1, "usage: transcribe.swift <audio> <language> <output.srt> [--install]") }
guard #available(macOS 26, *) else { stop(2, "This needs macOS 26 or later.") }

let wanted = Locale(identifier: args[2])
func collect<R: SpeechModuleResult>(_ results: some AsyncSequence<R, any Error>, _ text: (R) -> AttributedString) async throws -> [Word] {
    var words: [Word] = []
    for try await r in results {
        for run in text(r).runs {
            guard let range = run.audioTimeRange else { continue }
            let piece = String(text(r)[run.range].characters)
            if piece.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { continue }
            words.append(Word(text: piece, start: range.start.seconds, end: range.end.seconds))
        }
    }
    return words
}

func analyze(_ module: any SpeechModule, _ read: @escaping @Sendable () async throws -> [Word]) async throws -> [Word] {
    if let request = try await AssetInventory.assetInstallationRequest(supporting: [module]) {
        guard args.contains("--install") else {
            stop(3, "macOS has not downloaded speech recognition for \(args[2]) yet. Run again with --install to let it.")
        }
        try await request.downloadAndInstall()
    }
    let file = try AVAudioFile(forReading: URL(fileURLWithPath: args[1]))
    let analyzer = SpeechAnalyzer(modules: [module])
    async let words = read()
    if let last = try await analyzer.analyzeSequence(from: file) {
        try await analyzer.finalizeAndFinish(through: last)
    } else {
        await analyzer.cancelAndFinishNow()
    }
    return try await words
}

var words: [Word] = []
do {
    if let locale = await SpeechTranscriber.supportedLocale(equivalentTo: wanted) {
        let t = SpeechTranscriber(locale: locale, transcriptionOptions: [], reportingOptions: [], attributeOptions: [.audioTimeRange])
        words = try await analyze(t) { try await collect(t.results) { $0.text } }
    } else if let locale = await DictationTranscriber.supportedLocale(equivalentTo: wanted) {
        // Fewer languages have the newer model; this one covers Polish, Dutch, Turkish and others.
        let t = DictationTranscriber(locale: locale, contentHints: [], transcriptionOptions: [.punctuation], reportingOptions: [], attributeOptions: [.audioTimeRange])
        words = try await analyze(t) { try await collect(t.results) { $0.text } }
    } else {
        stop(2, "macOS has no speech recognition for \(args[2]).")
    }
} catch {
    stop(1, "Speech recognition failed: \(error)")
}

// Short captions: at most 4 words or 24 characters, and a new one after a sentence or a pause.
var captions: [[Word]] = []
for w in words {
    if let last = captions.last, let prev = last.last {
        let length = last.map(\.text.count).reduce(0, +) + w.text.count
        let ended = prev.text.trimmingCharacters(in: .whitespaces).last.map { ".?!".contains($0) } ?? false
        if last.count < 4, length <= 24, !ended, w.start - prev.end < 0.6 {
            captions[captions.count - 1].append(w)
            continue
        }
    }
    captions.append([w])
}

func stamp(_ s: Double) -> String {
    let ms = Int((s * 1000).rounded())
    return String(format: "%02d:%02d:%02d,%03d", ms / 3_600_000, ms / 60_000 % 60, ms / 1000 % 60, ms % 1000)
}
let srt = captions.enumerated().map { i, c in
    let text = c.map(\.text).joined().split(whereSeparator: \.isWhitespace).joined(separator: " ")
    return "\(i + 1)\n\(stamp(c.first!.start)) --> \(stamp(c.last!.end))\n\(text)\n"
}.joined(separator: "\n")
do { try srt.write(toFile: args[3], atomically: true, encoding: .utf8) } catch { stop(1, "\(error)") }
print("\(captions.count) captions, \(words.count) words")
