# Repro-only: run one bun test command N times, keep the log of every failing iteration.
param(
  [Parameter(Mandatory = $true)][string]$Lane,
  [Parameter(Mandatory = $true)][int]$Iterations,
  [Parameter(Mandatory = $true)][string]$TestArgs
)
$out = Join-Path $env:RUNNER_TEMP "w3-logs"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$fails = 0
for ($i = 1; $i -le $Iterations; $i++) {
  $log = Join-Path $out "$Lane-$i.log"
  $started = Get-Date
  $argv = $TestArgs -split ' '
  & bun test @argv *> $log
  $code = $LASTEXITCODE
  $secs = [int]((Get-Date) - $started).TotalSeconds
  if ($code -ne 0) {
    $fails++
    Copy-Item $log (Join-Path $out "FAIL-$Lane-$i.log")
  } else {
    Remove-Item $log -Force
  }
  Write-Output "W3_ITER lane=$Lane i=$i code=$code secs=$secs"
}
Write-Output "W3_LANE_DONE lane=$Lane iterations=$Iterations fails=$fails"
