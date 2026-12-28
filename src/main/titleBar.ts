// The window without a title bar of its own (Core's apps.md §7.5): the page
// draws one row at the top and the system draws its controls over it. Pure
// functions.
import type { BrowserWindowConstructorOptions, Rectangle } from 'electron'

export interface TitleBar {
  // CSS px of the page.
  height: number
  // '#rrggbb', behind the controls and of their symbols.
  color: string
  symbolColor: string
}

// Until the page says otherwise.
export const usualHeight = 55

// Whether windows are made without a frame. Only a web that draws the row can
// be used in one, as nothing else moves the window or opens the menu, so the
// answer is core.json's, for the interface it pins. A developer's own (own) draws
// it. A run from the sources may be told either way.
export function integrated(core: { titleBar: boolean }, run: { packaged: boolean; own: boolean; on: boolean; off: boolean }): boolean {
  if (!run.packaged && run.off) return false
  return core.titleBar || run.own || (run.on && !run.packaged)
}

// What the page's row needs free of the controls, in CSS px, and the most the
// controls take, which does not change with the zoom (apps.md §7.5).
const freeWidth = 380
const controlsWidth = 140

// The controls and the menu button need room beside the page's own, more of it
// when the page is zoomed in, but no more than its screen has.
export function minWidth(integrated: boolean, zoom = 1, screenWidth = Infinity): number {
  if (!integrated) return 360
  return Math.max(600, Math.min(Math.ceil(freeWidth * zoom + controlsWidth), screenWidth))
}

// A window made wider, moved to the left where it would leave its screen.
export function widened(bounds: Rectangle, width: number, area: Rectangle): Rectangle {
  const last = Math.max(area.x, area.x + area.width - width)
  return { ...bounds, x: Math.min(bounds.x, last), width }
}

export function windowOptions(
  platform: NodeJS.Platform,
  how: { integrated: boolean; dark: boolean; headless: boolean },
): BrowserWindowConstructorOptions {
  const size = { minWidth: minWidth(how.integrated) }
  if (!how.integrated) return size
  if (platform === 'darwin') return { ...size, titleBarStyle: 'hidden', titleBarOverlay: true, trafficLightPosition: buttonPosition(usualHeight) }
  // Electron 45 crashes when it draws the controls with no display.
  if (how.headless) return { ...size, titleBarStyle: 'hidden' }
  const colors = how.dark ? { color: '#0a0a0a', symbolColor: '#fafafa' } : { color: '#ffffff', symbolColor: '#0a0a0a' }
  return { ...size, titleBarStyle: 'hidden', titleBarOverlay: overlay({ height: usualHeight, ...colors }, 1) }
}

// The controls keep their size when the page is zoomed; the row does not.
export const stripHeight = (height: number, zoom: number): number => Math.round(height * zoom)

// Nothing is painted behind the controls, so that the row shows. The color
// still counts: on Linux the ground of a hovered control is made from it.
export const overlay = (bar: TitleBar, zoom: number) => ({
  height: stripHeight(bar.height, zoom),
  color: `${bar.color}00`,
  symbolColor: bar.symbolColor,
})

// What cuts the corners of a page that lies over a window's own. macOS and Windows
// cut the whole window. On Linux Chromium cuts the page of one without a frame,
// by this much and not while it fills the screen, and no view above it.
export const cornerRadius = (platform: NodeJS.Platform, integrated: boolean, fills: boolean): number =>
  platform === 'linux' && integrated && !fills ? 8 : 0

// macOS: its buttons are 16 px high.
export const buttonPosition = (strip: number) => ({ x: 18, y: Math.round((strip - 16) / 2) })

const findSize = { width: 360, height: 48 }

// The find bar: at the right, below the title row where there is one, with as
// much room at the left in a window too narrow for it.
export const findPlace = (width: number, strip: number): Rectangle => ({
  x: Math.max(16, width - findSize.width - 16),
  y: strip + 8,
  width: Math.min(findSize.width, width - 32),
  height: findSize.height,
})

// Its view, with the room for the shadow that float.css leaves around it.
export const findView = (width: number, strip: number): Rectangle => {
  const bar = findPlace(width, strip)
  return { x: bar.x - 12, y: bar.y - 6, width: bar.width + 24, height: bar.height + 18 }
}
