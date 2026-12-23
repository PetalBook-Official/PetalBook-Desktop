# Contributing

The same rules as PetalBook Core apply here, including its contributor licence
agreement (CLA): see Core's
[`CONTRIBUTING.md`](https://github.com/PetalBook-Official/PetalBook-Core/blob/main/CONTRIBUTING.md#contributor-licence-agreement).

Changes to the engine or the web app go to Core; this repository holds the
shell only. Raising the Core version is a pull request that changes
`core.json` (the version and each artefact's SHA-256 from that release's
`SHA256SUMS`). Set `titleBar` there to `true` once that release's web app draws
the title row (`titlebar.set` in Core's `docs/design/apps.md` §7.5).

`npm run package` signs the macOS app ad hoc on every computer, also on one
that has signing certificates (`scripts/sign.cjs`).
