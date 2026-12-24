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

; Round, with a shadow, on every Windows: Windows 10 rounds no window, and Windows 11
; none without a graphics driver. So the window is one picture with an alpha for each
; pixel, drawn once with GDI+, which is part of Windows; only the line is drawn again.

!define UPD_WIDTH 400
!define UPD_EDGE 28
!define UPD_ICON 48
!define UPD_GAP 24
!define UPD_BAR 6
; Corner and shadow of a dialog in the app: rounded-xl, and shadow-2xl
; (0 25px 50px -12px, a quarter black).
!define UPD_CORNER 14
!define UPD_SHADOW 64
!define UPD_SHADOW_DOWN 25
!define UPD_SHADOW_BLUR 50
!define UPD_SHADOW_LESS 12
; Around the card, room for the shadow: 25 + 50 - 12, and one.
!define UPD_ROOM 64
; Shapes are placed by sixteenths of a pixel: 1/16 as a float.
!define UPD_FINE 16
!define UPD_FINE_FLOAT 0x3D800000
!define UPD_COLOR 0xFFBE185D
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
Var updWidth
Var updHeight
Var updEdge
Var updRoom
Var updCanvas
Var updGraphics
Var updBrush
Var updPath
Var updInfo
Var updBlend
Var updDirty
Var updBarLeft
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

; A picture in memory, 32 bits for each pixel, from the top: its bits and a canvas on it.
!macro updPicture BITS CANVAS WIDTH HEIGHT
  System::Call '*(i 40, i ${WIDTH}, i -${HEIGHT}, &i2 1, &i2 32, i 0, i 0, i 0, i 0, i 0, i 0)p.R0'
  System::Call 'gdi32::CreateDIBSection(p 0, p R0, i 0, *p .R1, p 0, i 0)p.R2'
  System::Free $R0
  System::Call 'gdi32::CreateCompatibleDC(p 0)p.R3'
  System::Call 'gdi32::SelectObject(p R3, p R2)'
  StrCpy ${BITS} $R1
  StrCpy ${CANVAS} $R3
!macroend

; One line of text, from the left $R1 and the top $R2, $R3 high.
!macro updText NAME HEIGHT WEIGHT COLOR
  ReadEnvStr $R4 "PETALBOOK_FONT"
  ReadEnvStr $R5 "${NAME}"
  !insertmacro updScale $R6 -${HEIGHT}
  System::Call 'gdi32::CreateFontW(i R6, i 0, i 0, i 0, i ${WEIGHT}, i 0, i 0, i 0, i 1, i 0, i 0, i 5, i 0, w R4)p.R7'
  System::Call 'gdi32::SelectObject(p $updCanvas, p R7)'
  System::Call 'gdi32::SetTextColor(p $updCanvas, i ${COLOR})'
  StrCpy $R8 $updBarWidth
  IntOp $R9 $R2 + $R3
  System::Call '*(i R1, i R2, i R8, i R9)p.R0'
  ; One line, in the middle of its height, cut with dots, no accelerators.
  System::Call 'user32::DrawTextW(p $updCanvas, w R5, i -1, p R0, i 0x8824)'
  System::Free $R0
!macroend

; Left $R1, top $R2, $R3 wide, $R4 high, corners $R5 across, all in sixteenths; colour $R6.
Function updRounded
  System::Call 'gdiplus::GdipResetPath(p $updPath)'
  IntOp $R7 $R1 + $R3
  IntOp $R7 $R7 - $R5
  IntOp $R8 $R2 + $R4
  IntOp $R8 $R8 - $R5
  ; The angles are floats: 180, 270, 0 and 90 degrees, and 90 on from each.
  System::Call 'gdiplus::GdipAddPathArcI(p $updPath, i R1, i R2, i R5, i R5, i 0x43340000, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p $updPath, i R7, i R2, i R5, i R5, i 0x43870000, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p $updPath, i R7, i R8, i R5, i R5, i 0, i 0x42B40000)'
  System::Call 'gdiplus::GdipAddPathArcI(p $updPath, i R1, i R8, i R5, i R5, i 0x42B40000, i 0x42B40000)'
  System::Call 'gdiplus::GdipClosePathFigure(p $updPath)'
  System::Call 'gdiplus::GdipSetSolidFillColor(p $updBrush, i R6)'
  System::Call 'gdiplus::GdipFillPath(p $updGraphics, p $updBrush, p $updPath)'
FunctionEnd

; The card, larger by $0 pixels on each side: $R1 to $R4 for updRounded.
!macro updCard DOWN
  IntOp $R1 $updRoom - $0
  IntOp $R2 $R1 + ${DOWN}
  IntOp $R3 $updWidth + $0
  IntOp $R3 $R3 + $0
  IntOp $R4 $updHeight + $0
  IntOp $R4 $R4 + $0
  IntOp $R1 $R1 * ${UPD_FINE}
  IntOp $R2 $R2 * ${UPD_FINE}
  IntOp $R3 $R3 * ${UPD_FINE}
  IntOp $R4 $R4 * ${UPD_FINE}
!macroend

; From the outside to the inside, one shape on the other, each only as much darker as
; one step of the alpha: as soft as eight bits allow.
Function updShadow
  !insertmacro updScale $1 ${UPD_SHADOW_BLUR}
  !insertmacro updScale $2 ${UPD_SHADOW_LESS}
  !insertmacro updScale $3 ${UPD_SHADOW_DOWN}
  !insertmacro updScale $4 ${UPD_CORNER}
  IntOp $5 $1 * 2
  StrCpy $6 0
  StrCpy $7 0
  ${doWhile} $6 < $5
    IntOp $6 $6 + 1
    ; 0 to 1000 from the outer end of the blur to the inner one, slower at both.
    IntOp $8 $6 * 1000
    IntOp $8 $8 / $5
    IntOp $9 $8 * 2
    IntOp $9 3000 - $9
    IntOp $8 $8 * $8
    IntOp $8 $8 / 1000
    IntOp $8 $8 * $9
    IntOp $8 $8 / 1000
    IntOp $8 $8 * ${UPD_SHADOW}
    IntOp $8 $8 / 1000
    IntOp $9 $8 - $7
    ${if} $9 > 0
      StrCpy $7 $8
      IntOp $0 $1 - $2
      IntOp $0 $0 - $6
      !insertmacro updCard $3
      ${if} $R4 <= 0
        ${exitDo}
      ${endif}
      IntOp $R5 $5 - $6
      IntOp $R5 $R5 + $4
      IntOp $R5 $R5 * 2
      IntOp $R5 $R5 * ${UPD_FINE}
      ${if} $R5 > $R4
        StrCpy $R5 $R4
      ${endif}
      IntOp $R6 $9 << 24
      Call updRounded
    ${endif}
  ${loop}
FunctionEnd

; The line at the time $0 since the window came.
Function updLine
  IntOp $4 $updBarLeft * ${UPD_FINE}
  IntOp $5 $updBarTop * ${UPD_FINE}
  IntOp $6 $updBarWidth * ${UPD_FINE}
  IntOp $8 $updBarHeight * ${UPD_FINE}
  System::Call 'gdiplus::GdipSetSolidFillColor(p $updBrush, i 0xFF$updGround)'
  System::Call 'gdiplus::GdipFillRectangleI(p $updGraphics, p $updBrush, i r4, i r5, i r6, i r8)'
  StrCpy $R1 $4
  StrCpy $R2 $5
  StrCpy $R3 $6
  StrCpy $R4 $8
  StrCpy $R5 $8
  StrCpy $R6 0xFF$updTrack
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
  IntOp $9 $6 * 2
  IntOp $9 $9 / 5
  IntOp $R3 $6 + $9
  IntOp $R3 $R3 * $2
  IntOp $R3 $R3 / 1000
  ; What of it lies on the track, round at both ends however short.
  IntOp $R1 $R3 - $9
  ${if} $R1 < 0
    StrCpy $R1 0
  ${endif}
  ${if} $R3 > $6
    StrCpy $R3 $6
  ${endif}
  IntOp $R3 $R3 - $R1
  ${if} $R3 <= 0
    Return
  ${endif}
  ${if} $R4 > $R3
    StrCpy $R4 $R3
  ${endif}
  StrCpy $R5 $R4
  IntOp $R1 $R1 + $4
  IntOp $R2 $8 - $R4
  IntOp $R2 $R2 / 2
  IntOp $R2 $R2 + $5
  StrCpy $R6 ${UPD_COLOR}
  Call updRounded
FunctionEnd

; Puts the picture on the screen, $1 of 255 there; $2: the part that changed, or 0.
Function updShow
  IntOp $1 $1 << 16
  IntOp $1 $1 | 0x1000000
  System::Call '*$updBlend(i r1)'
  IntOp $1 $updInfo + 36
  System::Call '*$1(p r2)'
  System::Call 'user32::UpdateLayeredWindowIndirect(p $updWindow, p $updInfo)'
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
  !insertmacro updScale $updEdge ${UPD_EDGE}
  !insertmacro updScale $updRoom ${UPD_ROOM}
  !insertmacro updScale $updBarHeight ${UPD_BAR}
  !insertmacro updScale $R3 ${UPD_ICON}
  ; The same edge on all sides, with the line and without.
  IntOp $updHeight $updEdge + $R3
  ${if} $updStill = 0
    !insertmacro updScale $R3 ${UPD_GAP}
    IntOp $updBarTop $updHeight + $R3
    IntOp $updHeight $updBarTop + $updBarHeight
    IntOp $updBarTop $updBarTop + $updRoom
  ${endif}
  IntOp $updHeight $updHeight + $updEdge
  IntOp $updBarLeft $updRoom + $updEdge
  IntOp $updBarWidth $updWidth - $updEdge
  IntOp $updBarWidth $updBarWidth - $updEdge
  IntOp $R8 $updRoom * 2
  IntOp $R9 $updHeight + $R8
  IntOp $R8 $updWidth + $R8
  IntOp $5 $5 + $7
  IntOp $5 $5 - $R8
  IntOp $5 $5 / 2
  IntOp $6 $6 + $8
  IntOp $6 $6 - $R9
  IntOp $6 $6 / 2

  ReadEnvStr $1 "PETALBOOK_TITLE"
  ; Layered, with a button in the taskbar; a popup that draws nothing itself.
  System::Call 'user32::CreateWindowExW(i 0x80000|0x40000, w "STATIC", w r1, i 0x80000000|0xD, i r5, i r6, i R8, i R9, p 0, p 0, p 0, p 0)p.r9'
  StrCpy $updWindow $9
  ${if} $updWindow P= 0
    Return
  ${endif}

  ReadEnvStr $1 "PETALBOOK_THEME"
  ${if} $1 == "dark"
    StrCpy $updGround 0A0A0A
    StrCpy $updTrack 262626
    StrCpy $7 0xF5F5F5
    StrCpy $8 0xBABABA
    StrCpy $9 0xFF333333
  ${else}
    StrCpy $updGround FFFFFF
    StrCpy $updTrack E5E5E5
    StrCpy $7 0x171717
    StrCpy $8 0x515151
    StrCpy $9 0x1A000000
  ${endif}

  ; The whole picture. GDI+ draws into its bits, premultiplied as the screen takes it.
  !insertmacro updPicture $1 $2 $R8 $R9
  System::Call '*(i 1, p 0, i 0, i 0)p.r3'
  System::Call 'gdiplus::GdiplusStartup(*p .r5, p r3, p 0)'
  System::Free $3
  IntOp $3 $R8 * 4
  System::Call 'gdiplus::GdipCreateBitmapFromScan0(i R8, i R9, i r3, i 0xE200B, p r1, *p .r4)'
  System::Call 'gdiplus::GdipGetImageGraphicsContext(p r4, *p .r5)'
  StrCpy $updGraphics $5
  System::Call 'gdiplus::GdipCreateSolidFill(i 0, *p .r5)'
  StrCpy $updBrush $5
  System::Call 'gdiplus::GdipCreatePath(i 0, *p .r5)'
  StrCpy $updPath $5
  ; Smooth, and a pixel begins at its edge, not in its middle.
  System::Call 'gdiplus::GdipSetSmoothingMode(p $updGraphics, i 5)'
  System::Call 'gdiplus::GdipSetPixelOffsetMode(p $updGraphics, i 4)'
  System::Call 'gdiplus::GdipSetInterpolationMode(p $updGraphics, i 5)'

  ; How it goes on the screen (UPDATELAYEREDWINDOWINFO).
  System::Call '*(i R8, i R9)p.r3'
  System::Call '*(i 0, i 0)p.r4'
  System::Call '*(i 0)p.r5'
  StrCpy $updBlend $5
  System::Call '*(i 40, p 0, p 0, p r3, p r2, p r4, i 0, p r5, i 2, p 0)p.r5'
  StrCpy $updInfo $5
  IntOp $3 $updBarLeft + $updBarWidth
  IntOp $4 $updBarTop + $updBarHeight
  System::Call '*(i $updBarLeft, i $updBarTop, i r3, i r4)p.r5'
  StrCpy $updDirty $5

  ; What is on the card, inside its edges, on its ground: Windows writes text
  ; without an alpha.
  !insertmacro updScale $3 ${UPD_ICON}
  !insertmacro updPicture $4 $updCanvas $updBarWidth $3
  System::Call '*(i 0, i 0, i $updBarWidth, i r3)p.r5'
  System::Call 'gdi32::CreateSolidBrush(i 0x$updGround)p.r6'
  System::Call 'user32::FillRect(p $updCanvas, p r5, p r6)'
  System::Free $5

  ; The installer's own icon is the app's.
  System::Call 'kernel32::GetModuleHandleW(p 0)p.r1'
  System::Call 'user32::LoadImageW(p r1, p 103, i 1, i r3, i r3, i 0)p.r2'
  System::Call 'user32::DrawIconEx(p $updCanvas, i 0, i 0, p r2, i r3, i r3, i 0, p 0, i 3)'
  SendMessage $updWindow 0x80 1 $2
  System::Call 'user32::LoadImageW(p r1, p 103, i 1, i 16, i 16, i 0)p.r2'
  SendMessage $updWindow 0x80 0 $2

  System::Call 'gdi32::SetBkMode(p $updCanvas, i 1)'
  !insertmacro updScale $R3 16
  IntOp $R1 $3 + $R3
  StrCpy $R2 0
  !insertmacro updScale $R3 26
  !insertmacro updText "PETALBOOK_TITLE" 16 600 r7
  IntOp $R2 $R2 + $R3
  !insertmacro updScale $R3 22
  !insertmacro updText "PETALBOOK_LINE" 13 400 r8
  ; The title is the window's name; this one, never painted, tells a screen reader the
  ; second line.
  IntOp $R6 $updBarLeft + $R1
  IntOp $R7 $R2 + $updRoom
  IntOp $R7 $R7 + $updEdge
  IntOp $R8 $R8 - $R1
  System::Call 'user32::CreateWindowExW(i 0, w "STATIC", w R5, i 0x50000000, i R6, i R7, i R8, i R3, p $updWindow, p 0, p 0, p 0)'
  System::Call 'gdi32::GdiFlush()'

  System::Call 'gdiplus::GdipScaleWorldTransform(p $updGraphics, i ${UPD_FINE_FLOAT}, i ${UPD_FINE_FLOAT}, i 0)'
  Push $9
  Push $4
  Push $3
  Call updShadow
  Pop $3
  Pop $4
  Pop $9
  ; An edge of one pixel around the card, as a white one may lie on a white window.
  !insertmacro updScale $R5 ${UPD_CORNER}
  IntOp $R5 $R5 * 2
  IntOp $R5 $R5 + 2
  IntOp $R5 $R5 * ${UPD_FINE}
  StrCpy $0 1
  !insertmacro updCard 0
  StrCpy $R6 $9
  Call updRounded
  IntOp $R5 $R5 - 32
  StrCpy $0 0
  !insertmacro updCard 0
  StrCpy $R6 0xFF$updGround
  Call updRounded

  ; Pixel by pixel, taken as opaque.
  System::Call 'gdiplus::GdipResetWorldTransform(p $updGraphics)'
  IntOp $5 $updBarWidth * 4
  System::Call 'gdiplus::GdipCreateBitmapFromScan0(i $updBarWidth, i r3, i r5, i 0x22009, p r4, *p .r6)'
  IntOp $5 $updRoom + $updEdge
  System::Call 'gdiplus::GdipDrawImageRectI(p $updGraphics, p r6, i r5, i r5, i $updBarWidth, i r3)'
  System::Call 'gdiplus::GdipScaleWorldTransform(p $updGraphics, i ${UPD_FINE_FLOAT}, i ${UPD_FINE_FLOAT}, i 0)'
FunctionEnd

Function updClose
  ${if} $updStill = 0
    StrCpy $1 255
    ${doWhile} $1 > 0
      Push $1
      StrCpy $2 0
      Call updShow
      Pop $1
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
  StrCpy $1 0
  StrCpy $2 0
  Call updShow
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
    ${if} $0 < ${UPD_FADE}
    ${andIf} $updStill = 0
      IntOp $1 $0 * 255
      IntOp $1 $1 / ${UPD_FADE}
      StrCpy $2 0
      Call updShow
    ${elseif} $updOpaque = 0
      StrCpy $updOpaque 1
      StrCpy $1 255
      StrCpy $2 0
      Call updShow
    ${elseif} $updStill = 0
      StrCpy $1 255
      StrCpy $2 $updDirty
      Call updShow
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
