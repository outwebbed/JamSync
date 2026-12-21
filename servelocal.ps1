# Local dev helper using the pinned pnpm version via npx (no global pnpm needed).
# Usage:
#   .\servelocal.ps1            # installs deps if missing, then runs dev
#   .\servelocal.ps1 install    # install dependencies
#   .\servelocal.ps1 typecheck  # run workspace typecheck
#   .\servelocal.ps1 build      # build all packages

$ErrorActionPreference = "Stop"

Push-Location $PSScriptRoot
try {
    if (-not (Get-Command node -ErrorAction SilentlyContinue) -or -not (Get-Command npx.cmd -ErrorAction SilentlyContinue)) {
        Write-Error "Node.js (with npx) is required. Install Node.js 20+ from https://nodejs.org/"
        exit 1
    }

    $pkg = Get-Content -Raw -Path "package.json" | ConvertFrom-Json
    $pnpmSpec = if ($pkg.packageManager) { $pkg.packageManager } else { "pnpm@10.11.0" }

    if (-not (Test-Path "node_modules") -and ($args.Count -eq 0 -or $args[0] -ne "install")) {
        Write-Host "Dependencies not found. Running: npx -y $pnpmSpec install" -ForegroundColor Cyan
        & npx.cmd -y $pnpmSpec install
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }

    [string[]]$pnpmArgs = if ($args.Count -gt 0) { $args } else { "dev" }
    & npx.cmd -y $pnpmSpec @pnpmArgs
    exit $LASTEXITCODE
}
finally {
    Pop-Location
}
