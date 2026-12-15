[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$OutputDirectory, [switch]$ValidateOnly)
$ErrorActionPreference = 'Stop'
if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT -or $PSVersionTable.PSVersion.Major -lt 5) { throw 'Windows PowerShell 5.1 or newer on Windows is required.' }
# A caller launched from PowerShell 7 can inherit its PSModulePath. Import this
# runtime's inbox modules explicitly rather than loading incompatible PS7 DLLs.
foreach ($module in @('Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Security', 'Microsoft.PowerShell.Utility')) {
    Import-Module (Join-Path $PSHOME ("Modules/" + $module + "/" + $module + '.psd1')) -ErrorAction Stop
}
$destination = [IO.Path]::GetFullPath($OutputDirectory)
# Reject junctions/symlinks in ancestors too, before touching the destination.
$ancestor = $destination
while ($ancestor) {
    if ((Test-Path -LiteralPath $ancestor) -and ((Get-Item -LiteralPath $ancestor -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Identity path cannot traverse a reparse point.' }
    $parent = [IO.Directory]::GetParent($ancestor)
    $ancestor = if ($parent) { $parent.FullName } else { $null }
}
if ($ValidateOnly) {
    $owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
    foreach ($item in @($destination, (Join-Path $destination 'identity.pfx'))) {
        if (-not (Test-Path -LiteralPath $item)) { throw 'Local identity is incomplete.' }
        if ((Get-Item -LiteralPath $item -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Identity path cannot be a reparse point.' }
        $existingAcl = Get-Acl -LiteralPath $item
        $rules = @($existingAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
        if (-not $existingAcl.AreAccessRulesProtected -or $existingAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $owner.Value -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $owner.Value -or $rules[0].AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $rules[0].FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl) { throw 'Identity directory and private key must retain their protected owner-only ACL.' }
    }
    [pscustomobject]@{ownerOnlyAcl = $true} | ConvertTo-Json -Compress
    return
}
if (Test-Path -LiteralPath $destination) {
    if ((Get-ChildItem -LiteralPath $destination -Force | Measure-Object).Count -ne 0) { throw 'Output directory must be empty; existing identities are never overwritten.' }
} else { [IO.Directory]::CreateDirectory($destination) | Out-Null }
if ((Get-Item -LiteralPath $destination -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Output directory cannot be a reparse point.' }

# Set a protected owner-only directory ACL before creating any private material.
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($owner)
$acl.SetAccessRuleProtection($true, $false)
$rule = [Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath $destination -AclObject $acl

$key = [Security.Cryptography.RSACng]::new(3072)
$certificate = $null
try {
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new('CN=sapi-alpha.local', $key, [Security.Cryptography.HashAlgorithmName]::SHA256, [Security.Cryptography.RSASignaturePadding]::Pkcs1)
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new([Security.Cryptography.X509Certificates.X509KeyUsageFlags]::DigitalSignature, $true))
    $purposes = [Security.Cryptography.OidCollection]::new()
    $purposes.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1')) | Out-Null
    $purposes.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.2')) | Out-Null
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($purposes, $true))
    $san = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $san.AddDnsName('sapi-alpha.local')
    $request.CertificateExtensions.Add($san.Build($true))
    $certificate = $request.CreateSelfSigned([DateTimeOffset]::UtcNow.AddMinutes(-5), [DateTimeOffset]::UtcNow.AddYears(1))
    $privatePath = Join-Path $destination 'identity.pfx'
    $publicPath = Join-Path $destination 'certificate.pem'
    # The PFX contains this machine's key and has no password. Only its owner can read it.
    $stream = [IO.File]::Open($privatePath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $privateBytes = $certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx, '')
        $stream.Write($privateBytes, 0, $privateBytes.Length)
    } finally { $stream.Dispose() }
    # ExportCertificatePem is unavailable on .NET Framework; only DER public
    # certificate bytes are encoded here, never the PFX/private key.
    $base64 = [Convert]::ToBase64String($certificate.Export([Security.Cryptography.X509Certificates.X509ContentType]::Cert), [Base64FormattingOptions]::InsertLineBreaks)
    $publicPem = "-----BEGIN CERTIFICATE-----`n" + $base64.Replace("`r`n", "`n") + "`n-----END CERTIFICATE-----`n"
    $stream = [IO.File]::Open($publicPath, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try { $publicBytes = [Text.UTF8Encoding]::new($false).GetBytes($publicPem); $stream.Write($publicBytes, 0, $publicBytes.Length) }
    finally { $stream.Dispose() }
    $privateAcl = [Security.AccessControl.FileSecurity]::new()
    $privateAcl.SetOwner($owner)
    $privateAcl.SetAccessRuleProtection($true, $false)
    $privateAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($owner, 'FullControl', 'Allow'))
    Set-Acl -LiteralPath $privatePath -AclObject $privateAcl
    [pscustomobject]@{identityPath = $privatePath; publicCertificatePath = $publicPath; serverName = 'sapi-alpha.local'; privateKeyExportedElsewhere = $false} | ConvertTo-Json -Compress
} finally {
    if ($certificate) { $certificate.Dispose() }
    $key.Dispose()
}
