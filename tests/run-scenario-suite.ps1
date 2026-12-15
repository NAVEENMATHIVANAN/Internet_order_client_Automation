param(
    [string]$Python = ".venv/Scripts/python.exe",
    [string]$Playwright = ".venv/Lib/site-packages/playwright/driver/package",
    [string]$Channel = "chrome"
)

$ErrorActionPreference = "Stop"
Push-Location (Join-Path $PSScriptRoot "..")
$previousPythonPath = $env:PYTHONPATH
$previousChannel = $env:CHROME_CHANNEL
try {
    node --experimental-vm-modules --test tests/phase9-*.test.mjs tests/phase1-*.test.mjs
    if ($LASTEXITCODE -ne 0) { throw "Node regressions failed." }
    $env:PYTHONPATH = "backend"
    & $Python tests/test_client_secure_input.py
    if ($LASTEXITCODE -ne 0) { throw "RSA API regression failed." }
    $env:CHROME_CHANNEL = $Channel
    $scenarios = @(
        @{ Flags = @() },
        @{ Flags = @("--synthetic") },
        @{ Flags = @("--synthetic", "--non-ez") },
        @{ Flags = @("--synthetic", "--non-ez", "--no-card") },
        @{ Flags = @("--synthetic", "--non-ez", "--no-card", "--identity-alias") },
        @{ Flags = @("--synthetic", "--deposit") },
        @{ Flags = @("--synthetic", "--non-ez", "--decline-credit") },
        @{ Flags = @("--operator-reject") },
        @{ Flags = @("--synthetic", "--non-ez", "--no-card", "--operator-reject") },
        @{ Flags = @("--synthetic", "--non-ez", "--no-card", "--changed-summary") },
        @{ Flags = @("--synthetic", "--non-ez", "--no-card", "--missing-confirmation") },
        @{ Flags = @("--synthetic", "--non-ez", "--no-card", "--missing-price") },
        @{ Flags = @("--synthetic", "--non-ez", "--full-extension") },
        @{ Flags = @("--synthetic", "--non-ez", "--full-extension", "--compact-pricing") }
    )
    foreach ($scenario in $scenarios) {
        $flags = $scenario.Flags
        node tests/browser-acceptance.mjs $Playwright @flags
        if ($LASTEXITCODE -ne 0) { throw "Chromium scenario failed: $flags" }
    }
} finally {
    $env:PYTHONPATH = $previousPythonPath
    $env:CHROME_CHANNEL = $previousChannel
    Pop-Location
}
