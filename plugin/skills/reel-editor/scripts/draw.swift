// Draws the on-screen text and the contact sheets for reel.mjs, with macOS's own text drawing.
// Usage: swift draw.swift <job.json>. Exit code 2 = the text can't be drawn as asked; the reason is printed.
import AppKit

struct Run: Decodable { let text: String; let accent: Bool }
struct Item: Decodable { let runs: [Run]; let position: String; let max: Double; let min: Double; let lines: Int; let place: String }
struct Style: Decodable { let font: String?; let fontFile: String?; let color: String; let accent: String; let background: String; let logo: String? }
struct Card: Decodable { let png: String; let items: [Item] }
struct Cards: Decodable { let width: Int; let height: Int; let side: Double; let logoHeight: Double; let style: Style; let list: [Card] }
struct Cell: Decodable { let png: String; let label: String }
struct Sheet: Decodable { let out: String; let title: String; let cols: Int; let cellWidth: Int; let cellHeight: Int; let cells: [Cell] }
struct Picture: Decodable { let from: String; let to: String; let longest: Int }
struct Job: Decodable { let cards: Cards?; let sheet: Sheet?; let picture: Picture? }

func stop(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(2)
}

/// #rgb, #rgba, #rrggbb or #rrggbbaa; reel.mjs has checked the form.
func color(_ hex: String) -> CGColor {
    var digits = hex.dropFirst().map(String.init)
    if digits.count < 6 { digits = digits.flatMap { [$0, $0] } }
    let v = stride(from: 0, to: digits.count, by: 2).map { CGFloat(Int(digits[$0] + digits[$0 + 1], radix: 16)!) / 255 }
    return CGColor(srgbRed: v[0], green: v[1], blue: v[2], alpha: v.count > 3 ? v[3] : 1)
}

func canvas(_ width: Int, _ height: Int) -> CGContext {
    CGContext(data: nil, width: width, height: height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpace(name: CGColorSpace.sRGB)!,
              bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
}

func save(_ ctx: CGContext, _ file: String, _ type: String) {
    let url = URL(fileURLWithPath: file) as CFURL
    guard let to = CGImageDestinationCreateWithURL(url, type as CFString, 1, nil) else { stop("Can't write \(file)") }
    CGImageDestinationAddImage(to, ctx.makeImage()!, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
    if !CGImageDestinationFinalize(to) { stop("Can't write \(file)") }
}

func picture(_ file: String) -> CGImage? {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: file) as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(source, 0, nil)
}

/// Turns any photo into an upright PNG in ordinary (sRGB) colours.
func convert(_ job: Picture) {
    let options = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceCreateThumbnailWithTransform: true,
                   kCGImageSourceThumbnailMaxPixelSize: job.longest] as CFDictionary
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: job.from) as CFURL, nil),
          let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options) else { stop("Not a readable picture: \(job.from)") }
    let ctx = canvas(image.width, image.height)
    let area = CGRect(x: 0, y: 0, width: image.width, height: image.height)
    ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(area)
    ctx.draw(image, in: area)
    save(ctx, job.to, "public.png")
}

func attributed(_ runs: [Run], _ font: NSFont, _ style: Style) -> NSAttributedString {
    let s = NSMutableAttributedString()
    for r in runs {
        let paint = NSColor(cgColor: color(r.accent ? style.accent : style.color))!
        s.append(NSAttributedString(string: r.text, attributes: [.font: font, .foregroundColor: paint]))
    }
    return s
}

func width(_ line: CTLine) -> Double { CTLineGetTypographicBounds(line, nil, nil, nil) - CTLineGetTrailingWhitespaceWidth(line) }

/// The text broken into lines, or nil if a single word is wider than a line.
func wrap(_ text: NSAttributedString, _ limit: Double) -> [CTLine]? {
    var lines: [CTLine] = []
    let whole = text.string as NSString
    var at = 0
    for paragraph in text.string.components(separatedBy: "\n") {
        let length = (paragraph as NSString).length
        defer { at += length + 1 }
        if paragraph.trimmingCharacters(in: .whitespaces).isEmpty { continue }
        let part = text.attributedSubstring(from: NSRange(location: at, length: length))
        // Pieces that must stay together: words, or single characters in languages written without spaces.
        let all = CFRange(location: 0, length: length)
        let pieces = CFStringTokenizerCreate(nil, whole.substring(with: NSRange(location: at, length: length)) as CFString, all, kCFStringTokenizerUnitLineBreak, nil)
        while !CFStringTokenizerAdvanceToNextToken(pieces).isEmpty {
            let r = CFStringTokenizerGetCurrentTokenRange(pieces)
            let piece = part.attributedSubstring(from: NSRange(location: r.location, length: r.length))
            if width(CTLineCreateWithAttributedString(piece)) > limit { return nil }
        }
        let setter = CTTypesetterCreateWithAttributedString(part)
        var from = 0
        while from < length {
            let count = CTTypesetterSuggestLineBreak(setter, from, limit)
            if count <= 0 { return nil }
            lines.append(CTTypesetterCreateLine(setter, CFRange(location: from, length: count)))
            from += count
        }
    }
    return lines
}

func makeFont(_ style: Style) -> (Double) -> NSFont {
    if let file = style.fontFile {
        let found = CTFontManagerCreateFontDescriptorsFromURL(URL(fileURLWithPath: file) as CFURL) as? [CTFontDescriptor]
        guard let first = found?.first else { stop("style.fontFile is not a font: \(file)") }
        return { CTFontCreateWithFontDescriptor(first, $0, nil) as NSFont }
    }
    if let family = style.font {
        guard NSFontManager.shared.font(withFamily: family, traits: [], weight: 9, size: 20) != nil else {
            stop("The font \"\(family)\" is not installed. Put its file (.ttf or .otf) in style.fontFile, or choose another font.")
        }
        return { NSFontManager.shared.font(withFamily: family, traits: [], weight: 9, size: $0)! }
    }
    return { NSFont.systemFont(ofSize: $0, weight: .heavy) }
}

func drawCards(_ job: Cards) {
    let style = job.style
    let font = makeFont(style)
    var logo: NSImage?
    if let file = style.logo {
        logo = NSImage(contentsOfFile: file)
        if logo == nil || logo!.size.width <= 0 || logo!.size.height <= 0 { stop("style.logo can't be read as a picture: \(file)") }
    }
    for card in job.list {
        let ctx = canvas(job.width, job.height)
        NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
        NSGraphicsContext.current!.imageInterpolation = .high
        let (w, h) = (Double(job.width), Double(job.height))
        var top = 28.0
        if let logo {
            let scale = Swift.min(job.logoHeight / logo.size.height, 420 / logo.size.width)
            let size = NSSize(width: logo.size.width * scale, height: logo.size.height * scale)
            logo.draw(in: NSRect(origin: NSPoint(x: job.side, y: h - top - size.height), size: size))
            top += job.logoHeight + 20
        }
        for item in card.items {
            var size = item.max
            var fitted: (NSAttributedString, [CTLine], Double)?
            while size >= item.min {
                let text = attributed(item.runs, font(size), style)
                let limit = w - 2 * job.side - 0.56 * size
                if let lines = wrap(text, limit), lines.count <= item.lines { fitted = (text, lines, limit); break }
                size -= 2
            }
            guard var (text, lines, limit) = fitted else {
                stop("\(item.place): this text is too long to read on a phone: \"\(item.runs.map(\.text).joined())\"")
            }
            // Lines of similar length look better than one full line and a leftover word.
            var narrow = limit / 2
            while limit - narrow > 4 {
                let middle = (limit + narrow) / 2
                if let tighter = wrap(text, middle), tighter.count == lines.count { (lines, limit) = (tighter, middle) } else { narrow = middle }
            }
            let face = font(size)
            let (up, down) = (Double(face.ascender), Double(-face.descender))
            let box = up + down + 0.12 * size
            let pitch = box + 0.07 * size
            let block = pitch * Double(lines.count) - 0.07 * size
            var y = item.position == "top" ? h - top : item.position == "middle" ? (h + block) / 2 : 30 + block
            for line in lines {
                let length = width(line)
                let x = (w - length) / 2
                ctx.textPosition = CGPoint(x: x, y: y - 0.06 * size - up)
                if style.background == "none" {
                    for (blur, drop) in [(0.4, 0.05), (0.1, 0.03)] {
                        ctx.saveGState()
                        ctx.setShadow(offset: CGSize(width: 0, height: -drop * size), blur: blur * size, color: CGColor(srgbRed: 0, green: 0, blue: 0, alpha: 0.9))
                        ctx.textPosition = CGPoint(x: x, y: y - 0.06 * size - up)
                        CTLineDraw(line, ctx)
                        ctx.restoreGState()
                    }
                } else {
                    let rect = CGRect(x: x - 0.28 * size, y: y - box, width: length + 0.56 * size, height: box)
                    ctx.setFillColor(color(style.background))
                    ctx.addPath(CGPath(roundedRect: rect, cornerWidth: 0.18 * size, cornerHeight: 0.18 * size, transform: nil))
                    ctx.fillPath()
                    CTLineDraw(line, ctx)
                }
                y -= pitch
            }
        }
        save(ctx, card.png, "public.png")
    }
}

func drawSheet(_ job: Sheet) {
    let (gap, head, foot) = (8, 40, 30)
    let rows = (job.cells.count + job.cols - 1) / job.cols
    let (width, height) = (job.cols * (job.cellWidth + gap) + gap, head + rows * (job.cellHeight + foot + gap))
    let ctx = canvas(width, height)
    ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
    ctx.fill(CGRect(x: 0, y: 0, width: width, height: height))
    ctx.interpolationQuality = .high
    NSGraphicsContext.current = NSGraphicsContext(cgContext: ctx, flipped: false)
    func label(_ s: String, _ x: Int, _ y: Int, _ w: Int) {
        let style = NSMutableParagraphStyle()
        style.lineBreakMode = .byTruncatingTail
        (s as NSString).draw(in: NSRect(x: x, y: y, width: w, height: 25), withAttributes: [
            .font: NSFont.systemFont(ofSize: 19, weight: .semibold), .foregroundColor: NSColor.black, .paragraphStyle: style,
        ])
    }
    label(job.title, gap, height - head + 6, width - 2 * gap)
    for (i, cell) in job.cells.enumerated() {
        let x = gap + (i % job.cols) * (job.cellWidth + gap)
        let y = height - head - (i / job.cols) * (job.cellHeight + foot + gap) - job.cellHeight
        let rect = CGRect(x: x, y: y, width: job.cellWidth, height: job.cellHeight)
        if let image = picture(cell.png) {
            ctx.draw(image, in: rect)
        } else {
            ctx.setFillColor(CGColor(srgbRed: 0.85, green: 0.85, blue: 0.85, alpha: 1))
            ctx.fill(rect)
        }
        label(cell.label, x, y - foot + 3, job.cellWidth)
    }
    save(ctx, job.out, "public.jpeg")
}

do {
    let job = try JSONDecoder().decode(Job.self, from: Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1])))
    if let cards = job.cards { drawCards(cards) }
    if let sheet = job.sheet { drawSheet(sheet) }
    if let picture = job.picture { convert(picture) }
} catch {
    stop("Bad drawing job: \(error)")
}
