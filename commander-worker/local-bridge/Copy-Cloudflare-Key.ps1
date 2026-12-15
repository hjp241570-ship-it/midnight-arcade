$ErrorActionPreference = 'Stop'
# Select built-in modules from this PowerShell installation, even when launched from PowerShell 7.
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Management\Microsoft.PowerShell.Management.psd1') -ErrorAction Stop
Import-Module ($PSHOME + '\Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -ErrorAction Stop
$secretPath = Join-Path $PSScriptRoot 'state\secret.dpapi'
if (-not (Test-Path -LiteralPath $secretPath)) { throw '请先运行 install.ps1 -GenerateSecret 生成配对密钥。' }
$secure = ConvertTo-SecureString ([IO.File]::ReadAllText($secretPath))
$pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    Set-Clipboard -Value ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer))
} finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
}
Write-Host '配对密钥已复制到剪贴板，没有显示在屏幕上。'
Write-Host '请在 Cloudflare -> commander-worker -> Settings -> Variables and Secrets 添加：'
Write-Host '类型：Secret；名称：LOCAL_IMAGE_SECRET；值：直接粘贴。保存并部署。'
Write-Host '不要把密钥粘贴到聊天或浏览器地址栏。'