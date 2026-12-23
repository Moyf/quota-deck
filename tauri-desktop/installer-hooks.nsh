; Quota Deck 0.5.0/0.5.1 used a different display name. Tauri derives
; its NSIS keys from productName, NOT the stable bundle identifier.
!define QD_OLD "Quota Deck Rust Preview"
!define QD_UNINSTALL "Software\Microsoft\Windows\CurrentVersion\Uninstall\${QD_OLD}"
!define MUI_CUSTOMFUNCTION_GUIINIT QdRestoreUpgradeDir

Var QdLegacyDir

; Never invoke an old UninstallString. Only upgrade a matching per-user
; installation, and leave /D and the user's directory-page choice alone.
Function QdRestoreUpgradeDir
  StrCpy $QdLegacyDir ""
  ReadRegStr $0 HKCU "Software\github\${QD_OLD}" ""
  ${If} $0 == ""
    Return
  ${EndIf}
  ReadRegStr $1 HKCU "${QD_UNINSTALL}" "MainBinaryName"
  ReadRegStr $2 HKCU "${QD_UNINSTALL}" "InstallLocation"
  ReadRegStr $3 HKCU "${QD_UNINSTALL}" "UninstallString"
  ReadRegStr $4 HKCU "${QD_UNINSTALL}" "Publisher"
  ReadRegStr $5 HKCU "${QD_UNINSTALL}" "DisplayName"
  ${If} $1 != "quota-deck-tauri.exe"
  ${OrIf} $2 != '"$0"'
  ${OrIf} $3 != '"$0\uninstall.exe"'
  ${OrIf} $4 != "github"
  ${OrIf} $5 != "${QD_OLD}"
    Return
  ${EndIf}
  ; Ignore stale entries, non-local paths and redirected destinations.
  StrCpy $1 $0 2 1
  GetFullPathName $2 "$0"
  ${If} $1 != ":\"
  ${OrIf} $2 != $0
    Return
  ${EndIf}
  StrCpy $1 "$0\uninstall.exe"
  Call QdCheckPath
  StrCpy $1 "$0\quota-deck-tauri.exe"
  ${If} $2 != 1
    Return
  ${EndIf}
  Call QdCheckPath
  ${If} $2 != 1
    Return
  ${EndIf}
  StrCpy $QdLegacyDir $0
  ReadRegStr $1 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Quota Deck" "DisplayName"
  ${If} $1 == ""
  ${AndIf} $INSTDIR == "$LOCALAPPDATA\Quota Deck"
    StrCpy $INSTDIR $QdLegacyDir
  ${EndIf}
FunctionEnd

Function QdCheckPath
  StrCpy $2 0
  ${Do}
    System::Call 'kernel32::GetFileAttributesW(w r1) i.r3'
    IntOp $3 $3 & 0x400
    ${If} $3 != 0
      Return
    ${EndIf}
    ${GetParent} "$1" $1
    StrLen $3 $1
  ${LoopWhile} $3 > 2
  StrCpy $2 1
FunctionEnd

; The current uninstall key can still point to a directory picked by an
; earlier installer. Relocate only the two known defaults, never custom /D.
Var QdPrevious
Var QdConflict

!macro QdProtectLink folder
  ${If} ${FileExists} "${folder}\Quota Deck.lnk"
    !insertmacro IsShortcutTarget "${folder}\Quota Deck.lnk" "$INSTDIR\Quota Deck.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches != 1
      !insertmacro IsShortcutTarget "${folder}\Quota Deck.lnk" "$QdPrevious\quota-deck-tauri.exe"
      Pop $ShortcutTargetMatches
      ${If} $ShortcutTargetMatches != 1
      ${OrIf} $QdPrevious == ""
        ${If} $NoShortcutMode != 1
          StrCpy $QdConflict 1
        ${EndIf}
        StrCpy $NoShortcutMode 1
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro QdSelectDirectory
  ReadRegStr $0 HKCU "${MANUPRODUCTKEY}" ""
  ReadRegStr $1 HKCU "${UNINSTKEY}" "MainBinaryName"
  ReadRegStr $2 HKCU "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $3 HKCU "${UNINSTKEY}" "Publisher"
  ReadRegStr $4 HKCU "${UNINSTKEY}" "UninstallString"
  ${If} $1 == ""
  ${AndIf} $4 != ""
    Abort "Unknown Quota Deck uninstaller"
  ${EndIf}
  ${If} $1 != ""
    ${If} $1 != "quota-deck-tauri.exe"
    ${AndIf} $1 != "Quota Deck.exe"
      Abort "Unexpected Quota Deck installation"
    ${EndIf}
    ${If} $3 != "github"
    ${OrIf} $2 != '"$0"'
    ${OrIf} $4 != '"$0\uninstall.exe"'
      Abort "Conflicting Quota Deck installation"
    ${EndIf}
    ${If} $1 == "quota-deck-tauri.exe"
      StrCpy $QdPrevious $0
      ${If} $INSTDIR == $0
      ${AndIf} $CmdLineInstallDir == ""
        ${If} $0 == "$LOCALAPPDATA\Programs\Quota Deck Tauri"
        ${OrIf} $0 == "$LOCALAPPDATA\Quota Deck Tauri"
          StrCpy $INSTDIR "$LOCALAPPDATA\Quota Deck"
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${ElseIf} $QdLegacyDir == $INSTDIR
    StrCpy $QdPrevious $QdLegacyDir
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\resources\app.asar"
    Abort "Choose a directory outside the Electron installation"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\Quota Deck.exe"
  ${OrIf} ${FileExists} "$INSTDIR\uninstall.exe"
    ${If} $INSTDIR != $QdPrevious
      ${If} $0 != $INSTDIR
      ${OrIf} $1 != "Quota Deck.exe"
        Abort "Quota Deck destination already occupied"
      ${EndIf}
    ${ElseIf} ${FileExists} "$INSTDIR\Quota Deck.exe"
      Abort "Quota Deck destination already occupied"
    ${EndIf}
  ${EndIf}
  ${If} $QdPrevious != ""
  ${AndIf} ${FileExists} "$QdPrevious\quota-deck-tauri.exe"
    ; Refuse to replace a running old binary, including in silent mode.
    System::Call 'kernel32::CreateFileW(w "$QdPrevious\quota-deck-tauri.exe", i 0x40000000, i 0, p 0, i 3, i 0, p 0) p.r5'
    ${If} $5 == -1
      Abort "Please exit Quota Deck before upgrading"
    ${EndIf}
    System::Call 'kernel32::CloseHandle(p r5)'
  ${EndIf}
  !insertmacro QdProtectLink "$SMPROGRAMS"
  !insertmacro QdProtectLink "$DESKTOP"
  SetOutPath "$INSTDIR"
!macroend

!macro NSIS_HOOK_PREINSTALL
  ; Silent installs have no GUI callback. SetOutPath already ran in Tauri.
  ${If} ${Silent}
    StrCpy $R9 $INSTDIR
    Call QdRestoreUpgradeDir
    ${If} $CmdLineInstallDir != ""
      StrCpy $INSTDIR $R9
    ${EndIf}
  ${EndIf}
  !insertmacro QdSelectDirectory
!macroend

!macro QdMigrateShortcut folder
  !insertmacro IsShortcutTarget "${folder}\${QD_OLD}.lnk" "$INSTDIR\quota-deck-tauri.exe"
  Pop $ShortcutTargetMatches
  ${If} $ShortcutTargetMatches = 1
    ${If} ${FileExists} "${folder}\${PRODUCTNAME}.lnk"
      !insertmacro IsShortcutTarget "${folder}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      Pop $ShortcutTargetMatches
      ${If} $ShortcutTargetMatches = 1
        Delete "${folder}\${QD_OLD}.lnk"
      ${EndIf}
    ${Else}
      CreateShortcut "${folder}\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      IfErrors +2
      Delete "${folder}\${QD_OLD}.lnk"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ReadRegStr $0 HKCU "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $1 HKCU "${UNINSTKEY}" "DisplayVersion"
  ${If} $QdConflict == 1
  ${AndIfNot} ${FileExists} "$SMPROGRAMS\Quota Deck\Quota Deck.lnk"
    ; Never replace the Electron shortcuts. The app remains accessible
    ; through its own Start menu folder.
    CreateDirectory "$SMPROGRAMS\Quota Deck"
    CreateShortcut "$SMPROGRAMS\Quota Deck\Quota Deck.lnk" "$INSTDIR\Quota Deck.exe"
  ${EndIf}
  ${If} $INSTDIR == $QdLegacyDir
  ${AndIf} $0 == '"$INSTDIR"'
  ${AndIf} $1 == "${VERSION}"
  ${AndIf} ${FileExists} "$INSTDIR\${MAINBINARYNAME}.exe"
  ${AndIf} ${FileExists} "$INSTDIR\uninstall.exe"
    !insertmacro QdMigrateShortcut "$SMPROGRAMS"
    !insertmacro QdMigrateShortcut "$DESKTOP"
    Delete "$INSTDIR\quota-deck-tauri.exe"
    DeleteRegKey HKCU "${QD_UNINSTALL}"
    DeleteRegValue HKCU "Software\github\${QD_OLD}" ""
    DeleteRegKey /ifempty HKCU "Software\github\${QD_OLD}"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro IsShortcutTarget "$SMPROGRAMS\Quota Deck\Quota Deck.lnk" "$INSTDIR\Quota Deck.exe"
  Pop $ShortcutTargetMatches
  ${If} $ShortcutTargetMatches = 1
    Delete "$SMPROGRAMS\Quota Deck\Quota Deck.lnk"
    RMDir "$SMPROGRAMS\Quota Deck"
  ${EndIf}
!macroend

; Preserve updates and other copies. Only delete a marked, argument-free link.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
  ${AndIfNot} ${FileExists} "$INSTDIR\Quota Deck.exe"
  ${AndIf} ${FileExists} "$SMSTARTUP\Quota Deck Login.lnk"
    !insertmacro IsShortcutTarget "$SMSTARTUP\Quota Deck Login.lnk" "$INSTDIR\Quota Deck.exe"
    Pop $ShortcutTargetMatches
    ${If} $ShortcutTargetMatches = 1
      !insertmacro ComHlpr_CreateInProcInstance ${CLSID_ShellLink} ${IID_IShellLink} r0 ""
      ${If} $0 P<> 0
        ${IUnknown::QueryInterface} $0 '("${IID_IPersistFile}", .r1)'
        ${If} $1 P<> 0
          Push "$SMSTARTUP\Quota Deck Login.lnk"
          ${IPersistFile::Load} $1 '(s, ${STGM_READ})'
          ; IShellLinkW::GetDescription and GetArguments
          System::Call '$0->6(w .r2, i 260) i.r3'
          ${If} $3 = 0
          ${AndIf} $2 S== "io.github.moyf.quota-deck-rust/login"
            System::Call '$0->10(w .r2, i 260) i.r3'
            ${If} $3 = 0
            ${AndIf} $2 == ""
              Delete "$SMSTARTUP\Quota Deck Login.lnk"
            ${EndIf}
          ${EndIf}
          ${IUnknown::Release} $1 ""
        ${EndIf}
        ${IUnknown::Release} $0 ""
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend
