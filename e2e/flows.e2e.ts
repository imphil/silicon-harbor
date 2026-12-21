/**
 * User flows against the mock API (`?mock=1`), see src/renderer/src/lib/mock-api.ts.
 */
import { expect, test } from "@playwright/test"
import { type LaunchedApp, launch, openMock } from "./app"

let launched: LaunchedApp

test.beforeAll(async () => {
  launched = await launch()
  await launched.page.setViewportSize({ width: 960, height: 640 })
})

test.afterAll(async () => {
  await launched.app.close()
})

test("first run: set up the machine, then continue to environments", async () => {
  const page = await openMock(launched, {
    scenario: "first-run",
    platform: "mac",
  })

  await expect(page.locator("h1")).toHaveText("Set up your machine")
  // No main navigation during first-run setup.
  await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0)
  await expect(page.getByText("3 items need attention.")).toBeVisible()

  await page.getByRole("button", { name: "Fix all" }).click()
  await expect(page.getByText("Everything is ready.")).toBeVisible()
  await expect(page.getByText(/log out and back in/i).first()).toBeVisible()

  await page.getByRole("button", { name: "Continue" }).click()
  await expect(page.locator("h1")).toHaveText("Environments")
  await expect(page.getByTestId("empty-state")).toBeVisible()
  // This computer is ready, but a new user has no sign-ins yet: not "Ready".
  const health = page.getByTestId("health")
  await expect(health).toHaveText("3 issues")
  await expect(page.getByTestId("issue-bar")).toContainText(
    "3 sign-ins need attention.",
  )
  await health.click()
  await expect(page).toHaveURL(/#\/settings\/credentials$/)
  await expect(page.getByText("3 sign-ins need attention.")).toBeVisible()
})

test("create an environment: five steps, then running in the IDE", async () => {
  const page = await openMock(launched, { scenario: "empty", speed: 0.2 })

  await page.getByRole("button", { name: "New environment" }).first().click()
  const url = page.locator("#sh-repo-url")
  await expect(url).toBeFocused()
  await url.fill("git@github.ibm.com:chipdev/core-rtl.git")
  await expect(page.getByText("SSH addresses are not supported")).toBeVisible()
  await expect(
    page.getByRole("button", { name: "Create and open" }),
  ).toBeDisabled()

  await url.fill("https://github.ibm.com/chipdev/core-rtl")
  await expect(page.getByTestId("options-summary")).toContainText("core-rtl")
  // The IDE is chosen when opening, not when creating.
  await expect(page.getByLabel("Open with")).toHaveCount(0)
  await page.getByRole("button", { name: "Create and open" }).click()

  await expect(page).toHaveURL(/#\/environments\/core-rtl$/)
  await expect(page.locator("h1")).toHaveText("Setting up core-rtl")
  await expect(page.getByText("Getting the repository")).toBeVisible()
  await expect(
    page.getByText("Downloading and starting the environment"),
  ).toBeVisible()

  await expect(page.getByTestId("status-tag")).toHaveText("Running", {
    timeout: 15_000,
  })
  await expect(page.getByText("IBM Bob is open.")).toBeVisible()

  // The other installed IDE is one click away.
  await page.getByTestId("ide-menu").click()
  await expect(
    page.getByRole("menuitem", { name: "Open in VS Code" }),
  ).toBeVisible()
  await page.keyboard.press("Escape")

  await page.getByRole("tab", { name: "Log" }).click()
  await expect(page.getByTestId("log")).toContainText("Environment is ready")
  // Terminal colours show as colours, not as escape sequences.
  await expect(page.getByTestId("log")).toContainText("✔ setup done")
  await expect(page.getByTestId("log")).not.toContainText("[0m")
  await expect(
    page.getByTestId("log").locator("span", { hasText: /^2 warnings$/ }),
  ).toHaveCSS("color", "rgb(241, 194, 27)")

  await page.getByRole("link", { name: "Environments" }).first().click() // breadcrumb
  await expect(page.locator("table")).toContainText("core-rtl")
  await expect(
    page.getByRole("button", { name: "Open in IBM Bob" }),
  ).toBeVisible()
})

test("registry sign-in expired: plain-language error, sign in and retry", async () => {
  const page = await openMock(launched, { scenario: "empty" })

  await page.getByRole("button", { name: "New environment" }).first().click()
  await page
    .locator("#sh-repo-url")
    .fill("https://github.ibm.com/chipdev/denied-tb")
  await page.getByRole("button", { name: "Create and open" }).click()

  const alert = page.getByRole("alert")
  await expect(alert).toContainText(
    "Could not download the environment image",
    {
      timeout: 15_000,
    },
  )
  await expect(alert).toContainText("icr.io has probably expired")
  await expect(page.getByTestId("status-tag")).toHaveText("Problem")
  await expect(page.getByTestId("step-start")).toHaveAttribute(
    "data-state",
    "failed",
  )

  await page.getByRole("button", { name: "Sign in and retry" }).click()
  await expect(page.getByTestId("status-tag")).toHaveText("Running", {
    timeout: 15_000,
  })
  await expect(page.getByRole("alert")).toHaveCount(0)

  // The log shows the failed attempt folded away above the one that worked.
  await page.getByRole("tab", { name: "Log" }).click()
  const runs = page.getByTestId("log-run")
  await expect(runs).toHaveCount(2)
  await expect(runs.nth(0)).toContainText("Failed")
  await expect(runs.nth(0)).toHaveAttribute("aria-expanded", "false")
  await expect(runs.nth(1)).toContainText("Succeeded")
  await expect(runs.nth(1)).toHaveAttribute("aria-expanded", "true")
  const log = page.getByTestId("log")
  await expect(log).toContainText("Environment is ready")
  await expect(log).not.toContainText("expired")
  await runs.nth(0).click()
  await expect(log).toContainText("expired")
})

test("no scrollbar in a default-sized window", async () => {
  const empty = await openMock(launched, { scenario: "empty" })
  await empty.setViewportSize({ width: 1600, height: 1000 })
  await expect(empty.getByTestId("empty-state")).toBeVisible()
  const overflow = () =>
    empty.evaluate(
      () =>
        document.documentElement.scrollHeight -
        document.documentElement.clientHeight,
    )
  expect(await overflow()).toBe(0)

  // The window opens with 900 px of page height where the screen allows;
  // pages fit into 800 px, too (scaled screens).
  await empty.setViewportSize({ width: 1200, height: 800 })
  for (const route of [
    "/",
    "/settings/computer",
    "/settings/ide",
    "/environments/core-rtl",
  ]) {
    const page = await openMock(launched, { platform: "linux", route })
    await expect(page.locator("h1").first()).toBeVisible()
    expect(await overflow(), route).toBe(0)
  }
  await empty.setViewportSize({ width: 960, height: 640 })
})

test("open an environment in another IDE from the list", async () => {
  const page = await openMock(launched, { scenario: "default" })
  const row = page.locator("tr", { hasText: "core-rtl" })
  await expect(row).toContainText("VS Code")
  await page.getByRole("button", { name: "More actions for core-rtl" }).click()
  await expect(
    page.getByRole("menuitem", { name: "Open in VS Code" }),
  ).toHaveCount(0)
  await page.getByRole("menuitem", { name: "Open in IBM Bob" }).click()
  await expect(row).toContainText("IBM Bob")
  await expect(
    row.getByRole("button", { name: "Open in IBM Bob" }),
  ).toBeVisible()
})

test("delete an environment after confirming", async () => {
  const page = await openMock(launched, { scenario: "default" })

  const table = page.locator("table")
  await expect(table).toContainText("scan-flows")
  await page
    .getByRole("button", { name: "More actions for scan-flows" })
    .click()
  await page.getByRole("menuitem", { name: "Delete…" }).click()

  const dialog = page.getByRole("dialog", { name: "Delete scan-flows?" })
  await expect(dialog).toBeVisible()
  await expect(dialog).toContainText("Changes you have not pushed")
  await dialog.getByRole("button", { name: "Delete" }).click()

  await expect(table).not.toContainText("scan-flows", { timeout: 10_000 })
  await expect(table).toContainText("core-rtl")
})

test("health status and warning bar lead to the fix in Settings", async () => {
  const page = await openMock(launched, {
    scenario: "default",
    platform: "mac",
  })

  await expect(page.getByTestId("health")).toHaveText("1 issue")
  const bar = page.getByTestId("issue-bar")
  await expect(bar).toContainText("XQuartz is not installed.")
  await bar.getByRole("button", { name: "Fix in Settings" }).click()

  await expect(page).toHaveURL(/#\/settings\/computer$/)
  await page
    .getByTestId("requirement-xquartz")
    .getByRole("button", { name: "Install" })
    .click()
  await expect(page.getByTestId("health")).toHaveText("Ready", {
    timeout: 10_000,
  })
  await page.getByRole("link", { name: "Credentials", exact: true }).click()
  await expect(page.getByText("You are signed in everywhere.")).toBeVisible()
})

test("IDE settings: one row per IDE, default choice and downloads", async () => {
  const page = await openMock(launched, { route: "/settings/computer" })
  await page
    .getByTestId("requirement-ide")
    .getByRole("link", { name: "Manage IDEs" })
    .click()
  await expect(page).toHaveURL(/#\/settings\/ide$/)

  const bob = page.getByTestId("ide-bob")
  await expect(bob).toContainText("IBM Bob")
  await expect(bob).toContainText("Recommended")
  await expect(bob).toContainText("2.2.1")
  await expect(bob.getByLabel("Use by default")).toBeChecked()

  const vscode = page.getByTestId("ide-vscode")
  await expect(vscode).toContainText("Installed")
  await vscode.getByText("Use by default").click()
  await expect(vscode.getByLabel("Use by default")).toBeChecked()
  await expect(bob.getByLabel("Use by default")).not.toBeChecked()

  const codium = page.getByTestId("ide-codium")
  await expect(codium).toContainText("Not installed")
  await expect(codium.getByRole("link", { name: "Download" })).toHaveAttribute(
    "href",
    "https://vscodium.com/#install",
  )
  if (process.env.SH_SCREENSHOT_DIR)
    await page.screenshot({
      path: `${process.env.SH_SCREENSHOT_DIR}/settings-ide.png`,
    })
})

test("Credentials: GitHub sign-in with a one-time code, an Artifactory token, a LiteLLM key", async () => {
  const page = await openMock(launched, { route: "/settings/computer" })
  await page
    .getByTestId("requirement-git-credentials")
    .getByRole("link", { name: "Manage credentials" })
    .click()
  await expect(page).toHaveURL(/#\/settings\/credentials$/)
  await expect(page.getByTestId("cred-github")).toContainText(
    "Signed in as jdoe (Jane Doe).",
  )
  await expect(page.getByTestId("github-checked")).toHaveText(
    "Checked 4 minutes ago",
  )

  // A fresh machine: not signed in, no token.
  await openMock(launched, {
    scenario: "empty",
    route: "/settings/credentials",
    speed: 0.5,
  })
  const github = page.getByTestId("cred-github")
  await expect(github).toContainText("Not signed in")
  await github.getByRole("button", { name: "Sign in" }).click()
  const signIn = page.getByTestId("github-sign-in")
  await expect(signIn).toContainText("WDJB-MJHT")
  await expect(
    signIn.getByRole("link", { name: "Open github.ibm.com" }),
  ).toHaveAttribute("href", "https://github.ibm.com/login/device")
  await expect(github).toContainText("Signed in as jdoe (Jane Doe).", {
    timeout: 10_000,
  })

  const artifactory = page.getByTestId("cred-artifactory")
  await expect(artifactory).toContainText("Not signed in.")
  await expect(artifactory).toContainText("Generate an Identity Token")
  // The w3id defaults to the GitHub account's email address.
  await expect(
    artifactory.getByLabel("w3id (your IBM email address)"),
  ).toHaveValue("jane.doe@ibm.com")
  await artifactory.getByLabel("Identity token").fill("cmVmdGtuOjAxOjE3")
  await artifactory.getByRole("button", { name: "Sign in" }).click()
  await expect(artifactory).toContainText("Signed in as jane.doe@ibm.com.")
  // Only what the user acts on: no token details, no renewal button.
  await expect(artifactory).not.toContainText("expires")
  await expect(
    artifactory.getByRole("button", { name: "Sign in again" }),
  ).toBeVisible()
  await expect(
    artifactory.getByRole("button", { name: "Sign out" }),
  ).toBeVisible()
  await expect(
    artifactory.getByRole("button", { name: "Renew now" }),
  ).toHaveCount(0)
  // IBM Cloud: "Sign in" asks docker-credential-icr, which opens the sign-in.
  const ibmCloud = page.getByTestId("cred-ibmcloud")
  await expect(ibmCloud).toContainText("Not signed in.")
  await ibmCloud.getByRole("button", { name: "Sign in" }).click()
  await expect(page.getByTestId("ibmcloud-sign-in")).toContainText(
    "Sign in to IBM Cloud in the browser window that opened.",
  )
  await expect(ibmCloud).toContainText("Signed in as jane.doe@ibm.com.", {
    timeout: 10_000,
  })
  // Claude Code: a key from LiteLLM, checked before it is kept.
  const claude = page.getByTestId("cred-claude-code")
  await expect(claude).toContainText("No key.")
  await expect(claude.getByRole("link", { name: "LiteLLM" })).toHaveAttribute(
    "href",
    "https://ete-litellm.ai-models.vpc-int.res.ibm.com/ui/api-keys/?create=true",
  )
  await claude.getByLabel("Key", { exact: true }).fill("sk-abc123")
  await claude.getByRole("button", { name: "Save" }).click()
  await expect(claude).toContainText("Your key works. It expires in 90 days.")
  await expect(
    claude.getByRole("button", { name: "Use another key" }),
  ).toBeVisible()
  await expect(page.getByTestId("github-checked")).toContainText("Checked")
  if (process.env.SH_SCREENSHOT_DIR)
    await page.screenshot({
      path: `${process.env.SH_SCREENSHOT_DIR}/settings-credentials.png`,
      fullPage: true,
    })
})

test("search filters the environment list", async () => {
  const page = await openMock(launched, { scenario: "default" })
  const table = page.locator("table")
  await expect(table).toContainText("cache-tb")
  await page.getByPlaceholder("Search environments").fill("dft")
  await expect(table).toContainText("scan-flows")
  await expect(table).not.toContainText("cache-tb")
})

test("logs no console errors", () => {
  expect(launched.consoleErrors).toEqual([])
})
