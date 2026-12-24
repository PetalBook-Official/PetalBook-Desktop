; Takes the place of a macro of electron-builder's (extractAppPackage.nsh), which
; unpacks into a temporary folder and then copies everything: 400 MB written, and
; looked through by Windows, twice. When the app replaces itself the old version is
; gone by then and its folder is empty, so it is unpacked right there, as
; electron-builder does itself when the copying fails. Everywhere else it stays as it
; was. Should electron-builder rename its macro, the build ends here.
!macroundef decompress
!macro decompress
  ${if} ${isUpdated}
    SetOutPath $INSTDIR
    Nsis7z::Extract "$PLUGINSDIR\app-$packageArch.7z"
  ${else}
    !insertmacro extractUsing7za "$PLUGINSDIR\app-$packageArch.7z"
  ${endif}
!macroend
