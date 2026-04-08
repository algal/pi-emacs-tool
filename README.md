# pi-emacs-tools

Pi package that gives the agent direct access to a running Emacs daemon via `emacsclient`.

This package is a pi-native port of the OpenClaw Emacs tools plugin, adapted for Pi's extension and package model.

## Tools

- `emacs_list` — list buffers, frames, and windows
- `emacs_read` — read visible / around-point / region text from a buffer
- `emacs_open` — open a file in the user's active Emacs window
- `emacs_insert` — insert text at point / bob / eob / line+column
- `emacs_edit` — exact-match replacement in a buffer
- `emacs_eval` — evaluate arbitrary Emacs Lisp

## Commands

- `/emacs-tools-config` — edit `~/.pi/agent/emacs-tools.json`
- `/emacs-tools-config path` — show config path
- `/emacs-tools-status` — show effective config and Emacs connectivity

## Install

Local repo:

```bash
pi install /home/algal/gits/pi-emacs-tools
```

Hosted git repo later:

```bash
pi install git:github.com/<you>/pi-emacs-tools
```

Then in Pi:

```text
/reload
```

## Config

Config file:

- `~/.pi/agent/emacs-tools.json`

Example:

```json
{
  "emacsclientPath": "emacsclient",
  "socketName": "server",
  "timeoutSeconds": 5,
  "maxReadChars": 24000,
  "allowOpenOutsideWorkspace": false,
  "allowedRoots": [
    "/home/algal/gits"
  ]
}
```

## Behavior notes

- Tool executions are serialized to avoid racing mutations inside Emacs.
- `emacs_open` is restricted to the current Pi cwd plus `allowedRoots` unless `allowOpenOutsideWorkspace` is true.
- Large tool outputs are truncated for the LLM and the full JSON payload is written to a temp file.
- `emacs_eval` is intentionally powerful; treat it like shell access.

## Requirements

- running Emacs server (`emacs --daemon` or `M-x server-start`)
- `emacsclient` on PATH, or configured explicitly

## Development

After editing, run:

```text
/reload
```

Useful smoke tests:

- `/emacs-tools-status`
- ask the agent to call `emacs_list`
- ask the agent to `emacs_read` the active buffer
