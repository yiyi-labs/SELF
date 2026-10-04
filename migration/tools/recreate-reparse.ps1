$ErrorActionPreference = 'Continue'
# Recreate S's reparse points inside D, pointing only at D-internal targets.
# Junctions (no admin needed). Dir symlinks: try SymbolicLink, fallback to materializing the target copy.
# File symlinks (venv python shims): materialize as plain file copies of their targets.
$root = 'D:\STUDY\College\mine\olay_harmony'
$log = @()

function AddJunction($link, $target) {
  if (Test-Path -LiteralPath $link) { $script:log += "SKIP junction exists: $link"; return }
  if (!(Test-Path -LiteralPath $target)) { $script:log += "FAIL junction target missing: $target"; return }
  New-Item -ItemType Junction -Path $link -Target $target | Out-Null
  $script:log += "JUNCTION OK: $link -> $target"
}

AddJunction "$root\entry\oh_modules\libself_native.so" "$root\entry\src\main\cpp\types\libself_native"
AddJunction "$root\oh_modules\@ohos\hypium" "$root\oh_modules\.ohpm\@ohos+hypium@1.0.25\oh_modules\@ohos\hypium"
AddJunction "$root\oh_modules\.ohpm\oh_modules\@ohos\hypium" "$root\oh_modules\.ohpm\@ohos+hypium@1.0.25\oh_modules\@ohos\hypium"

# Dir symlink with relative target inside backend\.sources
$ro = "$root\backend\.sources\integrated-components-v2-20260928-e\rectified_observations"
if (!(Test-Path -LiteralPath $ro)) {
  $roTarget = "$root\backend\.sources\integrated-components-v2-20260928-b\rectified_observations"
  if (Test-Path -LiteralPath $roTarget) {
    try {
      New-Item -ItemType SymbolicLink -Path $ro -Target "..\integrated-components-v2-20260928-b\rectified_observations" | Out-Null
      $log += "SYMLINK OK: $ro -> ..\integrated-components-v2-20260928-b\rectified_observations"
    } catch {
      Copy-Item -LiteralPath $roTarget -Destination $ro -Recurse
      $log += "SYMLINK FAILED ($($_.Exception.Message)); MATERIALIZED copy at $ro"
    }
  } else { $log += "FAIL: symlink target source missing: $roTarget" }
} else { $log += "SKIP: $ro exists" }

# venv lib64 -> lib (dir symlink): materialize as directory copy (venv is never executed from D)
$lib64 = "$root\backend\.sources\tools\da3-3d835ec\venv\lib64"
$libSrc = "$root\backend\.sources\tools\da3-3d835ec\venv\lib"
if ((Test-Path -LiteralPath $libSrc) -and !(Test-Path -LiteralPath $lib64)) {
  Copy-Item -LiteralPath $libSrc -Destination $lib64 -Recurse
  $log += "MATERIALIZED dir copy: $lib64 (from lib)"
} else { $log += "SKIP/FAIL: $lib64 / $libSrc" }

# venv python shims: copy python3.10 real binary bytes over the shim names
$binDir = "$root\backend\.sources\tools\da3-3d835ec\venv\bin"
$realPy = "$binDir\python3.10"
if (Test-Path -LiteralPath $realPy) {
  foreach ($n in @('python','python3')) {
    $p = Join-Path $binDir $n
    if (!(Test-Path -LiteralPath $p)) { Copy-Item -LiteralPath $realPy -Destination $p; $log += "MATERIALIZED file copy: $p" }
    else { $log += "SKIP: $p exists" }
  }
} else { $log += "NOTE: $realPy missing (S may not have real binary either)" }

# component_masks: report only; original was a reparse point with unresolved LinkType
$cm = "$root\backend\.sources\integrated-components-v2-20260928-e\component_masks"
$log += "component_masks in D: $(Test-Path -LiteralPath $cm) (source was reparse with empty LinkType; inspect separately)"

$log | Out-File -FilePath "$root\migration\reparse-recreate.log" -Encoding utf8
$log | ForEach-Object { Write-Output $_ }
