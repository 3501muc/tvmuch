# Run the terminal locally on Windows without Docker or an installed PostgreSQL.
# First run: downloads a portable PostgreSQL 17 into .local\pg, creates the database in .local\pgdata and
# a .env with random secrets. Every run: starts PostgreSQL (port 5433, localhost only), then the app on
# http://localhost:3000 and opens the browser. Ctrl+C stops both. Data stays in .local between runs.
#
#   .\start.ps1             start and open the browser
#   .\start.ps1 -NoBrowser  start only
param([switch]$NoBrowser)

$ErrorActionPreference = 'Stop'
$root    = $PSScriptRoot
$app     = Join-Path $root 'app'
$local   = Join-Path $root '.local'
$pgDir   = Join-Path $local 'pg'
$pgBin   = Join-Path $pgDir 'node_modules\@embedded-postgres\windows-x64\native\bin'
$pgData  = Join-Path $local 'pgdata'
$pgLog   = Join-Path $local 'postgres.log'
$pgPort  = 5433
$appPort = 3000
$url     = "http://localhost:$appPort"

function Test-Port([int]$port) {
    $client = New-Object Net.Sockets.TcpClient
    try { $client.Connect('127.0.0.1', $port); return $true } catch { return $false } finally { $client.Close() }
}

function New-Secret {
    $bytes = New-Object byte[] 24
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
    return -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

# --- Node -------------------------------------------------------------------------------------------
$nodeVersion = (& node --version) -replace '^v', ''
if ([version]$nodeVersion -lt [version]'22.0') { throw "Butuh Node 22 atau lebih baru (terpasang: $nodeVersion)" }
if (-not (Test-Path (Join-Path $app 'node_modules'))) {
    Write-Host 'Memasang dependency app (sekali saja)...'
    Push-Location $app; try { & npm ci --no-audit --no-fund } finally { Pop-Location }
}

# --- .env: same file Docker Compose uses ------------------------------------------------------------
$envFile = Join-Path $root '.env'
if (-not (Test-Path $envFile)) {
    $text = Get-Content (Join-Path $root '.env.example') -Raw -Encoding UTF8
    $text = $text -replace '(?m)^POSTGRES_PASSWORD=.*$', "POSTGRES_PASSWORD=$(New-Secret)"
    $text = $text -replace '(?m)^ADMIN_TOKEN=.*$', "ADMIN_TOKEN=$(New-Secret)"
    [IO.File]::WriteAllText($envFile, $text, (New-Object Text.UTF8Encoding $false))
    Write-Host '.env dibuat dengan password database dan admin token acak.'
}
$config = @{}
foreach ($line in Get-Content $envFile -Encoding UTF8) {
    if ($line -match '^\s*([A-Z_][A-Z0-9_]*)=(.*)$') { $config[$Matches[1]] = $Matches[2].Trim() }
}
if (-not $config['POSTGRES_PASSWORD']) { throw 'POSTGRES_PASSWORD kosong di .env' }

# --- PostgreSQL -------------------------------------------------------------------------------------
if (-not (Test-Path (Join-Path $pgBin 'postgres.exe'))) {
    Write-Host 'Mengunduh PostgreSQL portable (sekali saja)...'
    New-Item -ItemType Directory -Force $pgDir | Out-Null
    & npm install --prefix $pgDir --no-save --no-audit --no-fund --ignore-scripts '@embedded-postgres/windows-x64@17.11.0-beta.19'
    if ($LASTEXITCODE -ne 0) { throw 'Gagal mengunduh PostgreSQL' }
}
if (-not (Test-Path (Join-Path $pgData 'PG_VERSION'))) {
    Write-Host 'Membuat database (sekali saja)...'
    $pwFile = Join-Path $local 'pw.tmp'
    [IO.File]::WriteAllText($pwFile, $config['POSTGRES_PASSWORD'])
    try { & (Join-Path $pgBin 'initdb.exe') -D $pgData -U postgres "--pwfile=$pwFile" -A scram-sha-256 -E UTF8 | Out-Null }
    finally { Remove-Item $pwFile -Force }
    if ($LASTEXITCODE -ne 0) { throw 'initdb gagal' }
}
$pgCtl = Join-Path $pgBin 'pg_ctl.exe'
if (Test-Port $pgPort) {
    Write-Host "PostgreSQL sudah jalan di port $pgPort."  # e.g. left running when the window was closed
} else {
    # Not -Wait: postgres keeps running, and -Wait would wait for it too.
    Start-Process -FilePath $pgCtl -WindowStyle Hidden -ArgumentList @(
        'start', '-D', "`"$pgData`"", '-l', "`"$pgLog`"", '-o', "`"-p $pgPort -h 127.0.0.1`"")
    for ($i = 0; -not (Test-Port $pgPort); $i++) {
        if ($i -ge 60) { throw "PostgreSQL tidak menyala dalam 30 detik, lihat $pgLog" }
        Start-Sleep -Milliseconds 500
    }
    Write-Host "PostgreSQL jalan di port $pgPort."
}

# --- App --------------------------------------------------------------------------------------------
if (Test-Port $appPort) { throw "Port $appPort sudah dipakai program lain. Tutup dulu, lalu jalankan lagi." }
foreach ($key in $config.Keys) { Set-Item "env:$key" $config[$key] }
$env:PGHOST = '127.0.0.1'
$env:PGPORT = "$pgPort"
$env:PGUSER = 'postgres'
$env:PGPASSWORD = $config['POSTGRES_PASSWORD']
$env:PGDATABASE = 'postgres'

Write-Host ''
Write-Host "Terminal: $url"
Write-Host "Admin token untuk LOGIN: $($config['ADMIN_TOKEN'])"
Write-Host 'Ctrl+C untuk berhenti.'
Write-Host ''

if (-not $NoBrowser) {
    Start-Job -ArgumentList $url -ScriptBlock {
        param($url)
        for ($i = 0; $i -lt 120; $i++) {
            try { Invoke-WebRequest "$url/healthz" -UseBasicParsing -TimeoutSec 2 | Out-Null; Start-Process $url; return }
            catch { Start-Sleep -Milliseconds 500 }
        }
    } | Out-Null
}

Push-Location $app
try {
    & node src/index.js
} finally {
    Pop-Location
    # Stops only the PostgreSQL of this folder's data directory.
    if (Test-Path (Join-Path $pgData 'postmaster.pid')) {
        Write-Host 'Menghentikan PostgreSQL...'
        & $pgCtl stop -D $pgData -m fast | Out-Null
    }
}
