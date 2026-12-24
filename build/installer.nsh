; What the installer does beyond electron-builder's own script.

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
    RMDir /r "$APPDATA\${PRODUCT_FILENAME}\updates"
    ${if} $installMode == "all"
      SetShellVarContext all
    ${endif}
  ${endif}
!macroend

!ifdef BUILD_UNINSTALLER
  !macro customUnWelcomePage
    !define MUI_WELCOMEPAGE_TEXT "$(keptPages)"
    !insertmacro MUI_UNPAGE_WELCOME
  !macroend

  !macro customHeader
    LangString keptPages 1033 "Setup will remove PetalBook from this computer. Close PetalBook before you continue.$\r$\n$\r$\nYour pages are kept in the folder PetalBook of your application data (%APPDATA%\PetalBook). To remove them too, delete that folder yourself.$\r$\n$\r$\nClick Next to continue."
    LangString keptPages 2052 "即将从这台电脑上移除 PetalBook。继续之前请先关闭 PetalBook。$\r$\n$\r$\n你的页面会保留在应用数据的 PetalBook 文件夹中（%APPDATA%\PetalBook）。如需一并移除，请自行删除该文件夹。$\r$\n$\r$\n点击“下一步”继续。"
  !macroend
!endif
