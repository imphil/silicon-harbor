import { existsSync, mkdirSync } from "node:fs"
import { homedir, uptime, userInfo } from "node:os"
import { join } from "node:path"
import {
  app,
  BrowserWindow,
  clipboard,
  ipcMain,
  Menu,
  powerMonitor,
  screen,
  shell,
} from "electron"
import windowIcon from "../../build/icons/256x256.png?asset"
import { type AppInfo, IpcChannel } from "../shared/api.js"
import {
  ArtifactoryApi,
  ArtifactoryTokens,
} from "./credentials/artifactory-tokens.js"
import { loadComputerId } from "./credentials/computer-id.js"
import {
  type DeviceCode,
  GitHubSignIn,
  ghLogin,
  ghToken,
} from "./credentials/github.js"
import { GitHubToken } from "./credentials/github-token.js"
import { LiteLlmKey } from "./credentials/litellm.js"
import { CredentialService } from "./credentials/service.js"
import { Sidecars } from "./credentials/sidecar.js"
import { DevsyClient } from "./devsy/client.js"
import {
  buildCliEnv,
  defaultDevsyHome,
  executableSearchPath,
} from "./devsy/env.js"
import { CliRunner } from "./devsy/runner.js"
import { devsyBinaryPath } from "./devsy-path.js"
import { writeMachineSettings } from "./engine/machine.js"
import { writeLinuxPodmanSettings } from "./engine/podman.js"
import { type EngineProvider, EnvironmentService } from "./environments.js"
import { loadManifest } from "./installers/manifest.js"
import { registerIpc } from "./ipc.js"
import { LogStore } from "./log-store.js"
import { applicationMenu } from "./menu.js"
import { NodeHost } from "./requirements/host.js"
import { podmanDirs } from "./requirements/podman-machine.js"
import { RequirementService } from "./requirements/service.js"
import { userBinDir } from "./requirements/user-bin.js"
import { SettingsStore } from "./settings-store.js"
import { SetupLog } from "./setup-log.js"

// Tests run against a throwaway profile (settings, logs, Chromium caches) so
// they never touch the user's real one. Must happen before the app is ready.
if (process.env.SH_USER_DATA_DIR) {
  app.setPath("userData", process.env.SH_USER_DATA_DIR)
}

let mainWindow: BrowserWindow | null = null
let runner: CliRunner | null = null
let environments: EnvironmentService | null = null
let gitHubSignInForQuit: GitHubSignIn | null = null

function broadcast(channel: string, payload: unknown): void {
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed()) window.webContents.send(channel, payload)
  }
}

function startBackend(): void {
  const devsyHome = defaultDevsyHome(process.platform, homedir(), process.env)
  mkdirSync(devsyHome, { recursive: true })
  // Silicon Harbor's own Podman settings: on Linux its store
  // (engine/podman.ts), on Windows and macOS its machine (engine/machine.ts).
  const engineEnv =
    process.platform === "linux"
      ? writeLinuxPodmanSettings({
          homeDir: homedir(),
          env: process.env,
          userName: currentUserName(),
        })
      : process.platform === "win32" || process.platform === "darwin"
        ? writeMachineSettings({
            platform: process.platform,
            arch: process.arch,
            homeDir: homedir(),
            env: process.env,
          })
        : {}
  // Our own tools (docker-credential-icr). On the user's PATH (their own
  // `docker pull icr.io/…` needs the helper too) and, because GUI apps and
  // a PATH changed at runtime don't see it, explicitly on the Devsy CLI's.
  const binDir = userBinDir(process.platform, homedir(), process.env)
  const info = appInfo()
  runner = new CliRunner({
    // A missing binary surfaces as a failed operation with a clear message.
    binaryPath: info.devsyPath ?? "devsy",
    env: buildCliEnv({
      hostEnv: process.env,
      platform: process.platform,
      homeDir: homedir(),
      devsyHome,
      // Podman's install folders: a running app's PATH lacks them after
      // Podman was installed (Windows), and GUI apps get a minimal PATH (macOS).
      extraPathDirs: [binDir, ...podmanDirs(process.platform, process.env)],
      extra: engineEnv,
    }),
  })
  const client = new DevsyClient(runner)
  const settings = new SettingsStore(
    join(app.getPath("userData"), "settings.json"),
  )
  const logs = new LogStore(join(app.getPath("userData"), "logs"))
  const setupLog = new SetupLog(
    join(app.getPath("userData"), "logs", "setup.log"),
  )
  const host = new NodeHost({
    log: (entry) => setupLog.write(entry),
    homeDir: homedir(),
    userName: currentUserName(),
    // GUI apps on macOS get a minimal PATH; find Homebrew and Podman.
    env: {
      ...process.env,
      PATH: executableSearchPath(
        process.env.PATH ?? "",
        process.platform,
        homedir(),
      ),
    },
    openExternal: (url) => shell.openExternal(url),
  })
  // Set once the services below exist: they show and re-check the sign-in.
  let onSignInChange = () => {}
  const gitHubSignIn = new GitHubSignIn({
    host,
    writeClipboard: (text) => clipboard.writeText(text),
    onChange: () => onSignInChange(),
  })
  gitHubSignInForQuit = gitHubSignIn
  let computerId: Promise<string> | undefined
  const tokens = new ArtifactoryTokens({
    store: client,
    api: new ArtifactoryApi({ log: (entry) => setupLog.write(entry) }),
    computerId: () => {
      computerId ??= loadComputerId(
        host,
        join(app.getPath("userData"), "computer-id"),
      )
      return computerId
    },
    log: (entry) => setupLog.write(entry),
  })
  const githubToken = new GitHubToken({
    store: client,
    token: () => ghToken(host),
    login: () => ghLogin(host),
    log: (entry) => setupLog.write(entry),
  })
  const litellm = new LiteLlmKey(client)
  const sidecars = new Sidecars({
    store: client,
    tokens,
    github: githubToken,
    litellm,
    control: {
      status: (id) => client.credentialStatus(id),
      sync: (id, secret) => client.credentialSync(id, secret),
    },
    log: (entry) => setupLog.write(entry),
  })
  const credentials = new CredentialService({
    host,
    secrets: client,
    signIn: gitHubSignIn,
    tokens,
    sidecars,
    litellm,
    environments: () => environments ?? undefined,
    binDir,
    log: (entry) => setupLog.write(entry),
    onChange: (status) => broadcast(IpcChannel.evtCredentials, status),
  })
  environments = new EnvironmentService({
    client,
    logs,
    settings: () => settings.get(),
    watchDir: devsyHome,
    // Docker runs in a VM on macOS and Windows; a bind-mounted source is
    // slow there. On Linux the host folder is native and stays visible.
    cloneIntoVolume: cloneIntoVolumeFor(process.platform),
    provider: providerFor(process.platform),
    upCredentials: (id) => credentials.upCredentials(id),
    sidecar: (id) => sidecars.state(id),
    onDeleted: (id) => void credentials.environmentDeleted(id),
    onChange: (envs) => broadcast(IpcChannel.evtEnvironments, envs),
    onLog: (id, line) => broadcast(IpcChannel.evtLog, { id, line }),
  })
  setupLog.write(
    `Silicon Harbor ${info.appVersion} started (${process.platform} ${process.arch})`,
  )
  const requirements = new RequirementService({
    log: (entry) => setupLog.write(entry),
    host,
    manifest: loadManifest(),
    binDir,
    settings: () => settings.get(),
    updateSettings: (patch) => settings.update(patch),
    pendingFile: join(app.getPath("userData"), "requirements-pending.json"),
    signInGitHub: (onCode) => signInWithCode(gitHubSignIn, onCode),
    bootTime: () => Date.now() - uptime() * 1000,
    onChange: (list) => broadcast(IpcChannel.evtRequirements, list),
  })
  onSignInChange = () => {
    credentials.signInChanged()
    if (!gitHubSignIn.active) void requirements.check()
  }
  registerIpc({
    ipcMain,
    appInfo,
    environments,
    settings,
    client,
    devsyHome,
    writeClipboard: (text) => clipboard.writeText(text),
    requirements,
    credentials,
    setupLog: (lines) => setupLog.tail(lines),
  })
  void environments.start()
  void requirements.check()
  // Tokens and sidecars: shortly after start, every minute, and on wake-up.
  credentials.startSchedule()
  powerMonitor.on("resume", () => credentials.wake())
  // Keep "This computer" (and the header's Ready / issue status) current
  // while the app stays open. Credentials are checked when the renderer asks
  // (start, window focus, the Credentials page) and over 10 minutes old.
  setInterval(() => void requirements.check(), REQUIREMENTS_RECHECK_MS).unref()
}

/** Runs the shared GitHub sign-in, reporting its one-time code once known. */
async function signInWithCode(
  signIn: GitHubSignIn,
  onCode: (code: DeviceCode) => void,
): Promise<void> {
  let shown = ""
  const timer = setInterval(() => {
    const pending = signIn.pending
    if (pending && pending.code !== shown) {
      shown = pending.code
      onCode(pending)
    }
  }, 250)
  try {
    await signIn.run()
  } finally {
    clearInterval(timer)
  }
}

const REQUIREMENTS_RECHECK_MS = 60 * 60_000

function cloneIntoVolumeFor(platform: NodeJS.Platform): boolean {
  return platform === "darwin" || platform === "win32"
}

/** Devsy's provider: rootless Podman on every platform. */
function providerFor(_platform: NodeJS.Platform): EngineProvider {
  return "podman"
}

function currentUserName(): string {
  try {
    return userInfo().username
  } catch {
    return ""
  }
}

function appInfo(): AppInfo {
  const devsyPath = devsyBinaryPath({
    platform: process.platform,
    arch: process.arch,
    isPackaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
  })
  return {
    appVersion: app.getVersion(),
    electronVersion: process.versions.electron,
    platform: process.platform,
    arch: process.arch,
    devsyPath: existsSync(devsyPath) ? devsyPath : null,
  }
}

function createWindow(): void {
  // Sizes of the page, without the window frame: tall enough for every page
  // without a scrollbar, but never larger than the screen.
  const area = screen.getPrimaryDisplay().workAreaSize
  mainWindow = new BrowserWindow({
    useContentSize: true,
    width: Math.max(960, Math.min(1200, area.width - 40)),
    height: Math.max(640, Math.min(900, area.height - 80)),
    minWidth: 960,
    minHeight: 640,
    show: false,
    title: "Silicon Harbor",
    // Windows and macOS take the window icon from the app; Linux needs it here.
    ...(process.platform === "linux" ? { icon: windowIcon } : {}),
    webPreferences: {
      preload: join(__dirname, "../preload/index.js"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })

  mainWindow.once("ready-to-show", () => mainWindow?.show())
  // Without a menu there is no shortcut for the developer tools: F12 opens
  // them in development builds.
  if (!app.isPackaged)
    mainWindow.webContents.on("before-input-event", (_event, input) => {
      if (input.type === "keyDown" && input.key === "F12")
        mainWindow?.webContents.toggleDevTools()
    })
  mainWindow.on("closed", () => {
    mainWindow = null
  })

  // External links open in the user's browser, never inside the app.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url)
    return { action: "deny" }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(join(__dirname, "../renderer/index.html"))
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  void app.whenReady().then(() => {
    const menu = applicationMenu(process.platform)
    Menu.setApplicationMenu(menu ? Menu.buildFromTemplate(menu) : null)
    startBackend()
    createWindow()
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
    })
  })

  // Closing the window quits the app on every platform: environments keep
  // running in Docker regardless, and there is no tray icon.
  app.on("window-all-closed", () => app.quit())

  // Detached Devsy tasks keep running; only our followers and polls stop.
  app.on("will-quit", () => {
    gitHubSignInForQuit?.cancel()
    environments?.stop()
    runner?.killAll()
  })
}
