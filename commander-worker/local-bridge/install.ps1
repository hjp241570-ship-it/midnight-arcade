param([switch]$GenerateSecret)
$ErrorActionPreference = 'Stop'
# Select built-in modules from this PowerShell installation, even when launched from PowerShell 7.
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1') -ErrorAction Stop
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
$bridgeDir = $PSScriptRoot
$stateDir = Join-Path $bridgeDir 'state'
$secretPath = Join-Path $stateDir 'secret.dpapi'
New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
if ($GenerateSecret) {
    $randomBytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($randomBytes) } finally { $rng.Dispose() }
    $plain = [BitConverter]::ToString($randomBytes).Replace('-', '').ToLowerInvariant()
    $secure = ConvertTo-SecureString -String $plain -AsPlainText -Force
    Set-Clipboard -Value $plain
    $plain = $null
} else {
    $secure = Read-Host '粘贴 Cloudflare Worker 的 LOCAL_IMAGE_SECRET（隐藏输入；不要发到聊天）' -AsSecureString
}
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $verify = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
    if ($verify.Length -lt 32 -or $verify -match '\s') { throw '密钥至少 32 位，且不能含空格或换行。' }
} finally {
    $verify = $null
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
$encrypted = ConvertFrom-SecureString -SecureString $secure
[IO.File]::WriteAllText($secretPath, $encrypted, [Text.Encoding]::ASCII)
$grant = '*' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value + ':(OI)(CI)F'
$aclResult = & icacls.exe $stateDir '/grant:r' $grant '/inheritance:r' 2>&1
if ($LASTEXITCODE -ne 0) { throw '无法保护本地密钥目录权限。' }
Write-Host '密钥已用当前 Windows 用户的 DPAPI 加密保存，不写入明文环境变量。'
if ($GenerateSecret) {
    Write-Host '新密钥已复制到剪贴板。请直接粘贴到 Cloudflare Worker 的 LOCAL_IMAGE_SECRET；不要粘贴到聊天。'
}
Write-Host '保持 ComfyUI 运行，然后双击 Start-Bridge.cmd。'