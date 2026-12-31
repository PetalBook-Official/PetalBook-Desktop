; What the installer does beyond electron-builder's own script.

!include "LogicLib.nsh"
!ifndef BUILD_UNINSTALLER
  !include "updating.nsh"
!endif

; Whether the app still runs. electron-builder asks PowerShell for it, three times
; here and three times in the uninstaller of the version before: 20 seconds of an
; update. An app that replaces itself is ending already, and Windows lets nobody
; write to a program that runs, so its files tell it at once. Only when they stay in
; use for 10 seconds is it done the long way, which ends the app.
!include "getProcessInfo.nsh"
Var pid
Var inUse
Var waited

!macro tryFile FILE
  ${if} $inUse == 0
  ${andIf} ${FileExists} "${FILE}"
    ClearErrors
    FileOpen $R0 "${FILE}" a
    ${if} ${errors}
      StrCpy $inUse 1
    ${else}
      FileClose $R0
    ${endif}
    ClearErrors
  ${endif}
!macroend

!macro customCheckAppRunning
  ; Here electron-builder's macros are known and not used yet.
  !ifndef BUILD_UNINSTALLER
    !include "extract.nsh"
  !endif
  StrCpy $inUse 1
  ${if} ${isUpdated}
    StrCpy $waited 0
    ${do}
      StrCpy $inUse 0
      !insertmacro tryFile "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      !insertmacro tryFile "$INSTDIR\resources\engine\petalbook-engine.exe"
      ${if} $inUse == 0
      ${orIf} $waited >= 100
        ${exitDo}
      ${endif}
      IntOp $waited $waited + 1
      Sleep 100
    ${loop}
  ${endif}
  ${if} $inUse == 1
    !insertmacro IS_POWERSHELL_AVAILABLE
    !insertmacro _CHECK_APP_RUNNING
  ${endif}
!macroend

; Hong Kong and Macao read Traditional Chinese and Singapore Simplified, and Windows
; has a language of its own for each: NSIS takes any Chinese for those.
!macro chooseChinese
  Push $0
  System::Call "kernel32::GetUserDefaultUILanguage() i .r0"
  ${if} $0 == 3076
  ${orIf} $0 == 5124
    StrCpy $LANGUAGE 1028
  ${elseIf} $0 == 4100
    StrCpy $LANGUAGE 2052
  ${endif}
  Pop $0
!macroend

; Started with --start-only it ends before it does anything. The app does this with
; a new version's installer, for Windows to look through it while the person still
; works (src/main/updates/install.ts). Later versions must keep it.
!macro preInit
  !insertmacro chooseChinese
  !ifndef BUILD_UNINSTALLER
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "--start-only" $R1
    ${ifNot} ${errors}
      ${GetOptions} $R0 "--updating" $R1
      ${ifNot} ${errors}
        Call showUpdating
      ${endif}
      SetErrorLevel 0
      Quit
    ${endif}
    ClearErrors
  !endif
!macroend

; The app was opened while this installer replaced it, and has left it to this one
; to open the new version (givesWay in src/main/updates/install.ts).
!macro customInstall
  ${if} ${isUpdated}
  ${andIf} ${FileExists} "$EXEDIR\start"
    Delete "$EXEDIR\start"
    ${ifNot} ${isForceRun}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "--updated"
    ${endif}
  ${endif}
!macroend

; The installer keeps a copy of itself, from which the app comes back when a later
; version does not start (docs/updates.md). It goes with the app, but not when a
; new version replaces it: the old uninstaller runs then too. So does what the app
; has downloaded of a new version.
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ${if} $installMode == "all"
      SetShellVarContext current
    ${endif}
    Delete "$LOCALAPPDATA\${APP_INSTALLER_STORE_FILE}"
    RMDir "$LOCALAPPDATA\petalbook-desktop-updater"
    RMDir /r "$LOCALAPPDATA\${PRODUCT_FILENAME}\updates"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
  ${endif}
!macroend

!ifdef BUILD_UNINSTALLER
  !macro customUnInit
    !insertmacro chooseChinese
  !macroend

  !macro customUnWelcomePage
    !define MUI_WELCOMEPAGE_TEXT "$(keptPages)"
    !insertmacro MUI_UNPAGE_WELCOME
  !macroend

  !macro customHeader
    LangString keptPages 1033 "Setup will remove PetalBook from this computer. Close PetalBook before you continue.$\r$\n$\r$\nYour pages are kept in the folder PetalBook of your local application data (%LOCALAPPDATA%\PetalBook). To remove them too, delete that folder yourself.$\r$\n$\r$\nClick Next to continue."
    LangString keptPages 2052 "即将从这台电脑上移除 PetalBook。继续之前请先关闭 PetalBook。$\r$\n$\r$\n你的页面会保留在本地应用数据的 PetalBook 文件夹中（%LOCALAPPDATA%\PetalBook）。如需一并移除，请自行删除该文件夹。$\r$\n$\r$\n点击“下一步”继续。"
    LangString keptPages 1028 "即將從這台電腦上移除 PetalBook。繼續之前請先關閉 PetalBook。$\r$\n$\r$\n你的頁面會保留在本機應用程式資料的 PetalBook 資料夾中（%LOCALAPPDATA%\PetalBook）。如需一併移除，請自行刪除該資料夾。$\r$\n$\r$\n點選「下一步」繼續。"
  !macroend
!endif
