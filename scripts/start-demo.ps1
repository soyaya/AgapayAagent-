# Starts the whole live demo on Windows: Risk Sentinel -> treasury agent (+ public gateway on 8787) -> Cloudflare quick tunnel.
# Keys are read from ..\accounts.md (outside the repo) and never printed or stored. Testnet keys only.
# Usage (from the agapay folder):  powershell -ExecutionPolicy Bypass -File scripts\start-demo.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$logs = Join-Path $root '..\demo-logs'; New-Item -ItemType Directory -Force $logs | Out-Null
$t = Get-Content (Join-Path $root '..\accounts.md') -Raw
$k = [regex]::Matches($t, '0x[0-9a-fA-F]{64}') | ForEach-Object { $_.Value }   # [0]=agent, [1]=owner/sentinel payee
Set-Location $root

function Wait-Url($url, $secs) { $end = (Get-Date).AddSeconds($secs); while ((Get-Date) -lt $end) { try { Invoke-WebRequest $url -UseBasicParsing -TimeoutSec 5 | Out-Null; return $true } catch { if ($_.Exception.Response) { return $true } }; Start-Sleep 3 }; return $false }

# 1) Risk Sentinel (the paid second-opinion agent)
$env:SENTINEL_ACCOUNT_ID = '0.0.11732557'; $env:SENTINEL_PRIVATE_KEY = $k[1]; $env:SENTINEL_PORT = '3300'
Start-Process node -ArgumentList 'scripts/risk-sentinel-testnet.mjs' -RedirectStandardOutput "$logs\sentinel.log" -RedirectStandardError "$logs\sentinel.err" -WindowStyle Hidden
if (-not (Wait-Url 'http://127.0.0.1:3300/' 60)) { throw 'Sentinel did not start; see demo-logs\sentinel.err' }

# 2) Treasury agent (+ public allowlisted gateway on 8787). Port 8080 is avoided on purpose (often taken).
$env:HEDERA_NETWORK = 'testnet'; $env:HEDERA_AGENT_ACCOUNT_ID = '0.0.11732371'; $env:HEDERA_AGENT_PRIVATE_KEY = $k[0]; $env:HEDERA_OWNER_PRIVATE_KEY = $k[1]
$env:AGENT_RISK_AGENT_URL = 'http://127.0.0.1:3300'; $env:AGENT_STARTING_USD = '6'; $env:AGENT_RESERVE_USD = '2'; $env:AGENT_MIN_TICKET_USD = '5'
$env:AGENT_TESTNET_PRICE_FEED = '1'; $env:AGENT_CYCLE_MS = '3600000'; $env:AGENT_BUILDER_ACCOUNTS = '0.0.11597917,0.0.11732557'; $env:AGENT_PUBLIC_PORT = '8787'
Start-Process node -ArgumentList 'scripts/agent-testnet.mjs', '--port', '3000' -RedirectStandardOutput "$logs\agent.log" -RedirectStandardError "$logs\agent.err" -WindowStyle Hidden
Write-Host 'waiting for the agent (it queries the Hedera relay, can take a minute)...'
$deadline = (Get-Date).AddSeconds(300)
while ((Get-Date) -lt $deadline -and -not ((Test-Path "$logs\agent.log") -and (Select-String -Path "$logs\agent.log" -Pattern 'agent identity' -Quiet))) { Start-Sleep 3 }
if (-not (Wait-Url 'http://127.0.0.1:8787/api/x402/services' 30)) { throw 'Gateway did not start; see demo-logs\agent.err' }

# 3) Cloudflare quick tunnel to the GATEWAY only (never to port 3000)
$cf = (Get-ChildItem 'C:\Program Files (x86)\cloudflared', 'C:\Program Files\cloudflared' -Filter cloudflared.exe -ErrorAction SilentlyContinue | Select-Object -First 1).FullName
if (-not $cf) { throw 'cloudflared not installed: winget install --id Cloudflare.cloudflared' }
Start-Process $cf -ArgumentList 'tunnel', '--url', 'http://localhost:8787' -RedirectStandardError "$logs\tunnel.err" -RedirectStandardOutput "$logs\tunnel.out" -WindowStyle Hidden
$url = $null; $end = (Get-Date).AddSeconds(90)
while ((Get-Date) -lt $end -and -not $url) { Start-Sleep 2; if (Test-Path "$logs\tunnel.err") { $m = [regex]::Match((Get-Content "$logs\tunnel.err" -Raw), 'https://[a-z0-9-]+\.trycloudflare\.com'); if ($m.Success) { $url = $m.Value } } }
if (-not $url) { throw 'Tunnel did not publish a URL; see demo-logs\tunnel.err' }
Write-Host "`nDEMO IS LIVE`n  app (private):  http://localhost:3000`n  public URL:     $url`n  logs:           $logs"
$url | Set-Content "$logs\public-url.txt"
