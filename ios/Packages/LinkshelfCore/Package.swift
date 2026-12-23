// swift-tools-version: 5.10
import PackageDescription

let package = Package(
    name: "LinkshelfCore",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(
            name: "LinkshelfCore",
            targets: ["LinkshelfCore"]
        ),
    ],
    targets: [
        .target(
            name: "LinkshelfCore"
        ),
        .testTarget(
            name: "LinkshelfCoreTests",
            dependencies: ["LinkshelfCore"]
        ),
    ]
)
