# run_all_experiments.ps1
# Complete automation suite for Identity Bridge Research Objectives
Write-Host "=== [START] Identity Bridge: Full Research Suite ===" -ForegroundColor White -BackgroundColor Blue

# 1. Environment Setup
$root = Split-Path -Parent $MyInvocation.MyCommand.Definition
Set-Location $root

# Ensure the archive directory exists to prevent data loss
$archiveRoot = Join-Path $root "../archive"
if (!(Test-Path $archiveRoot)) {
    New-Item -ItemType Directory -Path $archiveRoot | Out-Null
    Write-Host "Created Archive Root at: $archiveRoot" -ForegroundColor Gray
}

$timestamp = Get-Date -Format "yyyyMMdd_HHmmss"
$batchFolder = Join-Path $archiveRoot "batch_$timestamp"
New-Item -ItemType Directory -Path $batchFolder | Out-Null

$resultsRoot = Join-Path $root "results"

# ---------------------------------------------------------
# EXPERIMENT 1: SCALING (Objective 3: Scalability)
# ---------------------------------------------------------
Write-Host "`n[1/3] Running Scaling Experiment..." -ForegroundColor Cyan
# This script measures verification latency under high request volume
powershell -ExecutionPolicy Bypass -File .\run_experiment.ps1 -Requests 1000 -Concurrency 20

# Identify and move the latest scaling result to the batch archive
$latestScaling = Get-ChildItem -Directory $resultsRoot | 
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latestScaling) {
    Copy-Item -Recurse -Force $latestScaling.FullName (Join-Path $batchFolder "scaling")
    Write-Host "Scaling results archived." -ForegroundColor Gray
}

# ---------------------------------------------------------
# EXPERIMENT 2: FEDERATION (Objective 1: Identity Verification)
# ---------------------------------------------------------
Write-Host "`n[2/3] Running Federation Experiment..." -ForegroundColor Cyan
# This triggers circular migration tests across multiple spawned nodes
powershell -ExecutionPolicy Bypass -File .\run_multi.ps1

# Archive the federation-specific output folder
$latestFed = Get-ChildItem -Directory $resultsRoot | 
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latestFed -and $latestFed.Name -like "sweep_*") {
    Copy-Item -Recurse -Force $latestFed.FullName (Join-Path $batchFolder "federation")
    Write-Host "Federation results archived." -ForegroundColor Gray
}

# ---------------------------------------------------------
# EXPERIMENT 3: CHAIN DEPTH (Objective 2: Prototype Evaluation)
# ---------------------------------------------------------
Write-Host "`n[3/3] Running Chain Depth Benchmark..." -ForegroundColor Cyan
# This measures latency as a function of identity migration history length
powershell -ExecutionPolicy Bypass -File .\run_chain_benchmark.ps1

$latestChain = Get-ChildItem -Directory $resultsRoot | 
    Sort-Object LastWriteTime -Descending | Select-Object -First 1
if ($latestChain -and $latestChain.Name -like "chain_*") {
    Copy-Item -Recurse -Force $latestChain.FullName (Join-Path $batchFolder "chain")
    Write-Host "Chain benchmark results archived." -ForegroundColor Gray
}

# ---------------------------------------------------------
# COMPLETION
# ---------------------------------------------------------
Write-Host "`n=== [COMPLETE] ALL RESEARCH EXPERIMENTS FINISHED ===" -ForegroundColor Green
Write-Host "Consolidated Batch Results: $batchFolder" -ForegroundColor Yellow

# Automatically open the batch folder for analysis
Invoke-Item $batchFolder