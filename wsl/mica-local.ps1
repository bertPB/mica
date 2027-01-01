# The mica server on this PC, in a WSL distribution of its own.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File mica-local.ps1 <command> [-Name value]
#
# Every line of output is one JSON object. Lines with "step" tell how far a command is; the
# last line has "ok". Exit code 0 when ok, 1 when not. docs/local-server.md describes the commands.
param(
	[Parameter(Position = 0)][string]$Command,
	[string]$Base,
	[string]$Bundle,
	[switch]$KeepData
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# The input too: .NET would put a byte order mark before a bundle where UTF-8 is the system's code page.
[Console]::OutputEncoding = [Console]::InputEncoding = New-Object Text.UTF8Encoding $false

$Distro = 'mica-server'
$Root = Join-Path $env:LOCALAPPDATA 'mica-server'
# There only while WSL imports. Without it, a distribution that is there can hold the data that
# `remove -KeepData` left, so nothing else may be a reason to delete it.
$Importing = Join-Path $Root 'importing'
$MinBuild = 22000
# The first kernel with Yama, which keeps agents from taking over a process without their limits.
$MinWsl = [version]'2.5.10'
# 1.3 GB at first, 4 GB with an update, the browser and the title model. WSL itself takes 1.7 GB.
$MinFreeBytes = 6GB
$MinFreeBytesWithWsl = 8GB

# By its own address, because `wsl --update` asks GitHub's API, which refuses an address after
# 60 requests an hour. Of the inbox wsl.exe, `--install` would bring Ubuntu along, and it
# does not know `--no-distribution` (microsoft/WSL issue 13313).
$WslMsi = @{
	Version = '3.0.5'
	Url     = 'https://github.com/microsoft/WSL/releases/download/3.0.5/wsl.3.0.5.0.x64.msi'
	Sha256  = '2313EFC5873E3F8552F42E77F950FABD913C0289078FA89D2100F3421A525EAA'
	Bytes   = 367788032
}

# 30142 is what the UI uses when it runs by itself.
$Ports = @(30141) + (30143..30160)

function Write-Json($value) { [Console]::Out.WriteLine((ConvertTo-Json -InputObject $value -Compress -Depth 5)) }
function Step([string]$name, $more = @{}) { Write-Json ([ordered]@{ step = $name } + $more) }
function Stop-With([string]$code, [string]$message) {
	$failure = New-Object Exception $message
	$failure.Data['code'] = $code
	throw $failure
}

function Get-Wsl {
	$msi = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Lxss\MSI' -ErrorAction SilentlyContinue
	if (-not $msi) { return $null }
	# Never through System32: without WSL the program there waits for a key to install it.
	@{ Exe = Join-Path $msi.InstallLocation 'wsl.exe'; Version = [version]$msi.Version }
}

function ConvertTo-Argument([string]$text) {
	if ($text -notmatch '[\s"]') { return $text }
	'"' + ($text -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
}

# Runs wsl.exe without a window. A file goes to its input byte for byte.
function Invoke-Wsl([string[]]$arguments, [string]$inputFile) {
	$wsl = Get-Wsl
	if (-not $wsl) { Stop-With 'wsl_missing' 'WSL is not installed.' }
	$start = New-Object Diagnostics.ProcessStartInfo $wsl.Exe
	$start.Arguments = ($arguments | ForEach-Object { ConvertTo-Argument $_ }) -join ' '
	$start.UseShellExecute = $false
	$start.CreateNoWindow = $true
	$start.RedirectStandardInput = $true
	$start.RedirectStandardOutput = $true
	$start.RedirectStandardError = $true
	$start.StandardOutputEncoding = New-Object Text.UTF8Encoding $false
	$start.StandardErrorEncoding = New-Object Text.UTF8Encoding $false
	$start.EnvironmentVariables['WSL_UTF8'] = '1'
	$process = [Diagnostics.Process]::Start($start)
	$out = $process.StandardOutput.ReadToEndAsync()
	$err = $process.StandardError.ReadToEndAsync()
	if ($inputFile) {
		$file = [IO.File]::OpenRead($inputFile)
		try { $file.CopyTo($process.StandardInput.BaseStream, 1MB) }
		catch [IO.IOException] { } # It ended early. Its exit code says why.
		finally { $file.Dispose() }
	}
	try { $process.StandardInput.Close() } catch [IO.IOException] { }
	$process.WaitForExit()
	@{ Code = $process.ExitCode; Out = $out.Result.Trim(); Err = $err.Result.Trim() }
}

function Stop-WithWsl($result, [string]$code) {
	# WSL's own messages are on its output, and translated. The codes in them are not.
	$said = ($result.Out + ' ' + $result.Err).Trim()
	if ($said -match 'HCS_E_HYPERV_NOT_INSTALLED|0x80370102|HCS_E_SERVICE_NOT_AVAILABLE') { $code = 'virtualization_off' }
	elseif ($said -match 'ERROR_DISK_FULL|0x80070070') { $code = 'disk_full' }
	Stop-With $code $said
}

# Runs a command of `ctl` as root. Everything inside the distribution goes through here.
function Invoke-Ctl([string[]]$arguments, [string]$from = 'current') {
	$result = Invoke-Wsl (@('-d', $Distro, '-u', 'root', '--cd', '/', '--exec', "/opt/mica/$from/ctl") + $arguments)
	$answer = $null
	try { $answer = $result.Out.Split("`n")[-1] | ConvertFrom-Json } catch { }
	if (-not $answer) { Stop-WithWsl $result 'wsl_failed' }
	if (-not $answer.ok) { Stop-With $answer.error $answer.message }
	$answer
}

function Get-Distro {
	$key = 'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Lxss'
	if (-not (Test-Path $key)) { return $null }
	foreach ($item in Get-ChildItem $key) {
		if ($item.GetValue('DistributionName') -eq $Distro) {
			$path = "$($item.GetValue('BasePath'))" -replace '^\\\\\?\\'
			if ($path -ne (Join-Path $Root 'disk')) { Stop-With 'name_taken' "The distribution $Distro in $path is not from mica." }
			return $path
		}
	}
}

function Test-DistroRunning {
	(Invoke-Wsl '--list', '--running', '--quiet').Out.Split("`n").Trim() -contains $Distro
}

# What this PC knows without starting the distribution. Nothing when that is gone.
function Get-Saved {
	$file = Join-Path $Root 'state.json'
	if (-not (Test-Path $file) -or -not (Get-Distro)) { return }
	# Unlike Get-Content, this does not stop another command from replacing the file.
	$reader = New-Object IO.StreamReader ([IO.File]::Open($file, 'Open', 'Read', 'ReadWrite, Delete'))
	try { $reader.ReadToEnd() | ConvertFrom-Json } finally { $reader.Dispose() }
}
function Save-State($status) {
	$file = Join-Path $Root 'state.json'
	$text = ConvertTo-Json ($status | Select-Object version, protocolVersion, previousVersion, port)
	[IO.File]::WriteAllText("$file.new", $text)
	# In one step, because `status` can read it at any moment.
	if (Test-Path $file) { [IO.File]::Replace("$file.new", $file, [NullString]::Value) } else { Move-Item "$file.new" $file }
}

function Get-Url([int]$port) { "http://127.0.0.1:$port" }

# What every command reports that leaves the server running, and `status`.
function Get-Report($status) {
	[ordered]@{
		port = if ($status.port) { $status.port } else { $null }
		url = if ($status.port) { Get-Url $status.port } else { $null }
		version = $status.version
		protocolVersion = $status.protocolVersion
		previousVersion = if ($status.previousVersion) { $status.previousVersion } else { $null }
	}
}

function Get-Status {
	$saved = Get-Saved
	if (-not $saved) { return [ordered]@{ state = 'missing' } }
	$state = 'stopped'
	if (Test-DistroRunning) {
		# It can end at this very moment, by a `stop`.
		try { $saved = Invoke-Ctl 'status' } catch { if (Test-DistroRunning) { throw } }
		if ($saved.PSObject.Properties['running'] -and $saved.running) { $state = if ($saved.healthy -and (Test-Health $saved.port)) { 'running' } else { 'not_answering' } }
	}
	[ordered]@{ state = $state } + (Get-Report $saved)
}

function Test-Health([int]$port) {
	try {
		$request = [Net.HttpWebRequest]::Create("$(Get-Url $port)/api/health")
		$request.Proxy = $null
		$request.Timeout = 3000
		$request.GetResponse().Dispose()
		$true
	}
	catch [Net.WebException] { $false }
}

function Test-PortFree([int]$port) {
	# WSL could still bind 127.0.0.1 when a program listens on all addresses, and would take the
	# connections from this PC away from it.
	$taken = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
	if ($taken | Where-Object Port -eq $port) { return $false }
	# Windows also keeps ranges for itself, which only an attempt shows.
	$listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback), $port
	$listener.ExclusiveAddressUse = $true
	try { $listener.Start(); $true }
	catch [Net.Sockets.SocketException] { $false }
	finally { $listener.Stop() }
}

function Select-Port([int]$last) {
	if ($last) {
		# After a stop, Windows holds on to the port for a moment.
		foreach ($try in 1..20) {
			if (Test-PortFree $last) { return $last }
			Start-Sleep -Milliseconds 250
		}
	}
	foreach ($port in $Ports) { if (Test-PortFree $port) { return $port } }
	Stop-With 'no_free_port' "No port between $($Ports[0]) and $($Ports[-1]) is free."
}

# Starts the current version and waits for it. Returns whether it answers.
# WSL ends a distribution in which nothing from Windows runs, so this wsl.exe stays, hidden, for
# as long as the server runs. It does not depend on the program that called this script.
function Start-Current([int]$port) {
	Step 'start'
	$keeper = Start-Process (Get-Wsl).Exe -WindowStyle Hidden -PassThru -ArgumentList "-d $Distro -u root --cd / --exec /opt/mica/current/ctl run $port"
	$null = $keeper.Handle
	$waited = [Diagnostics.Stopwatch]::StartNew()
	while ($waited.Elapsed.TotalSeconds -lt 120) {
		if (Test-Health $port) { return $true }
		if ($keeper.HasExited) { return $false }
		Start-Sleep -Milliseconds 200
	}
	if ((Invoke-Ctl 'status').healthy) {
		Stop-With 'not_reachable_from_windows' 'The server runs, but WSL does not forward its port. Look at localhostForwarding and networkingMode in .wslconfig.'
	}
	$false
}

# The current version runs when this returns. After an update that does not start, that is the
# previous one again, with the small state from before the update.
function Start-Server {
	Test-Installed
	$status = Invoke-Ctl 'status'
	$from = $null
	# After sleep, or with a busy server, an answer can take a while. Stopping it would end the work of agents.
	$waited = [Diagnostics.Stopwatch]::StartNew()
	while ($status.running -and -not $status.outdated -and -not (Test-Health $status.port) -and $waited.Elapsed.TotalSeconds -lt 30) {
		Start-Sleep -Milliseconds 500
		$status = Invoke-Ctl 'status'
	}
	if (-not $status.running -or $status.outdated -or -not (Test-Health $status.port)) {
		if ($status.running) { Stop-Server }
		if (-not (Start-Current (Select-Port $status.port))) {
			$status = Invoke-Ctl 'status'
			if (-not $status.trial -or -not $status.previousVersion) {
				Stop-With 'start_failed' "The server did not start. Its log: \\wsl.localhost\$Distro\home\mica\.mica\server\logs\stderr.log"
			}
			Step 'roll-back'
			Stop-Server
			$from = (Invoke-Ctl 'back', 'failed').from
			if (-not (Start-Current (Select-Port $status.port))) { Stop-With 'start_failed' 'Neither the new nor the previous version starts.' }
		}
	}
	$now = Invoke-Ctl 'status'
	Save-State $now
	(Get-Report $now) + @{ rolledBackFrom = $from }
}

function Test-Installed {
	if (-not (Get-Saved)) { Stop-With 'not_installed' 'The server is not installed.' }
}

function Stop-Server {
	if (-not (Get-Distro) -or -not (Test-DistroRunning)) { return }
	# First the server itself, which ends its agents in order. Then all that is left.
	try { $null = Invoke-Ctl 'stop' } catch { }
	$null = Invoke-Wsl '--terminate', $Distro
}

function Add-Bundle([string]$file) {
	if (-not $file -or -not (Test-Path -LiteralPath $file)) { Stop-With 'file_missing' "There is no file $file." }
	Step 'unpack'
	$unpack = 'rm -rf /opt/mica/new && mkdir -p /opt/mica/new && tar -xJ --no-same-owner -C /opt/mica/new && test -x /opt/mica/new/ctl'
	$result = Invoke-Wsl ('-d', $Distro, '-u', 'root', '--cd', '/', '--exec', '/bin/sh', '-c', $unpack) $file
	if ($result.Code -ne 0) { Stop-WithWsl $result 'bundle_damaged' }
	Step 'system-packages'
	Invoke-Ctl 'activate' 'new'
}

function Test-Space { if ((New-Object IO.DriveInfo $env:LOCALAPPDATA).AvailableFreeSpace -lt 2GB) { Stop-With 'disk_full' 'Less than 2 GB is free.' } }

function Install-Server {
	$check = Get-Check
	if ($check.problems) { Stop-With $check.problems[0] 'This PC cannot run the server.' }
	if ($check.wsl -ne 'ready') { Stop-With 'wsl_not_ready' "WSL is $($check.wsl)." }
	if (Get-Saved) { Stop-With 'already_installed' 'The server is installed.' }
	if (-not $Bundle -or -not (Test-Path -LiteralPath $Bundle)) { Stop-With 'file_missing' "There is no file $Bundle." }
	Test-Space
	$disk = Join-Path $Root 'disk'
	if ((Test-Path $Importing) -and (Get-Distro)) {
		$result = Invoke-Wsl '--unregister', $Distro
		if ($result.Code -ne 0) { Stop-WithWsl $result 'wsl_failed' }
	}
	if (-not (Get-Distro)) {
		if (-not $Base -or -not (Test-Path -LiteralPath $Base)) { Stop-With 'file_missing' "There is no file $Base." }
		Step 'import'
		if (Test-Path $disk) { Remove-Item -LiteralPath $disk -Recurse -Force }
		New-Item -ItemType Directory $disk -Force | Out-Null
		New-Item -ItemType File $Importing -Force | Out-Null
		# Or WSL opens a welcome window over the setup, about installing another Linux.
		$wslKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss'
		if (-not (Test-Path $wslKey)) { New-Item $wslKey -Force | Out-Null }
		Set-ItemProperty $wslKey OOBEComplete 1 -Type DWord
		$result = Invoke-Wsl '--import', $Distro, $disk, (Resolve-Path -LiteralPath $Base).ProviderPath, '--version', '2'
		if ($result.Code -ne 0) { Stop-WithWsl $result 'import_failed' }
		Remove-Item $Importing
	}
	$added = Add-Bundle $Bundle
	Save-State (Invoke-Ctl 'status')
	[ordered]@{ version = $added.version }
}

function Update-Server {
	Test-Installed
	Test-Space
	# The old version runs on until the new one is in place.
	$added = Add-Bundle $Bundle
	Stop-Server
	$report = Start-Server
	if ($report.rolledBackFrom) { Stop-With 'update_rolled_back' "Version $($added.version) did not start. Version $($report.version) runs again." }
	$report.Remove('rolledBackFrom')
	$report
}

# The older version gets the state as it is now. Only when it does not start with that, it gets
# the copy from before the update.
function Undo-Update {
	Test-Installed
	$null = Invoke-Ctl 'back'
	Stop-Server
	$port = (Invoke-Ctl 'status').port
	$restored = -not (Start-Current (Select-Port $port))
	if ($restored) {
		Step 'restore'
		Stop-Server
		$null = Invoke-Ctl 'restore'
		if (-not (Start-Current (Select-Port $port))) { Stop-With 'start_failed' 'The previous version does not start.' }
	}
	$now = Invoke-Ctl 'status'
	Save-State $now
	(Get-Report $now) + @{ stateRestored = $restored }
}

function New-Pairing {
	$status = Get-Status
	if ($status.state -ne 'running') { Stop-With 'not_running' 'The server does not run.' }
	$made = Invoke-Ctl 'pair'
	[ordered]@{ code = $made.code; expiresAt = $made.expiresAt; url = $status.url }
}

function Remove-Server {
	if (Get-Distro) {
		if ($KeepData) {
			Stop-Server
			Remove-Item (Join-Path $Root 'state.json') -ErrorAction SilentlyContinue
			$result = Invoke-Wsl '-d', $Distro, '-u', 'root', '--cd', '/', '--exec', '/bin/sh', '-c', 'rm -rf /opt/mica/* && mkdir /opt/mica/versions'
			$null = Invoke-Wsl '--terminate', $Distro
		}
		else {
			Stop-Server
			$result = Invoke-Wsl '--unregister', $Distro
		}
		if ($result.Code -ne 0) { Stop-WithWsl $result 'wsl_failed' }
	}
	if (-not $KeepData -and (Test-Path $Root)) { Remove-Item -LiteralPath $Root -Recurse -Force }
	@{}
}

function Get-Check {
	$build = [Environment]::OSVersion.Version.Build
	$system = Get-CimInstance Win32_ComputerSystem
	$processor = @(Get-CimInstance Win32_Processor)[0]
	$feature = Get-CimInstance Win32_OptionalFeature -Filter "Name='VirtualMachinePlatform'"
	$wsl = Get-Wsl
	$drive = New-Object IO.DriveInfo $env:LOCALAPPDATA
	$free = $drive.AvailableFreeSpace
	$policy = Get-ItemProperty 'HKLM:\SOFTWARE\Policies\WSL' -ErrorAction SilentlyContinue

	$problems = @()
	if ($build -lt $MinBuild) { $problems += 'windows_too_old' }
	if ($env:PROCESSOR_ARCHITECTURE -ne 'AMD64') { $problems += 'unsupported_processor' }
	if (-not $system.HypervisorPresent -and -not $processor.VirtualizationFirmwareEnabled) { $problems += 'virtualization_off' }

	if ($policy -and $policy.PSObject.Properties['AllowWSL'] -and $policy.AllowWSL -eq 0) { $problems += 'wsl_blocked' }

	$needed = if ($wsl) { $MinFreeBytes } else { $MinFreeBytesWithWsl }
	if (-not (Get-Saved) -and $free -lt $needed) { $problems += 'disk_full' }

	$state = if (-not $wsl) { 'missing' }
	elseif ($wsl.Version -lt $MinWsl) { 'outdated' }
	elseif (-not (Get-Service vmcompute -ErrorAction SilentlyContinue)) {
		if ($feature -and $feature.InstallState -eq 1) { 'restart_needed' } else { 'feature_off' }
	}
	else { 'ready' }

	$next = if ($problems) { 'blocked' }
	elseif ($state -eq 'restart_needed') { 'restart' }
	elseif ($state -ne 'ready') { 'enable-wsl' }
	else {
		switch ((Get-Status).state) {
			'missing' { 'install' }
			'running' { 'running' }
			default { 'start' }
		}
	}
	[ordered]@{
		next = $next
		problems = $problems
		windowsBuild = $build
		wsl = $state
		wslVersion = if ($wsl) { "$($wsl.Version)" } else { $null }
		freeBytes = $free
		neededBytes = $needed
		drive = $drive.Name.Substring(0, 2)
		# Without it, `install` needs only the bundle.
		needsBase = -not (Get-Distro) -or (Test-Path $Importing)
	}
}

# Goes on with what an earlier attempt left.
function Save-WslMsi([string]$path) {
	$done = if (Test-Path $path) { (Get-Item $path).Length } else { 0L }
	if ($done -ge $WslMsi.Bytes) { $done = 0L }
	$request = [Net.HttpWebRequest]::Create($WslMsi.Url)
	$request.UserAgent = 'mica'
	if ($done) { $request.AddRange($done) }
	$response = $request.GetResponse()
	if ([int]$response.StatusCode -ne 206) { $done = 0L }
	$from = $response.GetResponseStream()
	$to = [IO.File]::Open($path, $(if ($done) { 'Append' } else { 'Create' }))
	try {
		$buffer = New-Object byte[] 1MB
		$said = [Diagnostics.Stopwatch]::StartNew()
		while (($count = $from.Read($buffer, 0, $buffer.Length)) -gt 0) {
			$to.Write($buffer, 0, $count)
			$done += $count
			if ($said.ElapsedMilliseconds -ge 500) { Step 'download-wsl' @{ done = $done; total = $WslMsi.Bytes }; $said.Restart() }
		}
	}
	finally { $to.Dispose(); $from.Dispose(); $response.Dispose() }
	# A connection that breaks can look like the end of the file.
	if ($done -lt $WslMsi.Bytes) { Stop-With 'offline' 'The connection broke during the download of WSL.' }
}

# Runs as administrator. Exit codes: 10 wrong checksum, 11 the MSI, 12 the feature.
# The MSI is copied out of reach of the user's other programs before it is checked. Given to
# PowerShell as it is, so without double quotes: virus scanners distrust -EncodedCommand.
$Elevated = @'
$safe = Join-Path $env:windir ('Temp\mica-wsl-' + [guid]::NewGuid())
try {
	if ('{msi}') {
		New-Item -ItemType Directory $safe -ErrorAction Stop | Out-Null
		icacls $safe /inheritance:r /grant '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' | Out-Null
		Copy-Item -LiteralPath '{msi}' ($safe + '\wsl.msi') -ErrorAction Stop
		if ((Get-FileHash ($safe + '\wsl.msi')).Hash -ne '{sha}') { exit 10 }
		$done = Start-Process msiexec.exe -Wait -PassThru -ArgumentList '/i', ($safe + '\wsl.msi'), '/qn', '/norestart', 'REBOOT=ReallySuppress', '/l*v', ($safe + '\msi.log')
		Copy-Item ($safe + '\msi.log') '{log}' -Force
		if ($done.ExitCode -notin 0, 3010) { exit 11 }
	}
	dism.exe /Online /NoRestart /Enable-Feature /All /FeatureName:VirtualMachinePlatform | Out-Null
	if ($LASTEXITCODE -notin 0, 3010) { exit 12 }
	exit 0
}
finally { Remove-Item $safe -Recurse -Force -ErrorAction SilentlyContinue }
'@

function Enable-Wsl {
	$before = Get-Check
	if ($before.problems) { Stop-With $before.problems[0] 'This PC cannot run the server.' }
	if ($before.next -notin 'enable-wsl', 'restart') { return @{ restartNeeded = $false } }
	if ($before.next -eq 'restart') { return @{ restartNeeded = $true } }
	$msi = ''
	if ($before.wsl -in 'missing', 'outdated') {
		New-Item -ItemType Directory $Root -Force | Out-Null
		$msi = Join-Path $Root 'wsl.msi'
		if (-not (Test-Path $msi) -or (Get-FileHash $msi).Hash -ne $WslMsi.Sha256) {
			try { Save-WslMsi $msi }
			catch {
				$cause = $_.Exception
				if ($cause.Data.Contains('code')) { throw }
				while ($cause.InnerException -and $cause -isnot [Net.WebException]) { $cause = $cause.InnerException }
				# An answer that refuses does not get better by itself. Everything else of the network may.
				$refused = $cause -is [Net.WebException] -and $cause.Status -eq 'ProtocolError'
				$full = $cause -is [IO.IOException] -and $cause.HResult -eq 0x80070070
				Stop-With $(if ($full) { 'disk_full' } elseif ($refused) { 'download_failed' } else { 'offline' }) $cause.Message
			}
		}
	}
	Step 'enable-wsl'
	$script = $Elevated.Replace('{msi}', $msi.Replace("'", "''")).Replace('{sha}', $WslMsi.Sha256).Replace('{log}', (Join-Path $Root 'wsl-install.log').Replace("'", "''"))
	try {
		$process = Start-Process powershell.exe -Verb RunAs -WindowStyle Hidden -PassThru -ArgumentList "-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command `"$script`""
	}
	catch { Stop-With 'administrator_declined' 'The administrator prompt was not accepted.' }
	$null = $process.Handle
	$process.WaitForExit()
	switch ($process.ExitCode) {
		0 { }
		10 { Remove-Item $msi; Stop-With 'download_damaged' 'The WSL installer is not the expected file.' }
		11 { Stop-With 'wsl_install_failed' 'Windows could not install WSL. See wsl-install.log.' }
		12 { Stop-With 'windows_feature_failed' 'Windows could not turn on Virtual Machine Platform.' }
		default { Stop-With 'wsl_install_failed' "The administrator step ended with $($process.ExitCode)." }
	}
	if ($msi) { Remove-Item $msi }
	@{ restartNeeded = (Get-Check).next -eq 'restart' }
}

# The app at sign-in and a person who opens it can ask for the same thing at the same moment.
$turn = New-Object Threading.Mutex $false, 'Local\mica-server'
$mine = $false
try {
	if ($Command -notin 'check', 'status') {
		try { $mine = $turn.WaitOne(30000) } catch [Threading.AbandonedMutexException] { $mine = $true }
		if (-not $mine) { Stop-With 'busy' 'Another command is still at work.' }
	}
	$result = switch ($Command) {
		'check' { Get-Check }
		'enable-wsl' { Enable-Wsl }
		'install' { Install-Server }
		'start' { Start-Server }
		'stop' { Stop-Server; @{} }
		'status' { Get-Status }
		'pair' { New-Pairing }
		'update' { Update-Server }
		'rollback' { Undo-Update }
		'remove' { Remove-Server }
		default { Stop-With 'usage' "Unknown command: $Command" }
	}
	Write-Json ([ordered]@{ ok = $true } + $result)
	exit 0
}
catch {
	$code = if ($_.Exception.Data.Contains('code')) { $_.Exception.Data['code'] } else { 'unexpected' }
	$message = $_.Exception.Message
	if ($code -eq 'unexpected') { $message += " (line $($_.InvocationInfo.ScriptLineNumber))" }
	Write-Json ([ordered]@{ ok = $false; error = $code; message = $message })
	exit 1
}
finally { if ($mine) { $turn.ReleaseMutex() } }
