param([string]$Path = 'D:\STUDY\College\mine\olay')
$ErrorActionPreference = 'Continue'
$r = Get-ChildItem -Path $Path -Recurse -Attributes ReparsePoint -Force -ErrorAction SilentlyContinue
Write-Output ("TOTAL=" + $r.Count)
foreach ($i in $r) {
  $t = ($i.Target -join ';')
  Write-Output ($i.FullName + " | " + $i.LinkType + " | " + $t)
}
