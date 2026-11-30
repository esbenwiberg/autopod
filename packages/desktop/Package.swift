// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "AutopodDesktop",
    platforms: [.macOS(.v15)],
    products: [
        .library(name: "AutopodUI", targets: ["AutopodUI"]),
        .library(name: "AutopodClient", targets: ["AutopodClient"]),
        .library(name: "AutopodDesktop", targets: ["AutopodDesktop"]),
    ],
    dependencies: [
        .package(url: "https://github.com/migueldeicaza/SwiftTerm.git", from: "1.2.0"),
        .package(url: "https://github.com/gonzalezreal/swift-markdown-ui", from: "2.4.1"),
    ],
    targets: [
        .executableTarget(
            name: "ConfigurationPreview",
            dependencies: ["AutopodUI", "AutopodClient"],
            path: "Tools/ConfigurationPreview"
        ),
        .target(
            name: "AutopodUI",
            dependencies: [
                "AutopodClient",
                .product(name: "SwiftTerm", package: "SwiftTerm"),
                .product(name: "MarkdownUI", package: "swift-markdown-ui"),
            ],
            path: "Sources/AutopodUI",
            resources: [.copy("Resources/Village"), .copy("Resources/ConfigurationHelp"),
                        .copy("Resources/NamedRunnerDesktop-v1.json")]
        ),
        .target(
            name: "AutopodClient",
            path: "Sources/AutopodClient"
        ),
        .target(
            name: "AutopodDesktop",
            dependencies: ["AutopodUI", "AutopodClient"],
            path: "Sources/AutopodDesktop"
        ),
        .executableTarget(
            name: "AutopodDesktopExe",
            dependencies: ["AutopodUI", "AutopodClient", "AutopodDesktop"],
            path: "Sources/AutopodDesktopExe"
        ),
        .testTarget(
            name: "AutopodClientTests",
            dependencies: ["AutopodClient", "AutopodUI", "AutopodDesktop"],
            path: "Tests/AutopodClientTests"
        ),
        .testTarget(
            name: "AutopodUITests",
            dependencies: ["AutopodUI", "AutopodClient"],
            path: "Tests/AutopodUITests"
        ),
        .testTarget(
            name: "AutopodDesktopTests",
            dependencies: ["AutopodDesktop", "AutopodClient"],
            path: "Tests/AutopodDesktopTests"
        ),
    ]
)
