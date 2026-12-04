import type { MenuItemConstructorOptions } from "electron"

/**
 * The application menu. Windows and Linux get none: the window's header
 * has the navigation, and Electron's default File/Edit/View menu offers
 * nothing for this app. macOS always shows a menu bar; there it keeps what
 * users expect of every app: Quit, Hide, copy and paste in text fields
 * (macOS routes them through the Edit menu) and the Window commands.
 */
export function applicationMenu(
  platform: NodeJS.Platform,
): MenuItemConstructorOptions[] | null {
  if (platform !== "darwin") return null
  return [{ role: "appMenu" }, { role: "editMenu" }, { role: "windowMenu" }]
}
