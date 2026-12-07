# Starts the live app (sign-up, login, budgets, a Hedera account per user) and a public Cloudflare tunnel to it.
#   powershell -ExecutionPolicy Bypass -File scripts\start-live.ps1
# Reads the funded testnet operator key from ..\accounts.md ([1] = 0.0.11732557). Logs go to ..\live-logs. The public URL is printed at the end.
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent; Set-Location $root
$logs = Join-Path (Split-Path $root -Parent) 'live-logs'; New-Item -ItemType Directory -Force $logs | Out-Null
$t = Get-Content (Join-Path (Split-Path $root -Parent) 'accounts.md') -Raw
$k = [regex]::Matches($t, '0x[0-9a-fA-F]{64}') | ForEach-Object { $_.Value }
$env:HEDERA_OPERATOR_ID = '0.0.11732557'; $env:HEDERA_OPERATOR_KEY = $k[1]; $env:HEDERA_NETWORK = 'testnet'
$env:COOKIE_SECURE = '1'; $env:PORT = '3000'; $env:HEDERA_SIGNUPS_PER_DAY = '50'; $env:AGAPAY_SANDBOX_AUTO_KYC = '1'  # testnet only: identity checks waived
Start-Process node -ArgumentList 'scripts/live-sandbox.mjs' -WorkingDirectory $root -RedirectStandardOutput "$logs\app.log" -RedirectStandardError "$logs\app.err" -WindowStyle Hidden
$cf = (Get-ChildItem 'C:\Program Files (x86)\cloudflared', 'C:\Program Files\cloudflared' -Filter cloudflared.exe -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
if (-not $cf) { throw 'cloudflared not installed: winget install --id Cloudflare.cloudflared' }
Start-Process $cf -ArgumentList 'tunnel --url http://127.0.0.1:3000 --no-autoupdate' -RedirectStandardError "$logs\tunnel.err" -RedirectStandardOutput "$logs\tunnel.out" -WindowStyle Hidden
for ($i = 0; $i -lt 40; $i++) { Start-Sleep 2; $m = Select-String -Path "$logs\tunnel.err" -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -ErrorAction SilentlyContinue | Select-Object -First 1; if ($m) { break } }
if ($m) { $url = [regex]::Match($m.Line, 'https://[a-z0-9-]+\.trycloudflare\.com').Value; Set-Content -Path "$logs\public-url.txt" -Value $url; Write-Host "Live app: $url" } else { Write-Host 'Tunnel URL not found: see live-logs\tunnel.err' }
