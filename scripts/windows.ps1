param([ValidateSet('dev','build','test','integration','smoke')] [string]$Action='build')
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
if(Test-Path -LiteralPath '.local\cargo\bin\cargo.exe'){
    $env:RUSTUP_HOME=Join-Path $root '.local\rustup'
    $env:CARGO_HOME=Join-Path $root '.local\cargo'
    $env:Path="$env:CARGO_HOME\bin;$env:Path"
}
if(!(Get-Command cargo -ErrorAction SilentlyContinue)){throw 'Please install Rust stable (MSVC).'}
if(!(Test-Path -LiteralPath 'node_modules\.bin\tauri.cmd')){
    npm ci
    if($LASTEXITCODE){exit $LASTEXITCODE}
}
switch($Action){
    'dev' {
        $env:CODEX_STUDIO_PROJECT=$root
        npm run desktop
    }
    'build' {
        npm run bundle
        if($LASTEXITCODE){exit $LASTEXITCODE}
        New-Item -ItemType Directory -Path 'artifacts' -Force | Out-Null
        Copy-Item -LiteralPath 'src-tauri\target\release\better-cli.exe' -Destination 'artifacts\better-cli.exe' -Force
        Get-Item -LiteralPath 'artifacts\better-cli.exe'
    }
    'test' {
        npm test
        if($LASTEXITCODE){exit $LASTEXITCODE}
        cargo test --locked --manifest-path src-tauri/Cargo.toml
    }
    'integration' {
        npm test
        if($LASTEXITCODE){exit $LASTEXITCODE}
        cargo test --locked --manifest-path src-tauri/Cargo.toml -- --include-ignored --test-threads=1
    }
    'smoke' {
        # Keep the test WebView and single-instance lock separate from a running desktop.
        $env:TAURI_CONFIG='{"identifier":"dev.bettercli.isolatedsmoke"}'
        npm run build -- --mode smoke
        if($LASTEXITCODE){exit $LASTEXITCODE}
        cargo run --locked --features smoke --manifest-path src-tauri/Cargo.toml
    }
}
exit $LASTEXITCODE
