# Troubleshooting

When something fails, the environment shows **Problem** and a message that says what went wrong
and what to do. **Retry** at the top tries again. The **Log** tab has the full output.

| Message                                            | What to do                                                                                                                 |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The container engine is not running                | Start Rancher Desktop (or Docker on Fedora), or use **Settings › This computer**, then retry.                              |
| Your sign-in to IBM Container Registry has expired | Sign in to IBM Cloud again (**Settings › Credentials**), then retry.                                                       |
| The environment image could not be downloaded      | You have no access to the image named in the repository's `devcontainer.json`. Check your registry access, then retry.     |
| The environment image does not exist               | The repository's environment definition names an image that cannot be found. Tell the repository's maintainers.            |
| Could not sign in to the Git server                | Sign in to github.ibm.com again (**Settings › Credentials**) and check that you have access to the repository, then retry. |
| The repository could not be cloned                 | Check the address and that you can reach the Git server (VPN), then retry.                                                 |
| The container image could not be built             | Often a server that could not be reached during the build (VPN, network): retry. If it keeps failing, the log shows why.   |
| … could not be opened                              | The environment runs, but the IDE did not start. Check that it is installed (**Settings › IDE**), then use **Open** again. |
| Too many requests                                  | A server is rate limiting. Wait a moment, then retry.                                                                      |
| The operation took too long                        | Check your network connection, then retry.                                                                                 |
| Something went wrong                               | Use **Copy diagnostics** and send them to the Silicon Harbor team.                                                         |

## An environment was re-created

Silicon Harbor sets up every environment's container so it can use your sign-ins. If a container
was created without that (by another tool, or by an older Silicon Harbor), it is re-created once
when the environment starts. Changes outside the repository folder are lost then.

## Credentials in an environment stopped working

- **Artifactory:** start Silicon Harbor; it works again within a minute. Check
  **Settings › Credentials** for a renewal error, and the environment's page for a notice.
- **github.ibm.com:** check that you are signed in (**Settings › Credentials**). Environments use
  a new sign-in within a minute.
- **The environment's page says "Stop and start this environment":** do so.
- **Only one tool fails** (for example a certificate error, or it asks for a password): the
  repository's setup doesn't prepare that tool yet. Tell the repository's maintainers; what they
  need is in [](repositories.md).

## Asking for help

**Settings › Support › Copy diagnostics** copies the app and engine logs and the results of the
computer check (no source code or passwords). Paste them into your support request.
