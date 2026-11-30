$env:CAMPS_SMTP_HOST = Read-Host "SMTP-Host"
$env:CAMPS_SMTP_PORT = Read-Host "SMTP-Port"
$env:CAMPS_SMTP_USER = Read-Host "SMTP-Benutzername"
$env:CAMPS_SMTP_FROM = Read-Host "Absenderadresse"

$securePassword = Read-Host "SMTP-Passwort" -AsSecureString
$passwordPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
try {
    $env:CAMPS_SMTP_PASSWORD = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordPointer)
}
finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordPointer)
    $securePassword.Dispose()
}
