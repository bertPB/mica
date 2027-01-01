#Requires -Version 5.1
<#
.SYNOPSIS
Creates a Hyper-V virtual machine with Windows 11 in which mica agents work.

.DESCRIPTION
Run it in Windows PowerShell as administrator. It can be run again at any time: it goes on where it
stopped and leaves finished steps alone. README.md, next to this file, explains the choices.

.PARAMETER RunnerPath
Where mica-runner.exe is on this PC. Default: next to this script. Run the script again with a newer
file to update the runner in the VM.

.PARAMETER IsoPath
A Windows 11 ISO from Microsoft. Without it, the script downloads the evaluation version.

.PARAMETER Edition
The edition to install when the ISO holds more than one, for example "Windows 11 Pro".

.PARAMETER VMName
The name of the virtual machine in Hyper-V.

.PARAMETER Path
The folder for the virtual machine, its disk and the downloaded ISO.

.PARAMETER ProcessorCount
Virtual processors. Default: a third of what the PC has, between 2 and 8.

.PARAMETER MemoryGB
The most memory the VM may take. It gives back what it does not use.

.PARAMETER DiskGB
The most the VM's disk can grow to. The file starts small.

.PARAMETER NoAutoStart
Do not start the VM together with the PC. Only used while the VM is being set up.

.PARAMETER Pair
Pair the runner again, for example after its device was removed in mica.

.PARAMETER Rebuild
Delete the VM this script made, with everything in it, and make a new one. Asks first.

.EXAMPLE
powershell -ExecutionPolicy Bypass -File .\Setup-MicaVm.ps1
#>
[CmdletBinding()]
param(
    [string]$RunnerPath,
    [string]$IsoPath,
    [string]$Edition,
    [ValidatePattern('^[A-Za-z0-9][A-Za-z0-9_-]{0,40}$')]
    [string]$VMName = 'mica-agent',
    [string]$Path = (Join-Path $env:SystemDrive 'mica-vm'),
    [ValidateRange(0, 64)]
    [int]$ProcessorCount = 0,
    [ValidateRange(4, 256)]
    [int]$MemoryGB = 8,
    [ValidateRange(64, 2048)]
    [int]$DiskGB = 128,
    [switch]$NoAutoStart,
    [switch]$Pair,
    [switch]$Rebuild
)

$ErrorActionPreference = 'Stop'

$GuestUser = 'mica'
$GuestComputer = 'mica-vm'
$CheckpointName = 'mica ready'
$OwnerNote = 'Made by Setup-MicaVm.ps1 for mica agents.'
$ScreenWidth = 1920
$ScreenHeight = 1080
$NeededSpaceGB = 60
$EvaluationPage = 'https://www.microsoft.com/en-us/evalcenter/download-windows-11-enterprise'
# The "ISO - Enterprise, 64-bit, English (United States)" link on that page.
$EvaluationIso = 'https://go.microsoft.com/fwlink/?LinkId=2382600&clcid=0x409&culture=en-us&country=us'
# The name of the Default Switch is translated on other language versions of Windows, its id is not.
$DefaultSwitchId = [guid]'c08cb7b8-9b3c-408e-8e30-5e16a3aeb444'

$Path = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path).TrimEnd('\')
if (-not (Split-Path $Path)) { throw 'Give -Path a folder, not a whole drive.' }
# Windows PowerShell 5.1 leaves $PSScriptRoot empty in the defaults of param().
if (-not $RunnerPath) { $RunnerPath = Join-Path $PSScriptRoot 'mica-runner.exe' }
$MachinePath = Join-Path $Path $VMName
$DiskPath = Join-Path $MachinePath "$VMName.vhdx"
$UnfinishedDiskPath = Join-Path $MachinePath "$VMName.unfinished.vhdx"
$CredentialPath = Join-Path $env:LOCALAPPDATA "mica-vm\$VMName.credential.xml"
$FailedSettings = New-Object Collections.Generic.List[string]

function Write-Step([string]$Text) {
    Write-Host ''
    Write-Host "== $Text" -ForegroundColor Cyan
}

function Confirm-Choice([string]$Question) {
    (Read-Host "$Question (y/n)") -match '^\s*y'
}

function New-RandomPassword {
    $alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    $generator = [Security.Cryptography.RandomNumberGenerator]::Create()
    $bytes = New-Object byte[] 24
    do {
        $generator.GetBytes($bytes)
        $password = -join ($bytes | ForEach-Object { $alphabet[$_ -band 63] })
    } until ($password -cmatch '[A-Z]' -and $password -cmatch '[a-z]' -and $password -match '[0-9]')
    $password
}

# The language part stays English: custom languages on the PC can have ids the VM does not know.
function Get-KeyboardLayout([string]$InputTip) {
    if ($InputTip -match '^[0-9a-f]{4}:(0[0-9a-f]{7})$') { "0409:$($Matches[1])" } else { '0409:00000409' }
}

function New-UnattendXml([string]$Password, [string]$Language, [string]$Keyboard, [string]$TimeZone) {
    $escape = { param($Value) [Security.SecurityElement]::Escape($Value) }
    $component = 'processorArchitecture="amd64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS"'
    @"
<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
  <settings pass="specialize">
    <component name="Microsoft-Windows-Shell-Setup" $component>
      <ComputerName>$GuestComputer</ComputerName>
      <TimeZone>$(& $escape $TimeZone)</TimeZone>
    </component>
    <component name="Microsoft-Windows-SecureStartup-FilterDriver" $component>
      <PreventDeviceEncryption>true</PreventDeviceEncryption>
    </component>
    <component name="Microsoft-Windows-Deployment" $component>
      <RunSynchronous>
        <RunSynchronousCommand wcm:action="add">
          <Order>1</Order>
          <Path>reg.exe add HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System /v EnableLUA /t REG_DWORD /d 0 /f</Path>
        </RunSynchronousCommand>
      </RunSynchronous>
    </component>
  </settings>
  <settings pass="oobeSystem">
    <component name="Microsoft-Windows-International-Core" $component>
      <InputLocale>$Keyboard</InputLocale>
      <SystemLocale>$Language</SystemLocale>
      <UILanguage>$Language</UILanguage>
      <UserLocale>$Language</UserLocale>
    </component>
    <component name="Microsoft-Windows-Shell-Setup" $component>
      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>$GuestUser</Name>
            <Group>Administrators</Group>
            <Password>
              <Value>$(& $escape $Password)</Value>
              <PlainText>true</PlainText>
            </Password>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
    </component>
  </settings>
</unattend>
"@
}

function Assert-Computer {
    $identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    if (-not $identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'This window has no administrator rights. Right-click Windows PowerShell, choose "Run as administrator", and run the script there.'
    }
    $windowsEdition = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion').EditionID
    if ($windowsEdition -like 'Core*') {
        throw "Hyper-V needs Windows Pro, Enterprise or Education. This PC has the Home edition ($windowsEdition)."
    }
    $computer = Get-CimInstance Win32_ComputerSystem
    # Once a hypervisor runs, Windows no longer reports what the BIOS allows.
    if (-not $computer.HypervisorPresent) {
        $processor = Get-CimInstance Win32_Processor | Select-Object -First 1
        if (-not $processor.VirtualizationFirmwareEnabled) {
            throw 'Virtualization is turned off in the BIOS. Restart the PC, open the BIOS setup, turn on "SVM Mode" (AMD) or "Intel Virtualization Technology", and run this script again. If the PC uses BitLocker, have the recovery key at hand first.'
        }
        if (-not $processor.SecondLevelAddressTranslationExtensions) {
            throw 'This processor lacks second level address translation, which Hyper-V needs.'
        }
    }
    $totalGB = [math]::Round($computer.TotalPhysicalMemory / 1GB)
    if ($MemoryGB -gt $totalGB - 6) {
        throw "The VM may not take $MemoryGB GB of the $totalGB GB in this PC. Use a lower -MemoryGB."
    }
}

function Assert-Space([int]$NeededGB) {
    $drive = New-Object IO.DriveInfo ([IO.Path]::GetPathRoot($Path))
    if ($drive.DriveType -ne 'Fixed' -or $drive.DriveFormat -notin 'NTFS', 'ReFS') {
        throw "$Path must be on an internal NTFS drive. $($drive.Name) is $($drive.DriveType), $($drive.DriveFormat)."
    }
    $freeGB = [math]::Floor($drive.AvailableFreeSpace / 1GB)
    if ($freeGB -lt $NeededGB) {
        throw "Drive $($drive.Name) has $freeGB GB free and the setup needs $NeededGB GB. Free up space, or choose another drive with -Path."
    }
    Write-Host "Drive $($drive.Name) has $freeGB GB free. The VM's disk can grow to $DiskGB GB, plus the difference with the checkpoint."
}

function Request-Restart([string]$Reason) {
    Write-Host $Reason -ForegroundColor Yellow
    Write-Host 'After the restart, run this script again with the same options.'
    if (Confirm-Choice 'Restart the PC now? Save your work first.') { Restart-Computer }
}

# Returns whether Hyper-V is ready to use now.
function Enable-HyperV {
    $feature = Get-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All
    if (-not $feature) { throw 'This Windows does not offer Hyper-V.' }
    if ($feature.State -notin 'Enabled', 'EnablePending') {
        $hasVirtualBox = (Test-Path 'HKLM:\SOFTWARE\Oracle\VirtualBox') -or (Test-Path "$env:ProgramFiles\Oracle\VirtualBox\VirtualBox.exe")
        if ($hasVirtualBox) {
            Write-Host 'VirtualBox is installed. While Hyper-V is on, VirtualBox machines can run much slower, or not start.' -ForegroundColor Yellow
        }
        if (-not (Confirm-Choice 'Hyper-V is off. Turn it on?')) { return $false }
        Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Hyper-V-All -All -NoRestart | Out-Null
        Request-Restart 'Hyper-V is turned on after a restart.'
        return $false
    }
    if (-not (Get-CimInstance Win32_ComputerSystem).HypervisorPresent) {
        Write-Host 'Hyper-V is installed but does not run. Either the PC has not restarted yet, or something switched it off at startup, which some do for VirtualBox.'
        if (Confirm-Choice 'Let Hyper-V start together with Windows?') {
            & "$env:SystemRoot\System32\bcdedit.exe" /set hypervisorlaunchtype auto | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "bcdedit failed with code $LASTEXITCODE." }
            Request-Restart 'Hyper-V runs after a restart.'
        }
        return $false
    }
    if (-not (Get-Service vmms -ErrorAction SilentlyContinue)) {
        Request-Restart 'Hyper-V is turned on after a restart.'
        return $false
    }
    Start-Service vmms
    return $true
}

function Initialize-MachineFolder {
    New-Item -ItemType Directory -Path $MachinePath -Force | Out-Null
    # A new folder on C: is open to every user of the PC, and this one gets the ISO that is installed and
    # the disk with the VM's password. The two ids are Administrators and SYSTEM.
    & "$env:SystemRoot\System32\icacls.exe" $MachinePath /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed with code $LASTEXITCODE." }
}

function Get-WindowsIso {
    if ($IsoPath) {
        if (-not (Test-Path -LiteralPath $IsoPath -PathType Leaf)) { throw "There is no file at $IsoPath." }
        return (Resolve-Path -LiteralPath $IsoPath).ProviderPath
    }
    $target = Join-Path $MachinePath 'windows-11-enterprise-evaluation.iso'
    if (Test-Path -LiteralPath $target) { return $target }

    $manual = "Download the 64-bit English ISO of Windows 11 Enterprise yourself from $EvaluationPage and run this script again with -IsoPath <file>."
    try {
        $request = [Net.WebRequest]::Create($EvaluationIso)
        $request.Method = 'HEAD'
        $response = $request.GetResponse()
        $address = $response.ResponseUri
        $size = $response.ContentLength
        $response.Close()
    } catch {
        throw "Microsoft's download link did not answer: $($_.Exception.Message) $manual"
    }
    if ($address.Scheme -ne 'https' -or -not $address.Host.EndsWith('.microsoft.com') -or -not $address.AbsolutePath.EndsWith('.iso')) {
        throw "Microsoft's download link no longer leads to an ISO. $manual"
    }
    Write-Host "Downloading Windows 11 Enterprise Evaluation from Microsoft ($([math]::Round($size / 1GB, 1)) GB)."
    try {
        Start-BitsTransfer -Source $address.AbsoluteUri -Destination $target -DisplayName 'Windows 11 for the mica VM'
    } catch {
        throw "The download failed: $($_.Exception.Message) $manual"
    }
    $target
}

function Select-WindowsImage([string]$Wim) {
    $images = @(Get-WindowsImage -ImagePath $Wim)
    if ($Edition) {
        $chosen = @($images | Where-Object { $_.ImageName -eq $Edition })
    } else {
        $chosen = $images
    }
    if ($chosen.Count -ne 1) {
        throw "Choose what to install with -Edition. This ISO has: $(($images | ForEach-Object { '"' + $_.ImageName + '"' }) -join ', ')."
    }
    $image = Get-WindowsImage -ImagePath $Wim -Index $chosen[0].ImageIndex
    if ($image.InstallationType -ne 'Client' -or ([version]$image.Version).Build -lt 22000) {
        throw "$($image.ImageName) ($($image.Version)) is not Windows 11."
    }
    $image
}

# Gives a partition of the VM's disk a drive letter and makes sure it is not one of the PC's own drives.
function Add-DriveLetter($Partition) {
    $Partition | Add-PartitionAccessPath -AssignDriveLetter
    foreach ($attempt in 1..15) {
        $letter = [string](Get-Partition -DiskNumber $Partition.DiskNumber -PartitionNumber $Partition.PartitionNumber).DriveLetter
        if ($letter -match '^[A-Z]$') {
            if ((Get-Partition -DriveLetter $letter).DiskNumber -ne $Partition.DiskNumber) {
                throw "Drive $letter is not on the VM's disk."
            }
            return $letter
        }
        Start-Sleep -Seconds 1
    }
    throw "Windows gave the VM's disk no drive letter."
}

function Install-WindowsOnDisk([string]$Wim, $Image, [string]$Password) {
    $basicData = '{ebd0a0a2-b9e5-4433-87c0-68b6b72699c7}'
    $efiSystem = '{c12a7328-f81f-11d2-ba4b-00a0c93ec93b}'
    $reserved = '{e3c9e316-0b5c-4db8-817d-f92df00215ae}'

    New-VHD -Path $UnfinishedDiskPath -SizeBytes ($DiskGB * 1GB) -Dynamic | Out-Null
    Mount-VHD -Path $UnfinishedDiskPath
    try {
        $number = (Get-VHD -Path $UnfinishedDiskPath).DiskNumber
        if ($null -eq $number) { throw "The VM's new disk was not attached." }
        $disk = Get-Disk -Number $number
        # Everything below writes to this disk number, so be certain that it is the new, empty disk file.
        if ($disk.BusType -ne 'File Backed Virtual' -or $disk.PartitionStyle -ne 'RAW' -or $disk.Size -ne ($DiskGB * 1GB)) {
            throw "Disk $number is not the empty disk that was just made for the VM ($($disk.BusType), $($disk.PartitionStyle), $($disk.Size) bytes). Nothing was written to it."
        }
        Initialize-Disk -Number $number -PartitionStyle GPT

        # Same order as Microsoft's Convert-WindowsImage: format first, then mark as EFI system partition.
        $system = New-Partition -DiskNumber $number -Size 260MB -GptType $basicData
        Format-Volume -Partition $system -FileSystem FAT32 -Confirm:$false | Out-Null
        $system | Set-Partition -GptType $efiSystem
        if (-not (Get-Partition -DiskNumber $number | Where-Object { $_.GptType -eq $reserved })) {
            New-Partition -DiskNumber $number -Size 16MB -GptType $reserved | Out-Null
        }
        $windows = New-Partition -DiskNumber $number -UseMaximumSize -GptType $basicData
        Format-Volume -Partition $windows -FileSystem NTFS -NewFileSystemLabel 'Windows' -Confirm:$false | Out-Null

        $systemLetter = Add-DriveLetter $system
        $windowsLetter = Add-DriveLetter $windows

        Write-Host "Copying $($Image.ImageName) $($Image.Version) to the VM's disk. This takes several minutes."
        Expand-WindowsImage -ImagePath $Wim -Index $Image.ImageIndex -ApplyPath "${windowsLetter}:\" | Out-Null

        & "$env:SystemRoot\System32\bcdboot.exe" "${windowsLetter}:\Windows" /s "${systemLetter}:" /f UEFI | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "bcdboot failed with code $LASTEXITCODE." }

        $keyboard = Get-KeyboardLayout ([string](Get-WinUserLanguageList)[0].InputMethodTips[0])
        $unattend = New-UnattendXml -Password $Password -Language ([string]@($Image.Languages)[0] -replace '\s.*') -Keyboard $keyboard -TimeZone (Get-TimeZone).Id
        $panther = "${windowsLetter}:\Windows\Panther"
        New-Item -ItemType Directory -Path $panther -Force | Out-Null
        [IO.File]::WriteAllText("$panther\unattend.xml", $unattend)
    } finally {
        Dismount-VHD -Path $UnfinishedDiskPath
    }
}

function New-WindowsDisk([string]$Iso) {
    if (Test-Path -LiteralPath $UnfinishedDiskPath) {
        if ((Get-VHD -Path $UnfinishedDiskPath).Attached) { Dismount-VHD -Path $UnfinishedDiskPath }
        Remove-Item -LiteralPath $UnfinishedDiskPath
    }
    $wasMounted = (Get-DiskImage -ImagePath $Iso).Attached
    if (-not $wasMounted) { Mount-DiskImage -ImagePath $Iso -Access ReadOnly | Out-Null }
    try {
        $isoLetter = (Get-DiskImage -ImagePath $Iso | Get-Volume).DriveLetter
        $wim = "${isoLetter}:\sources\install.wim"
        if (-not (Test-Path -LiteralPath $wim)) {
            throw "$Iso has no sources\install.wim. Use an ISO from $EvaluationPage or https://www.microsoft.com/software-download/windows11, not one from the Media Creation Tool."
        }
        $image = Select-WindowsImage $wim
        Install-WindowsOnDisk -Wim $wim -Image $image -Password $GuestCredential.GetNetworkCredential().Password
    } finally {
        if (-not $wasMounted) { Dismount-DiskImage -ImagePath $Iso | Out-Null }
    }
    Move-Item -LiteralPath $UnfinishedDiskPath -Destination $DiskPath
}

function Get-GuestCredential {
    if (-not (Test-Path -LiteralPath $CredentialPath)) {
        throw "The password for $VMName is not in $CredentialPath. Run this script as the Windows user who made the VM, or choose another -VMName."
    }
    Import-Clixml -LiteralPath $CredentialPath
}

function New-GuestCredential {
    $password = (New-Object Net.NetworkCredential('', (New-RandomPassword))).SecurePassword
    $credential = New-Object Management.Automation.PSCredential($GuestUser, $password)
    New-Item -ItemType Directory -Path (Split-Path $CredentialPath) -Force | Out-Null
    # Export-Clixml encrypts the password with DPAPI: only this Windows user on this PC can read it.
    $credential | Export-Clixml -LiteralPath $CredentialPath
    $credential
}

# A VM that was renamed in Hyper-V still uses the disk. Attaching it to a second VM, or deleting it,
# would destroy that VM. With a checkpoint, the disk itself is the one of the first checkpoint.
function Assert-DiskNotInUse {
    foreach ($other in Get-VM | Where-Object Name -ne $VMName) {
        $disks = @(Get-VMHardDiskDrive -VM $other) + @(Get-VMSnapshot -VM $other | Get-VMHardDiskDrive)
        if ($disks | Where-Object Path -eq $DiskPath) {
            throw "The disk $DiskPath belongs to the VM $($other.Name). If you renamed the VM, give it back the name $VMName."
        }
    }
}

function Remove-MicaVm {
    if (-not $vm -and -not (Test-Path -LiteralPath $CredentialPath)) {
        throw "There is no VM called $VMName that this script made, so there is nothing to delete."
    }
    $files = @($DiskPath, $UnfinishedDiskPath)
    if ($vm) {
        # Changes since a checkpoint are in .avhdx files next to the disk.
        $files += @(Get-VMHardDiskDrive -VM $vm).Path
        $files += @(Get-VMSnapshot -VM $vm | Get-VMHardDiskDrive).Path
    }
    $files = @($files | Where-Object {
            $_ -and (Split-Path $_) -eq $MachinePath -and (Split-Path $_ -Leaf) -match "^$VMName(\.unfinished|_[0-9A-Fa-f-]{36})?\.a?vhdx$"
        } | Select-Object -Unique)
    Write-Host "This deletes the VM $VMName with everything in it, and these files:" -ForegroundColor Yellow
    ($files + $CredentialPath) | Where-Object { Test-Path -LiteralPath $_ } | ForEach-Object { Write-Host "  $_" }
    if ((Read-Host "Type $VMName to delete it") -cne $VMName) { throw 'Nothing was deleted.' }

    if ($vm) {
        if ($vm.State -notin 'Off', 'Saved') { Stop-VM -VM $vm -TurnOff -Force }
        Remove-VM -VM $vm -Force
    }
    foreach ($file in $files) {
        # Hyper-V may still be merging the checkpoint into the disk.
        $deadline = (Get-Date).AddMinutes(10)
        while (Test-Path -LiteralPath $file) {
            try { Remove-Item -LiteralPath $file } catch {
                if ((Get-Date) -gt $deadline) { throw }
                Start-Sleep -Seconds 5
            }
        }
    }
    if (Test-Path -LiteralPath $CredentialPath) { Remove-Item -LiteralPath $CredentialPath }
}

function Set-MicaVmSettings {
    $processors = $ProcessorCount
    if ($processors -eq 0) { $processors = [math]::Max(2, [math]::Min(8, [math]::Floor([Environment]::ProcessorCount / 3))) }
    $startAction = if ($NoAutoStart) { 'Nothing' } else { 'Start' }
    $settings = @{
        VM = $vm
        ProcessorCount = $processors
        DynamicMemory = $true
        MemoryMinimumBytes = 2GB
        MemoryStartupBytes = 4GB
        MemoryMaximumBytes = $MemoryGB * 1GB
        AutomaticStartAction = $startAction
        AutomaticStopAction = 'ShutDown'
        AutomaticCheckpointsEnabled = $false
        LockOnDisconnect = 'Off'
    }
    Set-VM @settings
    Set-VMVideo -VM $vm -ResolutionType Single -HorizontalResolution $ScreenWidth -VerticalResolution $ScreenHeight
    if (-not (Get-VMSecurity -VM $vm).TpmEnabled) {
        Set-VMKeyProtector -VM $vm -NewLocalKeyProtector
        Enable-VMTPM -VM $vm
    }
}

function Invoke-Guest([scriptblock]$Work, [object[]]$Arguments = @()) {
    Invoke-Command -VMName $VMName -Credential $GuestCredential -ScriptBlock $Work -ArgumentList $Arguments
}

# Returns what the test returned.
function Wait-Guest([string]$What, [int]$Minutes, [scriptblock]$Test) {
    $deadline = (Get-Date).AddMinutes($Minutes)
    $lastError = ''
    $isAnnounced = $false
    while ((Get-Date) -lt $deadline) {
        try {
            $result = Invoke-Guest $Test
            if ($result) { return $result }
            $lastError = ''
        } catch {
            $lastError = " Last error: $($_.Exception.Message)"
        }
        if (-not $isAnnounced) { Write-Host "Waiting until $What." }
        $isAnnounced = $true
        Start-Sleep -Seconds 5
    }
    throw "The VM took more than $Minutes minutes until $What.$lastError Look at its screen with: vmconnect localhost $VMName"
}

function Set-GuestMachine {
    Invoke-Guest $ConfigureMachine @($GuestUser, $GuestCredential.GetNetworkCredential().Password)
}

# Windows can turn the automatic sign-in off again, as its own setup did, and someone can sign out. Then no
# desktop ever comes, so this sets the sign-in again. It restarts the VM only when nobody is signed in,
# because a restart ends the work of agents.
function Wait-GuestDesktop {
    foreach ($isRepaired in $false, $true) {
        $state = Wait-Guest 'the desktop is signed in' 15 {
            $winlogon = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
            $signsIn = $winlogon.AutoAdminLogon -eq '1' -and $winlogon.DefaultUserName -eq $env:USERNAME
            # Windows runs its first setup as a temporary user, whose Explorer does not count.
            $owners = Get-CimInstance Win32_Process -Filter "Name = 'explorer.exe'" | Invoke-CimMethod -MethodName GetOwner
            $isSignedIn = $owners.User -contains $env:USERNAME
            # LogonUI is the sign-in and lock screen.
            $isCovered = [bool](Get-Process LogonUI -ErrorAction SilentlyContinue)
            # Shortly after a start the sign-in can still be on its way. The count of milliseconds since the
            # start turns negative after 25 days.
            $isLate = ([Environment]::TickCount -band [int]::MaxValue) -gt 10 * 60 * 1000
            if ($isSignedIn -and -not $signsIn) { 'off' }
            elseif ($isSignedIn -and -not $isCovered) { 'ready' }
            elseif (-not $isSignedIn -and $isCovered -and ($isLate -or -not $signsIn)) { 'signed out' }
        }
        if ($state -eq 'ready') { return }
        if ($isRepaired) { throw "The automatic sign-in of the VM does not work. Look at its screen with: vmconnect localhost $VMName" }
        Write-Host 'The automatic sign-in of the VM did not work. Setting it again.'
        Set-GuestMachine
        if ($state -eq 'signed out') {
            Stop-VM -VM $vm -Force
            Start-VM -VM $vm
        }
    }
}

function Restart-Guest {
    Stop-VM -VM $vm -Force
    # Only possible while the VM is off.
    try { Set-VMSecurity -VM $vm -VirtualizationBasedSecurityOptOut $true } catch {
        $FailedSettings.Add("No virtualization-based security: $($_.Exception.Message)")
    }
    Start-VM -VM $vm
    Wait-GuestDesktop
    Invoke-Guest { Remove-Item "$env:LOCALAPPDATA\Programs\mica-runner\restart" -ErrorAction SilentlyContinue }
}

$ConfigureMachine = {
    param($User, $Password)
    $ErrorActionPreference = 'Stop'

    $answers = "$env:SystemRoot\Panther", "$env:SystemRoot\System32\Sysprep"
    Get-ChildItem $answers -Recurse -File -Filter '*unattend*.xml' | Remove-Item -Force

    function Set-Value($Key, $Name, $Value, $Type = 'DWord') {
        if (-not (Test-Path $Key)) { New-Item -Path $Key -Force | Out-Null }
        New-ItemProperty -Path $Key -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
    }

    # Winlogon also reads the password from an LSA secret, which keeps it out of the readable registry:
    # https://learn.microsoft.com/windows/win32/secauthn/protecting-the-automatic-logon-password
    Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class AutoLogonSecret
{
    [StructLayout(LayoutKind.Sequential)]
    struct UnicodeString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }

    [StructLayout(LayoutKind.Sequential)]
    struct ObjectAttributes
    {
        public int Length; public IntPtr RootDirectory; public IntPtr ObjectName;
        public uint Attributes; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService;
    }

    [DllImport("advapi32.dll")]
    static extern uint LsaOpenPolicy(IntPtr system, ref ObjectAttributes attributes, uint access, out IntPtr policy);
    [DllImport("advapi32.dll")]
    static extern uint LsaStorePrivateData(IntPtr policy, ref UnicodeString key, ref UnicodeString data);
    [DllImport("advapi32.dll")]
    static extern int LsaNtStatusToWinError(uint status);
    [DllImport("advapi32.dll")]
    static extern uint LsaClose(IntPtr policy);

    static UnicodeString Make(string text)
    {
        UnicodeString result = new UnicodeString();
        result.Buffer = Marshal.StringToHGlobalUni(text);
        result.Length = (ushort)(text.Length * 2);
        result.MaximumLength = (ushort)(text.Length * 2 + 2);
        return result;
    }

    static void Check(uint status)
    {
        if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
    }

    public static void Store(string password)
    {
        const uint PolicyCreateSecret = 0x20;
        ObjectAttributes attributes = new ObjectAttributes();
        IntPtr policy;
        Check(LsaOpenPolicy(IntPtr.Zero, ref attributes, PolicyCreateSecret, out policy));
        UnicodeString key = Make("DefaultPassword");
        UnicodeString data = Make(password);
        try { Check(LsaStorePrivateData(policy, ref key, ref data)); }
        finally
        {
            Marshal.FreeHGlobal(key.Buffer);
            Marshal.ZeroFreeGlobalAllocUnicode(data.Buffer);
            LsaClose(policy);
        }
    }
}
'@
    [AutoLogonSecret]::Store($Password)
    $winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
    Set-Value $winlogon 'DefaultUserName' $User 'String'
    Set-Value $winlogon 'DefaultDomainName' $env:COMPUTERNAME 'String'
    Set-Value $winlogon 'AutoAdminLogon' '1' 'String'
    Remove-ItemProperty $winlogon -Name DefaultPassword, AutoLogonCount -ErrorAction SilentlyContinue
    # Local passwords expire after 42 days by default, and then the automatic sign-in stops.
    Set-LocalUser -Name $User -PasswordNeverExpires $true

    $system = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
    Set-Value $system 'InactivityTimeoutSecs' 0
    Set-Value $system 'EnableFirstLogonAnimation' 0
    Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization' 'NoLockScreen' 1
    Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE' 'DisablePrivacyExperience' 1
    # Also in $LightenWindows, for a VM that is already set up. A new one needs it before the first
    # sign-in, because that is when Windows starts to install updates.
    Set-Value 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU' 'NoAutoUpdate' 1
    # Through cmd, because a complaint from powercfg about what a VM does not support would end this block.
    foreach ($change in '/change monitor-timeout-ac 0', '/change standby-timeout-ac 0', '/hibernate off') {
        cmd.exe /c "powercfg.exe $change >nul 2>&1"
    }

    # An enhanced session is a remote desktop session: it takes the desktop away from the console and
    # leaves it locked. Without this service Hyper-V only offers the basic session, which shows the console.
    Set-Service -Name TermService -StartupType Disabled
}

$ConfigureUser = {
    $ErrorActionPreference = 'Stop'
    function Set-UserValue($Key, $Name, $Value, $Type) {
        if (-not (Test-Path $Key)) { New-Item -Path $Key -Force | Out-Null }
        New-ItemProperty -Path $Key -Name $Name -Value $Value -PropertyType $Type -Force | Out-Null
    }
    Set-UserValue 'HKCU:\Control Panel\Desktop' 'ScreenSaveActive' '0' 'String'
    Set-UserValue 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Policies\System' 'DisableLockWorkstation' 1 'DWord'
    # No "Let's finish setting up your PC" screen over the desktop.
    Set-UserValue 'HKCU:\Software\Microsoft\Windows\CurrentVersion\UserProfileEngagement' 'ScoobeSystemSettingEnabled' 0 'DWord'
}

$RegisterRunner = {
    $ErrorActionPreference = 'Stop'
    $user = "$env:COMPUTERNAME\$env:USERNAME"
    $action = New-ScheduledTaskAction -Execute "$env:LOCALAPPDATA\Programs\mica-runner\mica-runner.exe" -Argument 'run' -WorkingDirectory $env:USERPROFILE
    # Task Scheduler's own restart setting is limited in count and only covers some failures. A trigger
    # every minute, ignored while the runner runs, brings it back whatever made it stop.
    $triggers = @(
        New-ScheduledTaskTrigger -AtLogOn -User $user
        New-ScheduledTaskTrigger -Once -At (Get-Date) -RepetitionInterval (New-TimeSpan -Minutes 1)
    )
    $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Highest
    # Priority 7, the default, would run every build below normal priority.
    $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -Priority 5 -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName 'mica-runner' -Action $action -Trigger $triggers -Principal $principal -Settings $settings -Force | Out-Null
}

# README.md lists what this changes and what it leaves alone on purpose.
$LightenWindows = {
    $ErrorActionPreference = 'Stop'
    $report = New-Object Collections.Generic.List[string]

    # The work returns something only when it changed something.
    function Invoke-Step($Name, $Work) {
        try {
            if (& $Work) {
                New-Item "$PSScriptRoot\restart" -ItemType File -Force | Out-Null
                $report.Add("Changed: $Name")
            }
        } catch {
            $report.Add("${Name}: $($_.Exception.Message)")
        }
    }
    function Get-Value($Key, $Name) {
        (Get-ItemProperty $Key -ErrorAction SilentlyContinue).$Name
    }
    function Set-Value($Key, $Name, $Value, $Type = 'DWord') {
        if (-not (Test-Path $Key)) { New-Item -Path $Key -Force | Out-Null }
        New-ItemProperty -Path $Key -Name $Name -Value $Value -PropertyType $Type -Force
    }

    $repositories = "$env:SystemDrive\Repos"
    Invoke-Step "The folder $repositories" {
        if (-not (Test-Path $repositories)) { New-Item -ItemType Directory -Path $repositories }
    }
    Invoke-Step 'Defender skips the build folders' {
        $skipped = (Get-MpPreference).ExclusionPath
        $missing = @($repositories, "$env:USERPROFILE\.cargo", "$env:USERPROFILE\.rustup" | Where-Object { $_ -notin $skipped })
        if ($missing) { Add-MpPreference -ExclusionPath $missing; $true }
    }
    # By default Defender leaves the schedule to Windows Update, which is turned off below.
    Invoke-Step 'Defender updates itself every day' {
        if ((Get-MpPreference).SignatureUpdateInterval -ne 24) { Set-MpPreference -SignatureUpdateInterval 24; $true }
    }

    # mica-runner offers the screen only when exactly this file is here: pc/src/screen.rs has the same checksum.
    Invoke-Step 'agent-desktop 1.4.1, with which agents use the screen' {
        $driver = "$env:ProgramFiles\mica-screen\agent-desktop.exe"
        $checksum = '48A53A92809EA506985AE67D3961327474670964899307E0657CA65AE811192C'
        if ((Test-Path $driver) -and (Get-FileHash $driver).Hash -eq $checksum) { return }
        $ProgressPreference = 'SilentlyContinue'
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $folder = Split-Path $driver
        New-Item -ItemType Directory -Path $folder -Force | Out-Null
        $archive = "$folder\download.tar.gz"
        $unpacked = "$folder\download"
        try {
            Invoke-WebRequest 'https://github.com/vercel-labs/agent-desktop/releases/download/v1.4.1/agent-desktop-v1.4.1-x86_64-pc-windows-msvc.tar.gz' -OutFile $archive -UseBasicParsing
            New-Item -ItemType Directory -Path $unpacked -Force | Out-Null
            & "$env:SystemRoot\System32\tar.exe" -xzf $archive -C $unpacked
            if ($LASTEXITCODE -ne 0) { throw "tar failed with code $LASTEXITCODE." }
            $file = (Get-ChildItem $unpacked -Recurse -Filter 'agent-desktop.exe').FullName
            if ((Get-FileHash $file).Hash -ne $checksum) { throw 'The download is not the expected file, so it was not installed.' }
            Move-Item $file $driver -Force
        } finally {
            Remove-Item $archive, $unpacked -Recurse -Force -ErrorAction SilentlyContinue
        }
        $true
    }

    $policies = 'SOFTWARE\Policies\Microsoft'
    foreach ($policy in @(
            @('Windows updates only by hand', "HKLM:\$policies\Windows\WindowsUpdate\AU", 'NoAutoUpdate', 1),
            @('Store apps do not update themselves', "HKLM:\$policies\WindowsStore", 'AutoDownload', 2),
            @('Least diagnostic data', "HKLM:\$policies\Windows\DataCollection", 'AllowTelemetry', 0),
            @('No suggested apps', "HKLM:\$policies\Windows\CloudContent", 'DisableWindowsConsumerFeatures', 1),
            @('No tips', "HKLM:\$policies\Windows\CloudContent", 'DisableSoftLanding', 1),
            @('No welcome pages after updates', "HKCU:\$policies\Windows\CloudContent", 'DisableWindowsSpotlightWindowsWelcomeExperience', 1),
            @('No suggestions in Settings', "HKCU:\$policies\Windows\CloudContent", 'DisableWindowsSpotlightOnSettings', 1)
        )) {
        $name, $key, $value, $data = $policy
        Invoke-Step $name {
            if ((Get-Value $key $value) -ne $data) { Set-Value $key $value $data }
        }
    }

    # Windows refuses this one value to scripts (UCPD.sys) and takes it from Group Policy, so this makes
    # the files gpedit.msc would make: https://learn.microsoft.com/previous-versions/windows/desktop/policy/registry-policy-file-format
    Invoke-Step 'No widgets' {
        $key = "$policies\Dsh"
        $value = 'AllowNewsAndInterests'
        if ((Get-Value "HKLM:\$key" $value) -eq 0) { return }
        $folder = "$env:SystemRoot\System32\GroupPolicy"
        # Never over policies someone else made.
        if (-not (Test-Path "$folder\gpt.ini") -and -not (Test-Path "$folder\Machine\Registry.pol")) {
            New-Item -ItemType Directory -Path "$folder\Machine" -Force | Out-Null
            $dword = "$([char]4)$([char]0)"
            $entry = "[$key$([char]0);$value$([char]0);$dword;$dword;$([char]0)$([char]0)]"
            [IO.File]::WriteAllBytes("$folder\Machine\Registry.pol", [byte[]](0x50, 0x52, 0x65, 0x67, 1, 0, 0, 0) + [Text.Encoding]::Unicode.GetBytes($entry))
            [IO.File]::WriteAllLines("$folder\gpt.ini", [string[]]('[General]', 'gPCMachineExtensionNames=[{35378EAC-683F-11D2-A89A-00C04FBBCFA2}{D02B1F72-3407-48AE-BA88-E8213C6761F1}]', 'Version=1'))
        }
        gpupdate.exe /target:computer /force /wait:60 | Out-Null
        if ((Get-Value "HKLM:\$key" $value) -ne 0) { throw 'Windows did not take the policy. Turn "Allow widgets" off in gpedit.msc in the VM.' }
        $true
    }

    Invoke-Step 'OneDrive does not start from its task' {
        Get-ScheduledTask -TaskName 'OneDrive Startup Task*' -ErrorAction SilentlyContinue | Where-Object State -ne 'Disabled' | Disable-ScheduledTask
    }
    # The same value as the switch under Settings > Apps > Startup. An odd first byte means off.
    Invoke-Step 'OneDrive does not start by itself' {
        $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
        $current = Get-Value $key 'OneDrive'
        if (-not $current -or -not ($current[0] -band 1)) {
            Set-Value $key 'OneDrive' ([byte[]](3, 0, 0, 0) + [BitConverter]::GetBytes((Get-Date).ToFileTime())) 'Binary'
        }
    }

    [IO.File]::WriteAllLines("$PSCommandPath.log", $report)
}

$InstallTools = {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $downloads = Join-Path $env:TEMP 'mica-setup'
    New-Item -ItemType Directory -Path $downloads -Force | Out-Null

    function Invoke-Program($File, $Arguments, $Allowed = @(0)) {
        # Not -Wait: that also waits for programs the installer leaves running.
        $process = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -WindowStyle Hidden
        $null = $process.Handle
        $process.WaitForExit()
        if ($process.ExitCode -notin $Allowed) { throw "$(Split-Path $File -Leaf) failed with code $($process.ExitCode)." }
    }
    # For programs that write to the console. The installers above write nothing there.
    function Invoke-ConsoleProgram($File, [string[]]$Arguments) {
        $program = Get-Command $File
        # With Stop, Windows PowerShell ends at the first line a program writes to stderr.
        $ErrorActionPreference = 'Continue'
        $output = & $program $Arguments 2>&1 | ForEach-Object { "$_" }
        if ($LASTEXITCODE -ne 0) {
            throw "$(Split-Path $File -Leaf) $Arguments failed with code $LASTEXITCODE. The end of its output:`n$(($output | Select-Object -Last 30) -join "`n")"
        }
    }
    function Save-Download($Url, $Name) {
        $file = Join-Path $downloads $Name
        Invoke-WebRequest -Uri $Url -OutFile $file -UseBasicParsing
        $file
    }
    function Get-ReleaseUrl($Repository, $Pattern) {
        $release = Invoke-RestMethod "https://api.github.com/repos/$Repository/releases/latest" -UseBasicParsing
        $asset = @($release.assets | Where-Object { $_.name -match $Pattern })
        if ($asset.Count -ne 1) { throw "No single installer matches $Pattern in the latest release of $Repository." }
        $asset[0].browser_download_url
    }
    function Get-BuildToolsPath {
        $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
        if (Test-Path $vswhere) {
            & $vswhere -products * -latest -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
        }
    }

    if (-not (Test-Path "$env:ProgramFiles\Git\cmd\git.exe")) {
        Write-Host 'Installing Git.'
        $git = Save-Download (Get-ReleaseUrl 'git-for-windows/git' '^Git-[\d.]+-64-bit\.exe$') 'git.exe'
        Invoke-Program $git '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /SP-'
    }
    if (-not (Test-Path "$env:ProgramFiles\GitHub CLI\gh.exe")) {
        Write-Host 'Installing the GitHub CLI.'
        $gh = Save-Download (Get-ReleaseUrl 'cli/cli' '^gh_[\d.]+_windows_amd64\.msi$') 'gh.msi'
        Invoke-Program 'msiexec.exe' "/i `"$gh`" /qn /norestart" @(0, 3010)
    }
    if (-not (Get-BuildToolsPath)) {
        Write-Host 'Installing the Visual Studio 2022 C++ build tools and the Windows SDK. This can take half an hour.'
        $buildTools = Save-Download 'https://aka.ms/vs/17/release/vs_BuildTools.exe' 'vs_BuildTools.exe'
        Invoke-Program $buildTools '--quiet --wait --norestart --nocache --add Microsoft.VisualStudio.Workload.VCTools --includeRecommended' @(0, 3010)
        if (-not (Get-BuildToolsPath)) { throw 'The Visual Studio installer finished, but the C++ build tools are missing. Its logs are the dd_*.log files in %TEMP% in the VM.' }
    }
    # No check whether it is there: cargo.exe exists before the toolchain does, and rustup skips what is done.
    Write-Host 'Installing Rust.'
    $rustup = Save-Download 'https://static.rust-lang.org/rustup/dist/x86_64-pc-windows-msvc/rustup-init.exe' 'rustup-init.exe'
    Invoke-ConsoleProgram $rustup @('-y', '--default-host', 'x86_64-pc-windows-msvc', '--default-toolchain', 'stable', '--profile', 'default')

    Write-Host 'Building a small Rust program to check the tools.'
    $cargo = "$env:USERPROFILE\.cargo\bin\cargo.exe"
    $sample = Join-Path $downloads 'hello'
    if (Test-Path $sample) { Remove-Item $sample -Recurse -Force }
    Invoke-ConsoleProgram $cargo @('new', '--vcs', 'none', $sample)
    Invoke-ConsoleProgram $cargo @('run', '--manifest-path', "$sample\Cargo.toml")
    Remove-Item $downloads -Recurse -Force
}

$TurnOnUac = {
    $system = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
    Set-ItemProperty $system -Name ConsentPromptBehaviorAdmin -Value 0 -Type DWord -ErrorAction Stop
    Set-ItemProperty $system -Name PromptOnSecureDesktop -Value 0 -Type DWord -ErrorAction Stop
    Set-ItemProperty $system -Name EnableLUA -Value 1 -Type DWord -ErrorAction Stop
}

# The file "restart" in the runner's folder asks for a restart, also when this script is cut off before it.
function Copy-Runner {
    $installed = Invoke-Guest {
        $file = "$env:LOCALAPPDATA\Programs\mica-runner\mica-runner.exe"
        if (Test-Path $file) { (Get-FileHash $file).Hash }
    }
    if (-not (Test-Path -LiteralPath $RunnerPath -PathType Leaf)) {
        if ($installed) { return }
        throw "mica-runner.exe is not at $RunnerPath. Put it there or give its place with -RunnerPath."
    }
    if ($installed -eq (Get-FileHash -LiteralPath $RunnerPath).Hash) { return }

    Write-Host 'Copying mica-runner.exe to the VM.'
    $session = New-PSSession -VMName $VMName -Credential $GuestCredential
    try {
        $folder = Invoke-Command -Session $session {
            (New-Item -ItemType Directory -Path "$env:LOCALAPPDATA\Programs\mica-runner" -Force).FullName
        }
        Copy-Item -ToSession $session -LiteralPath $RunnerPath -Destination "$folder\mica-runner.new"
        Invoke-Command -Session $session -ArgumentList $folder -ErrorAction Stop {
            param($Folder)
            $ErrorActionPreference = 'Stop'
            Set-Location $Folder
            # Windows lets a running program be renamed, not overwritten.
            Remove-Item *.old -Force -ErrorAction SilentlyContinue
            New-Item restart -ItemType File -Force | Out-Null
            if (Test-Path mica-runner.exe) { Rename-Item mica-runner.exe "$([guid]::NewGuid()).old" }
            Rename-Item mica-runner.new mica-runner.exe
        }
    } finally {
        Remove-PSSession $session
    }
}

# Runs PowerShell code through a task on the desktop. The runner encrypts its pairing for the signed-in
# user, and it is not documented whether a PowerShell Direct session can use that encryption, or
# whether it has administrator rights once UAC is on.
$RunOnDesktop = {
    param([string]$Code)
    $ErrorActionPreference = 'Stop'
    $result = "$env:LOCALAPPDATA\Programs\mica-runner\result.json"
    $command = @"
`$output = & { $Code } 2>&1 | ForEach-Object { "`$_" }
@{ Code = `$LASTEXITCODE; Output = (`$output -join [Environment]::NewLine) } | ConvertTo-Json | Set-Content '$result.new' -Encoding UTF8
Move-Item '$result.new' '$result' -Force
"@
    $encoded = [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    if (Test-Path $result) { Remove-Item $result }
    # One left behind by a run that was cut off would also leave its last result.
    Get-ScheduledTask -TaskName 'mica-runner-command' -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false
    $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -EncodedCommand $encoded"
    $principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$env:USERNAME" -LogonType Interactive
    $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries
    Register-ScheduledTask -TaskName 'mica-runner-command' -Action $action -Principal $principal -Settings $settings | Out-Null
    try {
        Start-ScheduledTask -TaskName 'mica-runner-command'
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while (-not (Test-Path $result)) {
            # 267011 is SCHED_S_TASK_HAS_NOT_RUN.
            if ($timer.Elapsed.TotalSeconds -gt 15 -and (Get-ScheduledTaskInfo -TaskName 'mica-runner-command').LastTaskResult -eq 267011) {
                throw "The task on the desktop of the VM did not start. Windows only starts it while $env:USERNAME is signed in there. Run this script again."
            }
            if ($timer.Elapsed.TotalMinutes -gt 5) { throw 'The task on the desktop of the VM did not finish within five minutes.' }
            Start-Sleep -Milliseconds 500
        }
        Get-Content $result -Raw -Encoding UTF8 | ConvertFrom-Json
        Remove-Item $result
    } finally {
        Unregister-ScheduledTask -TaskName 'mica-runner-command' -Confirm:$false
    }
}

function Invoke-Desktop([string]$Code) {
    Wait-GuestDesktop
    Invoke-Guest $RunOnDesktop $Code
}

function Invoke-Runner([string[]]$Words) {
    $quoted = $Words | ForEach-Object { "'" + [Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($_) + "'" }
    Invoke-Desktop "& `"`$env:LOCALAPPDATA\Programs\mica-runner\mica-runner.exe`" $quoted"
}

# Without these settings the VM works too, so nothing here may stop the setup.
function Set-LightWindows {
    try {
        Invoke-Guest {
            param($Code)
            Set-Content "$env:LOCALAPPDATA\Programs\mica-runner\light-windows.ps1" $Code -Encoding UTF8 -ErrorAction Stop
        } "$LightenWindows"
        # UAC approves RunAs without asking, but only on the desktop.
        $result = Invoke-Desktop @'
$ErrorActionPreference = 'Stop'
try {
    $file = "$env:LOCALAPPDATA\Programs\mica-runner\light-windows.ps1"
    if (Test-Path "$file.log") { Remove-Item "$file.log" }
    Start-Process powershell.exe "-NoProfile -ExecutionPolicy Bypass -File `"$file`"" -Verb RunAs -WindowStyle Hidden -Wait
    Get-Content "$file.log" -Encoding UTF8
} catch { "All settings that make Windows lighter: $_" }
'@
        foreach ($line in $result.Output -split '\r?\n' | Where-Object { $_ }) {
            if ($line -like 'Changed: *') { Write-Host $line } else { $FailedSettings.Add($line) }
        }
    } catch {
        $FailedSettings.Add("All settings that make Windows lighter: $($_.Exception.Message)")
    }
}

function Test-RunnerPaired {
    Invoke-Guest { Test-Path "$env:LOCALAPPDATA\Programs\mica-runner\paired" }
}

function Connect-Runner {
    Invoke-Guest { Remove-Item "$env:LOCALAPPDATA\Programs\mica-runner\paired" -ErrorAction SilentlyContinue }
    # Before the code is made, because it expires.
    Wait-GuestDesktop
    # Otherwise a server it was paired with before could still use the VM, and nobody would be asked.
    Invoke-Runner @('unpair') | Out-Null
    Write-Host 'In mica, choose "Devices" in the menu with the name of the connection, and then "Create pairing code". It works for five minutes.'
    while ($true) {
        $link = (Read-Host 'Paste the pair link or code').Trim().Trim('"')
        if (-not $link) { throw 'The runner is not paired. Run this script again to go on from here.' }
        $arguments = @('pair', $link)
        if ($link -notmatch '://') {
            $arguments += '--server', (Read-Host 'Address of the mica server, with https://').Trim()
        }
        $result = Invoke-Runner ($arguments + @('--name', $VMName))
        Write-Host $result.Output
        if ($result.Code -eq 0) { break }
        Write-Host 'Pairing failed. Make a new code and try again. If the VM cannot reach the server, open its address in the browser in the VM to check.' -ForegroundColor Yellow
    }
    $result = Invoke-Runner @('allow', 'always')
    if ($result.Code -ne 0) { throw "mica-runner allow always failed: $($result.Output)" }
    Invoke-Guest {
        foreach ($name in 'restart', 'paired') {
            New-Item "$env:LOCALAPPDATA\Programs\mica-runner\$name" -ItemType File -Force | Out-Null
        }
    }
}

function Test-MicaVm {
    Write-Host 'Waiting until the runner is connected to mica.'
    # The task starts the runner within a minute after the sign-in, and the runner waits up to half a
    # minute between attempts to connect.
    foreach ($attempt in 1..20) {
        $status = Invoke-Runner @('status')
        if ($status.Code -eq 0) { break }
        Start-Sleep -Seconds 5
    }
    $state = Invoke-Guest {
        $explorer = Get-Process explorer | Select-Object -First 1
        $runner = Get-Process mica-runner -ErrorAction SilentlyContinue | Where-Object SessionId -eq $explorer.SessionId
        $video = Get-CimInstance Win32_VideoController | Where-Object CurrentHorizontalResolution | Select-Object -First 1
        [pscustomobject]@{
            RunnerOnDesktop = [bool]$runner
            Log = (Get-Content "$env:LOCALAPPDATA\mica-runner\runner.log" -Tail 5 -ErrorAction SilentlyContinue) -join "`n"
            Screen = "$($video.CurrentHorizontalResolution)x$($video.CurrentVerticalResolution)"
        }
    }
    if ($state.Screen -ne "${ScreenWidth}x$ScreenHeight") {
        Write-Host "The VM's screen is $($state.Screen) instead of ${ScreenWidth}x$ScreenHeight." -ForegroundColor Yellow
    }
    if (-not $state.RunnerOnDesktop) {
        Write-Host 'The runner does not run on the desktop of the VM.' -ForegroundColor Red
        return $false
    }
    Write-Host $status.Output
    if ($status.Code -ne 0) {
        Write-Host 'The runner is NOT connected to mica. The end of its log:' -ForegroundColor Red
        Write-Host $state.Log
        return $false
    }
    Write-Host 'The runner is connected to mica.' -ForegroundColor Green
    $true
}

Write-Step 'Checking this PC'
Assert-Computer
if (-not (Enable-HyperV)) { return }

$vm = Get-VM | Where-Object Name -eq $VMName
if ($vm -and $vm.Notes -ne $OwnerNote) {
    throw "There is already a virtual machine called $VMName that this script did not make. Choose another -VMName."
}
if (($Rebuild -or -not $vm) -and -not (Test-Path -LiteralPath $RunnerPath -PathType Leaf)) {
    throw "mica-runner.exe is not at $RunnerPath. Put it there or give its place with -RunnerPath."
}
if ($Rebuild -or -not $vm) { Assert-DiskNotInUse }
if ($Rebuild) {
    Remove-MicaVm
    $vm = $null
}

if (-not $vm) {
    $hasDisk = Test-Path -LiteralPath $DiskPath
    if (-not $hasDisk) { Assert-Space $NeededSpaceGB }
    if ($hasDisk) {
        $GuestCredential = Get-GuestCredential
    } else {
        $GuestCredential = New-GuestCredential
        Write-Step 'Getting Windows 11'
        Initialize-MachineFolder
        $iso = Get-WindowsIso
        Write-Step 'Installing Windows on a new virtual disk'
        New-WindowsDisk $iso
    }
    Write-Step "Creating the virtual machine $VMName"
    $network = Get-VMSwitch -Id $DefaultSwitchId
    $vm = New-VM -Name $VMName -Generation 2 -MemoryStartupBytes 4GB -VHDPath $DiskPath -Path $Path -SwitchName $network.Name
    Set-VM -VM $vm -Notes $OwnerNote
} else {
    $GuestCredential = Get-GuestCredential
}

$isReady = [bool](Get-VMSnapshot -VM $vm | Where-Object Name -eq $CheckpointName)
if ($vm.State -eq 'Off' -and -not $isReady) { Set-MicaVmSettings }
if ($vm.State -ne 'Running') { Start-VM -VM $vm }

Write-Step 'Starting Windows in the VM'
# The last part of the setup, OOBE, installs updates that cannot be refused, restarts Windows for them, and
# turns off an automatic sign-in that was set before its end:
# https://learn.microsoft.com/windows-hardware/customize/desktop/windows-updates-during-oobe-in-windows-11
Wait-Guest 'Windows has finished its setup and the updates that are part of it' 90 {
    $setup = Get-ItemProperty 'HKLM:\SYSTEM\Setup'
    $image = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Setup\State'
    if ($image.ImageState -ne 'IMAGE_STATE_COMPLETE' -or $setup.SystemSetupInProgress -ne 0) { return $false }
    $kernel = Add-Type -Namespace Mica -Name Kernel -PassThru -MemberDefinition '[DllImport("kernel32.dll")] public static extern bool OOBEComplete(out bool isComplete);'
    $isComplete = $false
    $kernel::OOBEComplete([ref]$isComplete) -and $isComplete
} | Out-Null

if (-not $isReady) {
    # UAC stays off until everything that needs administrator rights is done, so it marks where to go on.
    $isInstalled = Invoke-Guest {
        (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System').EnableLUA -eq 1
    }
    if (-not $isInstalled) {
        Write-Step 'Setting up the account and the desktop'
        Set-GuestMachine
        Restart-Guest
        Invoke-Guest $ConfigureUser
    }
}
Wait-GuestDesktop

Write-Step 'Connecting the runner'
Copy-Runner
if ($Pair -or -not (Test-RunnerPaired)) { Connect-Runner }

Write-Step 'Making Windows lighter'
Set-LightWindows

if (-not $isReady) {
    if (-not $isInstalled) {
        Invoke-Guest $RegisterRunner
        Write-Step 'Installing the developer tools. You do not have to stay for this'
        Invoke-Guest $InstallTools
        Invoke-Guest $TurnOnUac
    }
}
$isOptedOut = (Get-VMSecurity -VM $vm).VirtualizationBasedSecurityOptOut
if (-not $isReady -or -not $isOptedOut -or (Invoke-Guest { Test-Path "$env:LOCALAPPDATA\Programs\mica-runner\restart" })) { Restart-Guest }

Write-Step 'Checking the runner'
$isConnected = Test-MicaVm
if ($isConnected -and -not $isReady) {
    Write-Step "Making the checkpoint `"$CheckpointName`""
    Stop-VM -VM $vm -Force
    Checkpoint-VM -VM $vm -SnapshotName $CheckpointName
    Start-VM -VM $vm
    Wait-GuestDesktop
    $isConnected = Test-MicaVm
}

Write-Host ''
if ($FailedSettings) {
    Write-Host 'These settings did not work. The VM works without them, and running this script again tries them again:' -ForegroundColor Yellow
    $FailedSettings | Select-Object -Unique | ForEach-Object { Write-Host "  $_" }
}
if ($isConnected) {
    Write-Host "Done. To see the VM: vmconnect localhost $VMName"
} else {
    Write-Host 'Not finished. Run this script again, with -Pair if the runner was not accepted.' -ForegroundColor Yellow
    exit 1
}
