# A Windows VM for mica agents

`Setup-MicaVm.ps1` makes a Hyper-V virtual machine with Windows 11 and developer tools for Rust, in
which agents work through `mica-runner.exe`. Agents then use the screen, mouse and clipboard of the
VM instead of those of the PC.

## Setting it up

Needed: Windows 11 Pro, Enterprise or Education, virtualization turned on in the BIOS, 60 GB free
(100 GB or more is better), and `mica-runner.exe`, from the
[latest release](https://github.com/bertPB/mica/releases/latest) or
[built on the PC](../../../docs/desktop.md#mica-runner-a-pc-without-the-app).

1. Put `Setup-MicaVm.ps1` and `mica-runner.exe` in one folder on the PC.
2. Open Windows PowerShell as administrator, go to that folder and run:

   ```powershell
   powershell -ExecutionPolicy Bypass -File .\Setup-MicaVm.ps1
   ```

3. If Hyper-V was off: answer `y` twice, let the PC restart, and run the same command again.
4. The script downloads Windows (8.2 GB), installs it, waits for the updates Windows installs during its
   own setup (this can take half an hour or more), and then asks for a pair link or code. Make a code
   in mica at that moment, under "Devices" in the menu with the name of the connection: it works
   for five minutes. For a code the script also asks the `https://` address of the mica server.
5. It installs the tools by itself, makes the checkpoint `mica ready`, and says whether the runner is
   connected.

If anything stops it, or the VM shows a sign-in screen, run the same command again: it goes on where it
stopped. It asks before it restarts the PC, and it only deletes a VM it made itself, with `-Rebuild`,
after you type its name.

`Get-Help .\Setup-MicaVm.ps1 -Detailed` lists the options, such as `-MemoryGB`, `-ProcessorCount`,
`-DiskGB`, `-Path` and `-NoAutoStart`. They apply while the VM is being made. Later, change the VM in
Hyper-V Manager.

### A VM you already have

Run the newer script the same way. It makes the changes under [Lighter than normal
Windows](#lighter-than-normal-windows) without installing or pairing again, and restarts the VM once if
something changed, which ends running work. The next run changes nothing. Move repositories that are
elsewhere to `C:\Repos`.

A VM from before the runner limited its device still has full access to the mica server. Update the
server, then run the script with the newest `mica-runner.exe` next to it. When the runner has connected,
Devices in mica says "Own machine only" at the VM.

For the `screen` tool, put the newest `mica-runner.exe` next to the script first. The script updates the
runner and installs the program it uses.

The script never touches an existing checkpoint, because a new one would also keep everything agents
left in the VM since. After going back to an old checkpoint, run the script again. To have the changes
in the checkpoint itself, go back to it, run the script, and then:

```powershell
Rename-VMSnapshot -VMName mica-agent -Name 'mica ready' -NewName 'mica ready (old)'
```

Run the script once more: it makes a new `mica ready`. Delete the old one in Hyper-V Manager when you no
longer want it.

### Windows

The script downloads the English evaluation version of Windows 11 Enterprise through the direct link
on [Microsoft's page](https://www.microsoft.com/en-us/evalcenter/download-windows-11-enterprise). If
that link stops working, download "Enterprise, 64-bit, English (United States)" there and pass the file
with `-IsoPath`. An ordinary Windows 11 ISO also works, for example with `-Edition "Windows 11 Pro"`,
but needs a license of its own.

## Using it

All commands need an administrator window.

| | |
| --- | --- |
| See the screen | `vmconnect localhost mica-agent` |
| Start or shut down | `Start-VM mica-agent`, `Stop-VM mica-agent` |
| Show the password of the user `mica` | `(Import-Clixml "$env:LOCALAPPDATA\mica-vm\mica-agent.credential.xml").GetNetworkCredential().Password` |
| Update the runner | Run the script again with the new `mica-runner.exe` next to it. The VM restarts. |
| Pair again | Run the script with `-Pair` |
| See whether the runner is connected | `& "$env:LOCALAPPDATA\Programs\mica-runner\mica-runner.exe" status` in the VM |
| See what the runner does | `%LOCALAPPDATA%\mica-runner\runner.log` in the VM |

Do not rename the VM in Hyper-V: the script finds it by its name.

Clone repositories into `C:\Repos`, for example `C:\Repos\my-app`, and choose that folder in mica.
The worktrees that mica makes for threads are inside it, in `.worktrees`.

Windows installs updates only when you ask: Settings > Windows Update > Check for updates. Do that when no
agent is working, and restart the VM right after.

### Going back to the checkpoint

This throws away everything that changed in the VM since:

```powershell
Stop-VM mica-agent -TurnOff -Force
Restore-VMSnapshot -VMName mica-agent -Name 'mica ready' -Confirm:$false
Start-VM mica-agent
```

- The pairing from the checkpoint comes back, and works as long as that device still exists in mica. If
  it was removed, or paired again since, run the script with `-Pair`.
- The runner and the settings from the checkpoint also come back. Run the script again for the newer ones.
- The evaluation period does not start over: its end date stays the same.

### When the evaluation ends

It lasts 90 days; `slmgr /xpr` in the VM shows the end date. After that the VM shuts down every hour.
Save the work in the VM, run the script with `-Rebuild` for a new one, and remove the old device in
mica. Delete the ISO in `C:\mica-vm\mica-agent` first to get Microsoft's current version.

### Access to GitHub

Nothing from the PC is copied into the VM. To give it its own access, make a
[fine-grained token](https://github.com/settings/personal-access-tokens/new) for only the repositories
the agents need, with "Contents" and "Pull requests" set to read and write. Then, in a terminal in the VM:
`gh auth login --git-protocol https`, choose to paste a token, and run `gh auth setup-git`. Agents in
the VM can read this token. Going back to the checkpoint removes it.

## Limits

- The VM does not use the PC's graphics card. HDR, games and overlays on games stay on the real PC.
- Agents can only use the VM while the PC is on.
- The VM can reach the internet and, through the PC, possibly the devices on the home network.
- Security updates for Windows wait until you install them. Only Defender updates itself.

## Lighter than normal Windows

Apps tested here must behave as on other people's PCs, so the list is short. The script names each
setting it changes, and each one that did not work.

| Different | Why |
| --- | --- |
| Defender skips `C:\Repos`, `.cargo` and `.rustup` in the user's folder | Scanning every file a build writes is slow. Defender stays on for everything else. |
| No virtualization-based security, so no memory integrity or Credential Guard | It costs speed. Set from the PC, with `Set-VMSecurity`. |
| Windows Update only by hand | It would restart the VM or install during work. Defender gets its own daily update. |
| Store apps do not update by themselves | Background work |
| No widgets, suggested apps, tips, or welcome pages after updates | Background work, and windows over the app under test |
| Least diagnostic data: none on Enterprise, the required part on Pro | Background work |
| OneDrive is installed but does not start by itself | Background work. Start it from the Start menu to test with it. |

Left alone on purpose:

- Everything about files and File Explorer: long paths, 8.3 names, last-access times, sharing and network
  discovery, view settings, Home, Gallery, right-click menus, Previous Versions, thumbnails, Recycle Bin.
- Search indexing, because apps can search through the Windows index. `C:\Repos` is outside what Windows
  indexes by default, so it needs no exclusion.
- Animations, because apps can follow that Windows setting.
- Edge, WebView2, the other built-in apps, theme, fonts and scaling.
- Copilot, which has no working policy other than blocking or removing the app, and Recall, which needs a
  Copilot+ PC.

## Choices

- **Administrator rights.** The runner's task starts with the highest privileges, so agents can install
  software and can click in windows that run as administrator. UAC stays on, but approves without
  asking. Turning it off entirely would leave no way to test an app as a normal user. Everything in the
  VM can therefore become administrator: the VM is the boundary, not the account. What an agent starts
  runs as administrator; to test as a normal user, start the app through Explorer:
  `explorer.exe C:\path\to\app.exe`.
- **No questions.** The script runs `mica-runner allow always`, so a session or project that you point at
  the VM works there without a dialog. You can still revoke its access in mica.
- **No access to the server.** The VM's device in mica can
  [only offer the VM](../../../docs/desktop.md#mica-runner-a-pc-without-the-app), so what runs in the VM
  cannot use it to control mica.
- **The screen.** Agents see and click through
  [agent-desktop](https://github.com/vercel-labs/agent-desktop) 1.4.1, which the script downloads into
  `C:\Program Files\mica-screen` and checks against a fixed checksum. The runner offers the screen only
  when that file is there. See [the screen of a VM](../../../docs/desktop.md#the-screen-of-a-vm).
- **The desktop stays alive.** Hyper-V's enhanced session is a remote desktop session: it takes the
  desktop away from the VM's own screen and leaves it locked when the window closes. The script turns
  off Remote Desktop Services in the VM, so the window always shows the screen the agents use and can
  be closed at any time. The price is no shared clipboard or folders between the PC and the VM.
- **Passwords.** The password is random. On the PC it is encrypted for your Windows account. In the VM
  it is an LSA secret for the automatic sign-in, which an administrator in the VM can read. The answer
  file with the password is deleted from the VM after the installation.
- **Changes on the PC.** Hyper-V, the folder `C:\mica-vm`, and the password file in
  `%LOCALAPPDATA%\mica-vm`. While Hyper-V is on, VirtualBox can run slower.
