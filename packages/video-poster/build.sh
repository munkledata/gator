#!/bin/bash
# Build gator-video-poster from main.swift (Apple Silicon, macOS 15 or newer, like Gator itself).
#
#   bash packages/video-poster/build.sh <output folder>
#
# The same Xcode version always gives the same bytes, because:
# - the source is compiled by its plain file name from inside this folder, so no folder path ends
#   up in the program;
# - the output is always named gator-video-poster, because the linker's built-in signature
#   records the file name.
set -euo pipefail

output_dir="${1:?usage: build.sh <output folder>}"
mkdir -p "$output_dir"
output_dir="$(cd "$output_dir" && pwd -P)"
cd "$(dirname "$0")"

# Show which compiler built it. (No `| head` here: with pipefail, head closing the pipe early
# could fail the build.)
xcrun swiftc --version >&2
xcrun swiftc -O -swift-version 6 -target arm64-apple-macos15.0 -o "$output_dir/gator-video-poster" main.swift
