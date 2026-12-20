param([switch]$CheckChat)
$ErrorActionPreference = 'Stop'
# Select built-in modules from this PowerShell installation, even when launched from PowerShell 7.
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1') -ErrorAction Stop
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
$bridgeDir = $PSScriptRoot
$comfyPython = 'D:\ComfyUI-官方\ComfyUI_windows_portable\python_embeded\python.exe'
$secretPath = Join-Path $bridgeDir 'state\secret.dpapi'
$previousSecret = $env:LOCAL_IMAGE_SECRET
try {
    if (-not $env:LOCAL_IMAGE_SECRET) {
        if (-not (Test-Path -LiteralPath $secretPath)) { throw '请先运行 install.ps1 配置 LOCAL_IMAGE_SECRET。' }
        $secure = ConvertTo-SecureString ([IO.File]::ReadAllText($secretPath))
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
        try { $env:LOCAL_IMAGE_SECRET = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer) }
        finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer) }
    }
    if (-not (Test-Path -LiteralPath $comfyPython)) { throw '未找到 ComfyUI 便携 Python，请更新 start.ps1 中的路径。' }
    Set-Location -LiteralPath $bridgeDir
    $scriptName = if ($CheckChat) { 'local_chat_probe.py' } else { 'bridge.py' }
    & $comfyPython -B -s -X utf8 (Join-Path $bridgeDir $scriptName)
    $bridgeExit = $LASTEXITCODE
} finally {
    $env:LOCAL_IMAGE_SECRET = $previousSecret
    $previousSecret = $null
}
exit $bridgeExit
