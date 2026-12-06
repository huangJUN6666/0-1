// swift-tools-version:5.9
import PackageDescription

/**
 * xtool / SwiftPM 入口（路线 A：Windows + WSL，或任意 Linux）。
 *
 *   node ios/scripts/sync-assets.js
 *   cd ios && xtool dev          # 编译 + 签名 + 装进插着的数据线的 iPhone
 *
 * 产物是标准 .app/.ipa，跟 Xcode 出的一样 —— xtool 只是把编译器、签名、
 * 装机这三步搬到了非 macOS 上，用的还是苹果自己的 SDK。
 */
let package = Package(
    name: "Alpha",
    platforms: [.iOS(.v15)],
    products: [
        .executable(name: "Alpha", targets: ["Alpha"])
    ],
    targets: [
        .executableTarget(
            name: "Alpha",
            path: "Sources/Alpha",
            resources: [
                .copy("Resources/www"),
                .copy("Resources/preset-store.json"),
                .copy("Resources/preset-secrets.json"),
                /* 图标必须用 process 走 actool 编成 Assets.car；copy 只是把目录原样塞进包里，
                   那样 App 图标会是白底占位图。 */
                .process("Resources/Assets.xcassets")
            ]
        )
    ]
)
