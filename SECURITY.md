# Security Policy

Hyper is designed to be **secure by default**, with production security headers, strict JSON nesting depth and body limits, prototype-pollution guards, symlink-sandboxed static serving, and automated checks via `hyper security --check`.

## Supported Versions

Security fixes are released on the latest minor version of Hyper and published to the component registry (`hyper update`) and npm (`@usehyper/cli`).

| Version | Supported |
| ------- | --------- |
| 1.3.x   | Yes       |
| < 1.3   | No        |

## Reporting a Vulnerability

Please **do not** report security vulnerabilities through public GitHub issues.

Instead, report them privately using one of the following channels:

1. **GitHub Private Vulnerability Reporting (preferred):** [Open a security advisory](https://github.com/pontusab/hyper/security/advisories/new)
2. **Email:** [pontus@lostisland.co](mailto:pontus@lostisland.co)

Include as much detail as possible to help reproduce and assess the issue:

- Affected component or package (e.g. `@hyper/core`, `@hyper/auth-jwt`, `@hyper/static`)
- Hyper and Bun versions
- Minimal reproduction steps or proof-of-concept
- Potential impact and any suggested mitigation

### Response Timeline

- **Acknowledgement:** within 48 hours
- **Triage & fix plan:** within 5 business days
- **Coordinated disclosure:** once a patch is released to the registry and npm, we will publish a GitHub Security Advisory and credit the reporter (unless you prefer to remain anonymous).
