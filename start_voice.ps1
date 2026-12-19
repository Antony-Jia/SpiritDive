param(
    [switch]$Http,
    [ValidateSet("zh", "en")]
    [string]$Lang = "zh",
    [switch]$NoOpen
)

$ErrorActionPreference = "Stop"

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$DemoDir = Join-Path $RootDir "MiniCPM-o-Demo"
$VenvPy  = Join-Path $RootDir ".venv\Scripts\python.exe"
$TmpDir  = Join-Path $DemoDir "tmp"
New-Item -ItemType Directory -Force -Path $TmpDir | Out-Null

# Read ports from config.json
$Cfg = Get-Content (Join-Path $DemoDir "config.json") -Raw | ConvertFrom-Json
$GatewayPort = [int]$Cfg.service.gateway_port
$WorkerPort  = [int]$Cfg.service.worker_base_port
$CppPort     = [int]$Cfg.cpp_backend.cpp_server_port
$Proto       = if ($Http) { "http" } else { "https" }
$GatewayUrl  = "${Proto}://localhost:${GatewayPort}"

# Avoid stale system proxy interfering with localhost health checks
$env:NO_PROXY = "localhost,127.0.0.1"
$env:no_proxy = "localhost,127.0.0.1"

# Make CUDA DLLs available if present
$CudaBin = "C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.1\bin\x64"
if (-not (Test-Path $CudaBin)) {
    $CudaBin = "C:\Program Files\NVIDIA GPU Computing Toolkit\CUDA\v13.1\bin"
}
if ((Test-Path $CudaBin) -and ($env:PATH -notlike "*$CudaBin*")) {
    $env:PATH = "$CudaBin;$env:PATH"
}

Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "  MiniCPM-o 4.5 (Q4_K_M) Voice Service Launcher" -ForegroundColor Cyan
Write-Host "==================================================" -ForegroundColor Cyan
Write-Host "  Gateway:      $GatewayUrl"
Write-Host "  Audio Duplex: $GatewayUrl/audio_duplex"
Write-Host "  Worker:       http://127.0.0.1:$WorkerPort"
Write-Host "  C++ Engine:   http://127.0.0.1:$CppPort"
Write-Host "  Language:     $Lang"
Write-Host "==================================================" -ForegroundColor Cyan

# Stop any previous instance cleanly
& (Join-Path $RootDir "stop_voice.ps1") -Quiet

# Start Worker
$env:PYTHONPATH = $DemoDir
$env:CUDA_VISIBLE_DEVICES = "0"
$WorkerLog = Join-Path $TmpDir "worker_0.log"
$WorkerErr = Join-Path $TmpDir "worker_0.err.log"
$WorkerProc = Start-Process -FilePath $VenvPy `
    -ArgumentList "worker.py", "--port", "$WorkerPort", "--gpu-id", "0", "--worker-index", "0" `
    -WorkingDirectory $DemoDir `
    -RedirectStandardOutput $WorkerLog `
    -RedirectStandardError $WorkerErr `
    -WindowStyle Hidden `
    -PassThru
$WorkerProc.Id | Set-Content (Join-Path $TmpDir "worker_0.pid")
Write-Host "[Worker] Started (PID $($WorkerProc.Id)), waiting for model load (~20-90s)..."

$Ready = $false
for ($i = 0; $i -lt 150; $i++) {
    if ($WorkerProc.HasExited) {
        Write-Host "[Worker] EXITED unexpectedly! Check logs:" -ForegroundColor Red
        Write-Host "  $WorkerLog"
        Write-Host "  $WorkerErr"
        exit 1
    }
    try {
        $resp = Invoke-RestMethod -Uri "http://127.0.0.1:$WorkerPort/health" -TimeoutSec 2 -NoProxy
        if ($resp.model_loaded -eq $true) {
            $Ready = $true
            Write-Host "[Worker] Ready! (http://127.0.0.1:$WorkerPort)" -ForegroundColor Green
            break
        }
    } catch {
        # Fallback for PowerShell versions without -NoProxy
        try {
            $raw = & curl.exe -s --noproxy "*" --max-time 2 "http://127.0.0.1:$WorkerPort/health"
            if ($raw -and $raw -match '"model_loaded"\s*:\s*true') {
                $Ready = $true
                Write-Host "[Worker] Ready! (http://127.0.0.1:$WorkerPort)" -ForegroundColor Green
                break
            }
        } catch {}
    }
    Start-Sleep -Seconds 2
}

if (-not $Ready) {
    Write-Host "[Worker] Timeout waiting for readiness. Check $WorkerLog and $WorkerErr" -ForegroundColor Red
    exit 1
}

# Start Gateway
$GwArgs = @("gateway.py", "--port", "$GatewayPort", "--workers", "localhost:$WorkerPort", "--lang", "$Lang")
if ($Http) { $GwArgs += "--http" }
$GwLog = Join-Path $TmpDir "gateway.log"
$GwErr = Join-Path $TmpDir "gateway.err.log"
$GwProc = Start-Process -FilePath $VenvPy `
    -ArgumentList $GwArgs `
    -WorkingDirectory $DemoDir `
    -RedirectStandardOutput $GwLog `
    -RedirectStandardError $GwErr `
    -WindowStyle Hidden `
    -PassThru
$GwProc.Id | Set-Content (Join-Path $TmpDir "gateway.pid")
Start-Sleep -Seconds 2

$GwOk = $false
for ($i = 0; $i -lt 15; $i++) {
    $raw = & curl.exe -sk --noproxy "*" --max-time 2 "$GatewayUrl/health"
    if ($raw -and $raw -match 'ok|healthy|status') {
        $GwOk = $true
        break
    }
    Start-Sleep -Seconds 1
}

if ($GwOk) {
    Write-Host "[Gateway] Ready! ($GatewayUrl)" -ForegroundColor Green
} else {
    Write-Host "[Gateway] Still starting or check $GwErr" -ForegroundColor Yellow
}

Write-Host ""
Write-Host "Open in browser:" -ForegroundColor Cyan
Write-Host "  Home:         $GatewayUrl/"
Write-Host "  Audio Duplex: $GatewayUrl/audio_duplex"
Write-Host "  Stop service: .\stop_voice.ps1"
Write-Host ""
Write-Host "Logs: $TmpDir"
