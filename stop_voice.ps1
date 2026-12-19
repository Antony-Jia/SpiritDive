param(
    [switch]$Quiet
)

$RootDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$TmpDir  = Join-Path $RootDir "MiniCPM-o-Demo\tmp"

foreach ($pidFile in @("gateway.pid", "worker_0.pid")) {
    $p = Join-Path $TmpDir $pidFile
    if (Test-Path $p) {
        $procId = (Get-Content $p -ErrorAction SilentlyContinue | Select-Object -First 1)
        if ($procId -match '^\d+$') {
            Stop-Process -Id ([int]$procId) -Force -ErrorAction SilentlyContinue
            if (-not $Quiet) { Write-Host "Stopped $pidFile (PID $procId)" }
        }
        Remove-Item $p -Force -ErrorAction SilentlyContinue
    }
}

foreach ($name in @("llama-omni-server", "llama-server")) {
    $procs = Get-Process -Name $name -ErrorAction SilentlyContinue
    foreach ($proc in $procs) {
        Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
        if (-not $Quiet) { Write-Host "Stopped $name (PID $($proc.Id))" }
    }
}
