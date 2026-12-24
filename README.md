<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/logo/droidworks-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="assets/logo/droidworks-light.svg">
  <img alt="Droidworks" src="assets/logo/droidworks-light.svg" width="600" height="96">
</picture>

# Droidworks

[![CI](https://github.com/EugeneTrapeznikov/droidworks/actions/workflows/ci.yml/badge.svg)](https://github.com/EugeneTrapeznikov/droidworks/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
![Built for coding agents](https://img.shields.io/badge/built%20for-coding%20agents-8A2BE2)
![Made by droids](https://img.shields.io/badge/made%20by-droids%20🤖-orange)

Public tools and extensions for agentic software development.

Focused on making coding agents better at real software work: sharper tools, less noise, and workflows that stay out of the way. Custom builds and integrations are shaped and tested in real agentic workflows.

## Projects

- [`cmux`](cmux/) - Stable-pinned cmux build that forwards ⌘C to Kitty-aware fullscreen TUIs.
- [`herdr`](herdr/) - Pinned Herdr build whose agent notifications reach the laptop over Mosh, plus a mark on finished tabs.
- [`mosh`](mosh/) - Mosh client that keeps ⌘C reaching Herdr and other remote TUIs, even after the laptop terminal resets its keyboard mode.
- [`pi`](pi/) - Local Pi customization with theme-aware fullscreen selection and version-guarded patching.
- [`pi-footer-nerdfonts`](pi-footer-nerdfonts/) - Replaces Pi footer emojis with consistent Nerd Font glyphs.
- [`pi-jev-triage`](pi-jev-triage/) - Tool-result triage for Pi: a Jev decision model hides the parts of big tool results the agent won't need, freeing up to 10% of context in long sessions with no drop in SWE-bench tasks solved.
- [`pi-venice-e2ee`](pi-venice-e2ee/) - Experimental Venice E2EE inference for Pi with native tools, required hardware checks, and worker-signed receipts verified before use.
- [`pi-profiles`](pi-profiles/) - Per-repo Pi profiles from one private YAML file: pushes model and per-extension settings into the session, so work-specific rules never live in code.
- [`pi-update`](pi-update/) - Background `pi update --all` on every startup that reapplies the guarded Pi patches.

**Also**

- [Open-source contributions](OPEN-SOURCE.md) - The path from local workflow improvements to tested upstream contributions.
