import { linuxPodman } from "./container-engine"
import { credentialHelper } from "./credential-helper"
import { gitCredentials } from "./git-credentials"
import { ide } from "./ide"
import { podmanMachine } from "./podman-machine"
import type { Requirement } from "./types"
import { xquartz } from "./xquartz"

/** The requirements per platform, in display order (PLAN.md §4). */
export function requirementsFor(platform: NodeJS.Platform): Requirement[] {
  switch (platform) {
    case "darwin":
      return [podmanMachine, xquartz, credentialHelper, gitCredentials, ide]
    case "win32":
      return [podmanMachine, credentialHelper, gitCredentials, ide]
    default:
      // Linux (Fedora is the supported distribution).
      return [linuxPodman, credentialHelper, gitCredentials, ide]
  }
}
