# LunaPilot

LunaPilot is a local tool and Codex skill for routing browser tasks and recording their outcomes. It can verify a public page directly in Chrome or use an optional, budget-capped Drex provider. In Codex, it records progress and verification while the current session uses its own tools.

## Install on another Mac

1. Install Node.js 24 or newer, Git, and the Codex desktop app. Install Google Chrome if you want the standalone browser check.
2. On GitHub, copy the repository's clone URL from **Code**. For a private repository, sign in to GitHub with an account that has access.
3. In Terminal, replace `REPOSITORY_URL` with that URL and run:

   ```sh
   git clone REPOSITORY_URL LunaPilot
   cd LunaPilot
   node --version
   npm ci
   node bin/lunapilot.mjs install
   node bin/lunapilot.mjs status
   ```

4. Keep the cloned folder somewhere permanent. The install command links back to it. If your shell cannot find `lunapilot`, add the following line to `~/.zprofile` and open a new Terminal window:

   ```sh
   export PATH="$HOME/.local/bin:$PATH"
   ```

5. Fully quit and reopen Codex. Sign in on this computer and try this prompt in a local chat:

   > $luna-pilot Read the title of the current browser tab.

If Codex reports that the command is missing, launch it from a shell where `lunapilot status` works, or give it the full path `~/.local/bin/lunapilot`. If the installer reports an existing installation from another folder, keep using that folder or inspect its existing link before changing it.

## Test the standalone browser check

```sh
lunapilot run "Read the Example Domain page" --url https://example.com/ --expect "Example Domain" --engine playwright
```

Look for `VERIFIED` in the output. This command uses local Chrome. Use `lunapilot doctor` to check the setup, `lunapilot history` to see local outcomes, or `lunapilot dashboard` to open the local dashboard.

## Other operating systems

The installer and Codex setup above were verified on macOS. On another system with Node.js 24 or newer, try `npm ci` and `node bin/lunapilot.mjs status` from the clone. Windows command discovery and Codex skill installation have not been verified.

## Optional Drex setup

The Codex workflow and the local Chrome check need no Drex key. To enable Drex for standalone public browser tasks, set `NACE_API_KEY` in your local environment. Keep the key outside this repository. Choose a cost cap with `--budget`. The live benchmark also uses Drex credit.

Each computer has its own local history, browser sessions and provider configuration. The repository contains source, skill and test fixtures.

## Update and test

From the clone, run `git pull`, `npm ci` and `node bin/lunapilot.mjs install --update`. Restart Codex to reload the skill. Run `npm test` for the automated tests. The browser tests use local Chrome.
