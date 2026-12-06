# Puts a double-clickable "lazy npm manager" shortcut (with icon.ico) on your Desktop. Run: powershell -File shortcut.ps1
$lnk = (New-Object -ComObject WScript.Shell).CreateShortcut("$([Environment]::GetFolderPath('Desktop'))\lazy npm manager.lnk")
$lnk.TargetPath = (Get-Command node).Source
$lnk.Arguments = "`"$PSScriptRoot\server.js`""
$lnk.WorkingDirectory = $PSScriptRoot
$lnk.IconLocation = "$PSScriptRoot\icon.ico"
$lnk.WindowStyle = 7 # minimized; the UI lives in the browser
$lnk.Save()
