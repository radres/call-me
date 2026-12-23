#!/usr/bin/env node
// /call-me local connector: one zero-dependency listener engine shared by the
// Codex, Antigravity, Cursor and GitHub Copilot CLI plugins. See ../README.md.
import { main } from "../lib/cli.mjs";

main(process.argv.slice(2));
