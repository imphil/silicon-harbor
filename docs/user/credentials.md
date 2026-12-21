# Credentials

**Settings › Credentials** shows the sign-ins your environments use and whether they work. They
are kept in your system's password store (macOS Keychain, Windows Credential Manager, the Secret
Service on Linux). Each entry says when it was last checked; **Check again** checks all of them
now.

## github.ibm.com

Silicon Harbor uses the GitHub CLI (`gh`) on your computer for github.ibm.com.

1. Click **Sign in**. Your browser opens github.ibm.com, and Silicon Harbor shows a one-time code
   and copies it to the clipboard.
2. Paste the code on the page and approve the sign-in.

Git then uses this sign-in for github.ibm.com, also outside Silicon Harbor. Your environments use
it for Git, `gh` and other tools. After you sign in again, they use the new sign-in within a
minute.

## Artifactory

Sign in once with an identity token from Artifactory:

1. Open [eu-blue.artifactory.swg-devops.com](https://eu-blue.artifactory.swg-devops.com/) and sign
   in with your w3id. This page works with every VPN setting.
2. Click the icon with your initial at the top right, then **Edit Profile**.
3. Click **Generate an Identity Token**.
4. Enter **Silicon Harbor** as the description and click **Next**.
5. Copy the token and paste it into Silicon Harbor, with your w3id (your IBM email address), then
   click **Sign in**.

- **Sign in again**: paste a new identity token, or change your w3id. If Artifactory no longer
  accepts the sign-in, the form opens by itself.
- **Sign out**: Artifactory stops working in your environments until you sign in again.

```{note}
Artifactory works in your environments while Silicon Harbor runs, and for up to half an hour after
you quit it. Start Silicon Harbor and it works again within a minute.
```

## IBM Cloud

Your environments use your IBM Cloud sign-in to download their container images. When it has
expired, the entry shows **Sign in**; click it and sign in in your browser.

```{note}
After updating Silicon Harbor, an environment that was already running says on its page:
"Stop and start this environment to keep its sign-ins working." Its container is then re-created
once; your files in the repository are kept, changes elsewhere in the container are not.
```

## Claude Code

Claude Code in your environments uses IBM's LiteLLM gateway with a key of yours. LiteLLM works
only in the IBM network.

1. Open
   [LiteLLM's key page](https://ete-litellm.ai-models.vpc-int.res.ibm.com/ui/api-keys/?create=true)
   and sign in with your w3id.
2. Create a key named **Silicon Harbor**.
3. Copy the key and paste it into Silicon Harbor, then click **Save**.

Silicon Harbor checks the key with LiteLLM first. Then run `claude` in a terminal of any of your
environments, or use Claude Code in your IDE: it is set up already. **Use another key** replaces
the key, **Remove key** removes it; your environments get the new state within a minute.

## For repository maintainers

How the sign-ins reach the tools in an environment, and what a repository's image needs for it:
[](repositories.md).
