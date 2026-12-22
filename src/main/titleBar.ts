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
// answer is core.json's. A run from the sources may try another engine.
export function integrated(core: { titleBar: boolean }, run: { packaged: boolean; trial: boolean }): boolean {
  return core.titleBar || (run.trial && !run.packaged)
}

// The controls and the menu button need room beside the page's own.
export const minWidth = (integrated: boolean): number => (integrated ? 600 : 360)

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

// macOS: its buttons are 16 px high.
export const buttonPosition = (strip: number) => ({ x: 18, y: Math.round((strip - 16) / 2) })

const findSize = { width: 360, height: 48 }

// The find bar: at the right, below the title row where there is one.
export const findPlace = (width: number, strip: number): Rectangle => ({
  x: Math.max(0, width - findSize.width - 16),
  y: strip + 8,
  ...findSize,
})
