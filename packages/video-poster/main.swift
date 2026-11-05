// gator-video-poster: writes one JPEG still (a "poster frame") from a video, so the app can show
// a preview on a video's tile in Shared Media without downloading the whole video.
//
//   gator-video-poster <input video> <output .jpg> <longest side in pixels, 16-2048>
//
// Videos come from strangers, and Apple's decoders parse them inside this program. So Gator runs
// it only inside a deny-by-default macOS sandbox that lets it read the one video and write one
// output folder: no network, no other files, no other programs (packages/bbd/src/data/imessage/
// appleToolSandbox.ts). It uses only Apple's own frameworks.
//
// Exit codes (the standard sysexits.h numbers):
//   0   wrote the picture, and printed "ok <width>x<height>"
//   64  wrong arguments
//   65  the input is not a video this Mac can read (broken, not a video, or sound only)
//   73  the picture could not be written
// Messages on stderr are fixed text plus Apple's error number. They never contain a path.

import AVFoundation
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Print one line on stderr and stop with `code`.
func fail(_ code: Int32, _ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

let arguments = CommandLine.arguments
guard arguments.count == 4, let longestSide = Int(arguments[3]), (16...2048).contains(longestSide) else {
    fail(64, "usage: gator-video-poster <input video> <output .jpg> <longest side 16-2048>")
}
let input = URL(fileURLWithPath: arguments[1])
let output = URL(fileURLWithPath: arguments[2])

let frame: CGImage
do {
    let asset = AVURLAsset(url: input)
    let duration = try await asset.load(.duration)
    let seconds = duration.isNumeric ? CMTimeGetSeconds(duration) : 0
    // One second in, or the middle of a shorter clip, because a first frame is often black.
    let time = CMTime(seconds: min(1.0, max(0, seconds / 2)), preferredTimescale: 600)
    let generator = AVAssetImageGenerator(asset: asset)
    // Turn the picture the way the video is meant to be watched, so portrait phone videos are upright.
    generator.appliesPreferredTrackTransform = true
    // Shrink to fit inside a square of this size, keeping the shape. Small videos are not enlarged.
    generator.maximumSize = CGSize(width: longestSide, height: longestSide)
    // Any frame within half a second will do, so the decoder can use a nearby key frame.
    generator.requestedTimeToleranceBefore = CMTime(seconds: 0.5, preferredTimescale: 600)
    generator.requestedTimeToleranceAfter = CMTime(seconds: 0.5, preferredTimescale: 600)
    frame = try await generator.image(at: time).image
} catch {
    let appleError = error as NSError
    fail(65, "not a readable video (\(appleError.domain) \(appleError.code))")
}

guard
    let destination = CGImageDestinationCreateWithURL(
        output as CFURL, UTType.jpeg.identifier as CFString, 1, nil)
else {
    fail(73, "could not create the output picture")
}
CGImageDestinationAddImage(
    destination, frame, [kCGImageDestinationLossyCompressionQuality: 0.7] as CFDictionary)
guard CGImageDestinationFinalize(destination) else {
    fail(73, "could not write the output picture")
}
print("ok \(frame.width)x\(frame.height)")
