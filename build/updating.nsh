; The window that is on the screen while a new version takes the place of the old
; one (docs/updates.md). The app starts the checked installer a second time for it,
; with --start-only --updating: the file is there already, Windows has looked
; through it, and it lies outside the folder that is replaced. An installer that does
; not know --updating ends at once.
;
; What it shows and watches comes in variables of the environment (showWhile in
; src/main/updates/install.ts). It installs nothing. It ends when a window of the
; app is there; when the installer has ended without one, it starts the app that is
; there, old or new.

!define UPD_WIDTH 400
!define UPD_HEIGHT 136
!define UPD_EDGE 28
!define UPD_ICON 48
!define UPD_BAR 4
; Drawn larger and made smaller, for smooth ends.
!define UPD_FINE 4
!define UPD_COLOR 0x5D18BE
; Milliseconds.
!define UPD_FADE 200
!define UPD_ROUND 1400
; From the end of the installer to a window of the app.
!define UPD_START 90000
; A little longer than the app gives way to an installer (longest in install.ts).
!define UPD_LONGEST 630000

Var updProgram
Var updInstaller
Var updWindow
Var updDpi
Var updScreen
Var updCanvas
Var updFine
Var updWidth
Var updHeight
Var updEdge
Var updBarTop
Var updBarWidth
Var updBarHeight
Var updGround
Var updTrack
Var updStill
Var updOpaque
Var updBegan
Var updEnded
Var updFound

!macro updScale VAR PIXELS
  IntOp ${VAR} ${PIXELS} * $updDpi
  IntOp ${VAR} ${VAR} / 96
!macroend

; One line of text, from the left $R1 and the top $R2, $R3 high.
!macro updText NAME HEIGHT WEIGHT COLOR
  ReadEnvStr $R4 "PETALBOOK_FONT"
  ReadEnvStr $R5 "${NAME}"
  !insertmacro updScale $R6 -${HEIGHT}
  System::Call 'gdi32::CreateFontW(i R6, i 0, i 0, i 0, i ${WEIGHT}, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, w R4)p.R7'
  System::Call 'gdi32::SelectObject(p $updCanvas, p R7)'
  System::Call 'gdi32::SetTextColor(p $updCanvas, i ${COLOR})'
  IntOp $R8 $updWidth - $updEdge
  IntOp $R9 $R2 + $R3
  System::Call '*(i R1, i R2, i R8, i R9)p.R0'
  ; One line, in the middle of its height, cut with dots, no accelerators.
  System::Call 'user32::DrawTextW(p $updCanvas, w R5, i -1, p R0, i 0x8824)'
  System::Free $R0
!macroend

; $R0: canvas, $R1 to $R4: the rectangle, $R5: its colour.
Function updRounded
  System::Call 'gdi32::CreateSolidBrush(i R5)p.R6'
  System::Call 'gdi32::SelectObject(p R0, p R6)p.R7'
  IntOp $R8 $R4 - $R2
  System::Call 'gdi32::RoundRect(p R0, i R1, i R2, i R3, i R4, i R8, i R8)'
  System::Call 'gdi32::SelectObject(p R0, p R7)'
  System::Call 'gdi32::DeleteObject(p R6)'
FunctionEnd

Function updFill
  System::Call '*(i R1, i R2, i R3, i R4)p.R6'
  System::Call 'gdi32::CreateSolidBrush(i R5)p.R7'
  System::Call 'user32::FillRect(p R0, p R6, p R7)'
  System::Call 'gdi32::DeleteObject(p R7)'
  System::Free $R6
FunctionEnd

; The line at the time $0 since the window came.
Function updLine
  StrCpy $R0 $updFine
  StrCpy $R1 0
  StrCpy $R2 0
  IntOp $R3 $updBarWidth * ${UPD_FINE}
  IntOp $R4 $updBarHeight * ${UPD_FINE}
  StrCpy $R5 $updGround
  Call updFill
  ; RoundRect leaves out the right and the lower edge.
  IntOp $R3 $R3 + 1
  IntOp $R4 $R4 + 1
  StrCpy $R5 $updTrack
  Call updRounded
  ; It runs from beyond the left end to beyond the right one, slower at both.
  IntOp $1 $0 % ${UPD_ROUND}
  IntOp $1 $1 * 1000
  IntOp $1 $1 / ${UPD_ROUND}
  IntOp $2 $1 * $1
  IntOp $2 $2 / 1000
  IntOp $3 $1 * 2
  IntOp $3 3000 - $3
  IntOp $2 $2 * $3
  IntOp $2 $2 / 1000
  IntOp $9 $R3 * 2
  IntOp $9 $9 / 5
  IntOp $4 $R3 + $9
  IntOp $4 $4 * $2
  IntOp $4 $4 / 1000
  IntOp $R1 $4 - $9
  IntOp $R3 $R1 + $9
  StrCpy $R5 ${UPD_COLOR}
  Call updRounded
  IntOp $R3 $updBarWidth * ${UPD_FINE}
  IntOp $R4 $updBarHeight * ${UPD_FINE}
  System::Call 'gdi32::StretchBlt(p $updCanvas, i $updEdge, i $updBarTop, i $updBarWidth, i $updBarHeight, p $updFine, i 0, i 0, i R3, i R4, i 0xCC0020)'
FunctionEnd

; Whether a window of the app is on the screen, whatever kind.
Function updLook
  StrCpy $updFound 0
  StrCpy $1 0
  ${do}
    System::Call 'user32::FindWindowExW(p 0, p r1, p 0, p 0)p.r1'
    ${if} $1 P= 0
      ${exitDo}
    ${endif}
    System::Call 'user32::IsWindowVisible(p r1)i.r2'
    ${if} $2 = 0
      ${continue}
    ${endif}
    System::Call 'user32::GetWindowThreadProcessId(p r1, *i.r3)'
    System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i r3)p.r4'
    ${if} $4 P= 0
      ${continue}
    ${endif}
    StrCpy $5 ""
    System::Call 'kernel32::QueryFullProcessImageNameW(p r4, i 0, w.r5, *i ${NSIS_MAX_STRLEN})'
    System::Call 'kernel32::CloseHandle(p r4)'
    ${if} $5 == $updProgram
      StrCpy $updFound 1
      ${exitDo}
    ${endif}
  ${loop}
FunctionEnd

Function updMake
  ; Sharp on every screen. No answer where Windows does not know it.
  System::Call 'user32::SetProcessDpiAwarenessContext(p -4)'
  ; The same button in the taskbar as the app's.
  System::Call 'shell32::SetCurrentProcessExplicitAppUserModelID(w "${APP_ID}")'

  ; In the middle of the screen that the app was on.
  ReadEnvStr $1 "PETALBOOK_X"
  ReadEnvStr $2 "PETALBOOK_Y"
  System::Call 'user32::MonitorFromPoint(i r1, i r2, i 1)p.r3'
  StrCpy $updDpi 96
  System::Call 'shcore::GetDpiForMonitor(p r3, i 0, *i.r4, *i.r5)i.r6'
  ${if} $6 == 0
    StrCpy $updDpi $4
  ${endif}
  System::Call '*(i 40, i, i, i, i, i, i, i, i, i)p.r0'
  System::Call 'user32::GetMonitorInfoW(p r3, p r0)'
  System::Call '*$0(i, i, i, i, i, i .r5, i .r6, i .r7, i .r8, i)'
  System::Free $0
  !insertmacro updScale $updWidth ${UPD_WIDTH}
  !insertmacro updScale $updHeight ${UPD_HEIGHT}
  !insertmacro updScale $updEdge ${UPD_EDGE}
  !insertmacro updScale $updBarHeight ${UPD_BAR}
  IntOp $updBarWidth $updWidth - $updEdge
  IntOp $updBarWidth $updBarWidth - $updEdge
  IntOp $updBarTop $updHeight - $updEdge
  IntOp $updBarTop $updBarTop - $updBarHeight
  IntOp $5 $5 + $7
  IntOp $5 $5 - $updWidth
  IntOp $5 $5 / 2
  IntOp $6 $6 + $8
  IntOp $6 $6 - $updHeight
  IntOp $6 $6 / 2

  ReadEnvStr $1 "PETALBOOK_TITLE"
  ; Layered, with a button in the taskbar; a popup that draws nothing itself.
  System::Call 'user32::CreateWindowExW(i 0x80000|0x40000, w "STATIC", w r1, i 0x80000000|0xD, i r5, i r6, i $updWidth, i $updHeight, p 0, p 0, p 0, p 0)p.r9'
  StrCpy $updWindow $9
  ${if} $updWindow P= 0
    Return
  ${endif}
  System::Call 'user32::SetLayeredWindowAttributes(p $updWindow, i 0, i 0, i 2)'

  ReadEnvStr $1 "PETALBOOK_THEME"
  ${if} $1 == "dark"
    StrCpy $updGround 0x0A0A0A
    StrCpy $updTrack 0x262626
    StrCpy $7 0xF5F5F5
    StrCpy $8 0xBABABA
    StrCpy $9 0x333333
  ${else}
    StrCpy $updGround 0xFFFFFF
    StrCpy $updTrack 0xE5E5E5
    StrCpy $7 0x171717
    StrCpy $8 0x515151
    StrCpy $9 0xD4D4D4
  ${endif}

  System::Call 'user32::GetDC(p $updWindow)p.r0'
  StrCpy $updScreen $0
  System::Call 'gdi32::CreateCompatibleDC(p r0)p.r1'
  StrCpy $updCanvas $1
  System::Call 'gdi32::CreateCompatibleBitmap(p r0, i $updWidth, i $updHeight)p.r2'
  System::Call 'gdi32::SelectObject(p r1, p r2)'
  System::Call 'gdi32::CreateCompatibleDC(p r0)p.r1'
  StrCpy $updFine $1
  IntOp $3 $updBarWidth * ${UPD_FINE}
  IntOp $4 $updBarHeight * ${UPD_FINE}
  System::Call 'gdi32::CreateCompatibleBitmap(p r0, i r3, i r4)p.r2'
  System::Call 'gdi32::SelectObject(p r1, p r2)'
  ; No outline (NULL_PEN); smooth when made smaller (HALFTONE).
  System::Call 'gdi32::GetStockObject(i 8)p.r2'
  System::Call 'gdi32::SelectObject(p r1, p r2)'
  System::Call 'gdi32::SetStretchBltMode(p $updCanvas, i 4)'
  System::Call 'gdi32::SetBrushOrgEx(p $updCanvas, i 0, i 0, p 0)'

  StrCpy $R0 $updCanvas
  StrCpy $R1 0
  StrCpy $R2 0
  StrCpy $R3 $updWidth
  StrCpy $R4 $updHeight
  StrCpy $R5 $updGround
  Call updFill
  ; An edge, as a white window may lie on a white one. From Windows 11 on Windows
  ; gives round corners, along which its own edge has the same colour, and a shadow.
  System::Call '*(i 0, i 0, i $updWidth, i $updHeight)p.r2'
  System::Call 'gdi32::CreateSolidBrush(i r9)p.r3'
  System::Call 'user32::FrameRect(p $updCanvas, p r2, p r3)'
  System::Free $2
  System::Call 'dwmapi::DwmSetWindowAttribute(p $updWindow, i 33, *i 2, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $updWindow, i 34, *i r9, i 4)'
  System::Call 'dwmapi::DwmSetWindowAttribute(p $updWindow, i 2, *i 2, i 4)'
  System::Call '*(i 0, i 0, i 0, i 1)p.r2'
  System::Call 'dwmapi::DwmExtendFrameIntoClientArea(p $updWindow, p r2)'
  System::Free $2

  ; The installer's own icon is the app's.
  !insertmacro updScale $3 ${UPD_ICON}
  System::Call 'kernel32::GetModuleHandleW(p 0)p.r1'
  System::Call 'user32::LoadImageW(p r1, p 103, i 1, i r3, i r3, i 0)p.r2'
  System::Call 'user32::DrawIconEx(p $updCanvas, i $updEdge, i $updEdge, p r2, i r3, i r3, i 0, p 0, i 3)'
  SendMessage $updWindow 0x80 1 $2
  System::Call 'user32::LoadImageW(p r1, p 103, i 1, i 16, i 16, i 0)p.r2'
  SendMessage $updWindow 0x80 0 $2

  System::Call 'gdi32::SetBkMode(p $updCanvas, i 1)'
  IntOp $R1 $updEdge + $3
  !insertmacro updScale $R3 16
  IntOp $R1 $R1 + $R3
  StrCpy $R2 $updEdge
  !insertmacro updScale $R3 26
  !insertmacro updText "PETALBOOK_TITLE" 16 600 r7
  IntOp $R2 $R2 + $R3
  !insertmacro updScale $R3 22
  !insertmacro updText "PETALBOOK_LINE" 13 400 r8
FunctionEnd

Function updClose
  ${if} $updStill = 0
    StrCpy $1 255
    ${doWhile} $1 > 0
      System::Call 'user32::SetLayeredWindowAttributes(p $updWindow, i 0, i r1, i 2)'
      IntOp $1 $1 - 32
      Sleep 15
    ${loop}
  ${endif}
  System::Call 'user32::DestroyWindow(p $updWindow)'
FunctionEnd

Function updStart
  ${if} ${FileExists} $updProgram
    ; As the installer starts it: it need not give way to anybody.
    Exec '"$updProgram" --updated'
  ${else}
    ReadEnvStr $1 "PETALBOOK_FAILED"
    System::Call 'user32::MessageBoxW(p 0, w r1, w "${PRODUCT_NAME}", i 0x10030)'
  ${endif}
FunctionEnd

Function showUpdating
  ; Never stands in the folder that is replaced.
  SetOutPath $TEMP
  InitPluginsDir
  ReadEnvStr $updProgram "PETALBOOK_PROGRAM"
  ReadEnvStr $1 "PETALBOOK_INSTALLER"
  ${if} $updProgram == ""
  ${orIf} $1 == ""
    Return
  ${endif}
  ; To wait for it, and to ask how it ended.
  System::Call 'kernel32::OpenProcess(i 0x101000, i 0, i r1)p.r2'
  StrCpy $updInstaller $2
  ; Stays loaded between the calls.
  System::Call 'kernel32::LoadLibraryW(w "$PLUGINSDIR\System.dll")'
  ; With the animations of Windows turned off nothing moves.
  System::Call 'user32::SystemParametersInfoW(i 0x1042, i 0, *i 1 r1, i 0)'
  StrCpy $updStill 0
  ${if} $1 = 0
    StrCpy $updStill 1
  ${endif}
  Call updMake
  ${if} $updWindow P= 0
    Return
  ${endif}
  System::Call 'user32::ShowWindow(p $updWindow, i 4)'
  System::Call '*(&i64)p.r8'
  System::Call 'kernel32::GetTickCount()i.r0'
  StrCpy $updBegan $0
  StrCpy $updEnded -1
  StrCpy $updOpaque 0
  StrCpy $7 0
  ${do}
    ${do}
      System::Call 'user32::PeekMessageW(p r8, p 0, i 0, i 0, i 1)i.r1'
      ${if} $1 = 0
        ${exitDo}
      ${endif}
      System::Call 'user32::DispatchMessageW(p r8)'
    ${loop}
    ; Somebody closed it.
    System::Call 'user32::IsWindow(p $updWindow)i.r1'
    ${if} $1 = 0
      Return
    ${endif}
    System::Call 'kernel32::GetTickCount()i.r0'
    IntOp $0 $0 - $updBegan
    ${if} $updStill = 0
      Call updLine
    ${endif}
    System::Call 'gdi32::BitBlt(p $updScreen, i 0, i 0, i $updWidth, i $updHeight, p $updCanvas, i 0, i 0, i 0xCC0020)'
    ${if} $0 < ${UPD_FADE}
    ${andIf} $updStill = 0
      IntOp $1 $0 * 255
      IntOp $1 $1 / ${UPD_FADE}
      System::Call 'user32::SetLayeredWindowAttributes(p $updWindow, i 0, i r1, i 2)'
    ${elseif} $updOpaque = 0
      ; Windows gives round corners and a shadow only to one that is not layered.
      StrCpy $updOpaque 1
      System::Call 'user32::SetWindowLongW(p $updWindow, i -20, i 0x40000)'
    ${endif}

    IntOp $6 $0 - $7
    ${if} $6 > 400
      StrCpy $7 $0
      Call updLook
      ${if} $updFound = 1
        Call updClose
        Return
      ${endif}
      ${if} $updEnded < 0
        ; 0x102: it is still at work.
        System::Call 'kernel32::WaitForSingleObject(p $updInstaller, i 0)i.r1'
        ${if} $1 <> 0x102
          StrCpy $updEnded $0
          ; No answer: it had ended before the window came, which is too soon.
          System::Call 'kernel32::GetExitCodeProcess(p $updInstaller, *i.r2)i.r1'
          ${if} $1 = 0
          ${orIf} $2 <> 0
            ; Not installed.
            ${exitDo}
          ${endif}
        ${endif}
      ${else}
        IntOp $1 $0 - $updEnded
        ${if} $1 > ${UPD_START}
          ${exitDo}
        ${endif}
      ${endif}
      ${if} $0 > ${UPD_LONGEST}
        ${exitDo}
      ${endif}
    ${endif}
    Sleep 25
  ${loop}
  Call updClose
  Call updStart
FunctionEnd
