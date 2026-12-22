# Security policy

## Reporting a vulnerability

Please report vulnerabilities through
[GitHub's private reporting](https://github.com/pontusab/hyper/security/advisories/new),
not in a public issue. Include the component, its version (see `hyper.lock.json`),
and steps to reproduce.

## Getting fixes

Fixes land in the latest version of each component. Because components are
copied into your project, installing one again is what updates it:

```bash
hyper diff <component>
hyper update <component>
```

Security fixes are listed under **Security** in [CHANGELOG.md](CHANGELOG.md).
