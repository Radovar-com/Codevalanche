# Computer Use native test fixture

This fixture contains no user-data access. It exposes stable native controls,
an accessibility tree, a scroll region, a modal and three unique capture-color
blocks. Actions are appended as small JSON lines only when
`CODEVALANCHE_COMPUTER_USE_FIXTURE_LOG` is explicitly set.

- Windows: `cargo run --manifest-path tests/fixtures/computer-use-test-app/Cargo.toml`
- macOS: `swiftc macos/ComputerUseFixture.swift -o ComputerUseFixture -framework AppKit`

The repository live acceptance that opens this window is opt-in:
`CODEVALANCHE_RUN_COMPUTER_USE_LIVE=1 node --experimental-strip-types --test tests/contracts/codevalanche-computer-use-live-contract.test.mts`.
