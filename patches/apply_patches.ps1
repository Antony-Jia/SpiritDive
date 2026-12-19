# Apply SpiritDive local patches and custom files onto fresh clones of:
#   - llama.cpp-omni (base commit: a64932ec615e1463158129feaf2f0752d0c07a2e)
#   - MiniCPM-o-Demo (base commit: 9af4308a93ca889ddf5c7c7bde1bcfbb6ff9b147, branch: Comni)

$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot

$LlamaDir = Join-Path $Root "llama.cpp-omni"
$DemoDir  = Join-Path $Root "MiniCPM-o-Demo"

if (-not (Test-Path $LlamaDir)) { throw "Missing $LlamaDir — clone OpenBMB/llama.cpp-omni first." }
if (-not (Test-Path $DemoDir))  { throw "Missing $DemoDir — clone OpenBMB/MiniCPM-o-Demo (branch Comni) first." }

Write-Host "[1/3] Applying llama.cpp-omni patch..." -ForegroundColor Cyan
$LlamaPatch = Join-Path $PSScriptRoot "llama.cpp-omni\spiritdive.patch"
git -C $LlamaDir apply --check $LlamaPatch
git -C $LlamaDir apply $LlamaPatch

Write-Host "[2/3] Applying MiniCPM-o-Demo patch..." -ForegroundColor Cyan
$DemoPatch = Join-Path $PSScriptRoot "MiniCPM-o-Demo\spiritdive.patch"
git -C $DemoDir apply --check $DemoPatch
git -C $DemoDir apply $DemoPatch

Write-Host "[3/3] Copying custom files into MiniCPM-o-Demo..." -ForegroundColor Cyan
$SrcFiles = Join-Path $PSScriptRoot "MiniCPM-o-Demo\files"
Copy-Item (Join-Path $SrcFiles "*") $DemoDir -Recurse -Force

Write-Host "Done! Rebuild llama-omni-server with -DGGML_CUDA=ON -DLLAMA_OPENSSL=OFF, then run start_voice.bat." -ForegroundColor Green
