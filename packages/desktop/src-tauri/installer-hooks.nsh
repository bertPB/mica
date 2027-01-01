; Somebody installed mica himself, which also ends an update that was cut off.
!macro NSIS_HOOK_POSTINSTALL
  ${If} $UpdateMode <> 1
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\RunOnce" "!ai.mica.update"
    Delete "$LOCALAPPDATA\${BUNDLEID}\update.json"
  ${EndIf}
!macroend

; mica-runner runs from a folder of its own, so the installer leaves it alone and only this removes it.
; An installer for a newer version can run the old uninstaller first. It then runs from the app's folder.
!macro NSIS_HOOK_PREUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIf} $EXEDIR != $INSTDIR
    ; First, because an open app would set it up again.
    !insertmacro CheckIfAppIsRunning "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
    ${If} $DeleteAppDataCheckboxState = 1
      nsExec::Exec '"$INSTDIR\mica-runner.exe" uninstall --data'
    ${Else}
      nsExec::Exec '"$INSTDIR\mica-runner.exe" uninstall'
    ${EndIf}
    Pop $0
    ; The server stops. What is in it stays, and only Settings or wsl.exe removes that. Sysnative,
    ; because the uninstaller has 32 bits and would get a PowerShell that does not see WSL.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "ai.mica.server"
    nsExec::Exec '"$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$INSTDIR\mica-local.ps1" stop'
    Pop $0
    ; What was downloaded and not used yet.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\RunOnce" "!ai.mica.update"
    Delete "$LOCALAPPDATA\${BUNDLEID}\update.json"
    RMDir /r "$LOCALAPPDATA\${BUNDLEID}\updates"
    RMDir /r "$LOCALAPPDATA\${BUNDLEID}\server-downloads"
  ${EndIf}
!macroend
