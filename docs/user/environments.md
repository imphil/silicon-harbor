# Environments

An environment is a development container built from a repository's `devcontainer.json`, with the
repository checked out inside it. It runs on your computer and keeps running when you close
Silicon Harbor or your IDE.

## Create one

1. On **Environments**, click **New environment**.
2. Paste the repository's HTTPS address, the one you would use for `git clone`, for example
   `https://github.ibm.com/org/repo`.
3. Optional, under **Options**: a **Branch** (default: the repository's default branch) and a
   **Name** (default: the repository's name).
4. Click **Create and open**. The environment opens in your default IDE (**Settings › IDE**).

Silicon Harbor shows the progress in five steps:

| Step                                     | What happens                                                                             |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| Checking this computer                   | The container engine and sign-ins are ready.                                             |
| Getting the repository                   | The repository is cloned, with your github.ibm.com sign-in.                              |
| Downloading and starting the environment | The container image is downloaded (from `icr.io` with your IBM Cloud login) and started. |
| Preparing the environment                | The repository's setup commands run, with your credentials available.                    |
| Opening the IDE                          | IBM Bob, VS Code or VSCodium opens, connected to the environment.                        |

The first environment from a container image takes longest, since the image is downloaded once.
The **Log** tab shows every line of output while it runs.

If the setup fails, fix what the message says and click **Retry**. As long as the environment
never finished its setup, Retry starts from a fresh copy of the repository, so fixes pushed in the
meantime (for example to `devcontainer.json`) are picked up.

## Work with environments

The list on **Environments** shows each environment's state: **Running**, **Stopped**, a busy
state such as **Starting…**, or **Problem**. Its main button does the obvious next thing:

- **Open in IBM Bob** (or your IDE) on a running environment.
- **Start** on a stopped one.
- **View progress** while something is happening; **See problem** after a failure.

The environment's own page has **Overview** and **Log** tabs and these actions:

| Action            | What it does                                                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Open in …**     | Opens the IDE again. The menu next to it (and the list's **More actions**) opens another installed IDE instead; the environment then opens there from now on.                                        |
| **Open terminal** | A terminal inside the environment.                                                                                                                                                                   |
| **Stop**          | Stops the container; your files stay.                                                                                                                                                                |
| **Rebuild**       | Sets the environment up again from the definition in its files. Your files are kept; anything installed by hand inside the environment is lost.                                                      |
| **Reset…**        | Like Rebuild, but first replaces the files with a fresh copy of the repository, for example to get fixes to the environment definition that were pushed since. Changes you have not pushed are lost. |
| **Delete…**       | Removes the environment from this computer. Changes you have not pushed are lost; the repository itself is not affected.                                                                             |

The **Log** tab keeps the output of every start, rebuild and setup attempt. The latest one is
open; earlier ones are folded under a heading with their time and outcome and open with a click.

```{tip}
Push your work regularly. Deleting or resetting an environment, and in some cases rebuilding it,
loses what exists only inside it.
```

## Where your files are

The repository lives inside the environment (on macOS and Windows in a volume of the container engine, which is
much faster than sharing a folder with the container). Work on it through the IDE or a terminal
from Silicon Harbor; commit and push with Git as usual.
