# Inled Package Repository (apt.inled.es)

Multi-distribution package repository (APT, Pacman, DNF) for Inled applications and Pulsar OS.

## Distribution Channels

| Channel | Purpose | APT (Debian/Ubuntu) | Pacman (Arch Linux) | DNF (Fedora/RHEL) |
|---|---|---|---|---|
| `stable` | Tested production releases | `deb https://apt.inled.es stable main` | `Server = https://apt.inled.es/arch/stable/$arch` | `baseurl=https://apt.inled.es/rpm/` |
| `unstable` | Development and testing builds | `deb https://apt.inled.es unstable main` | `Server = https://apt.inled.es/arch/unstable/$arch` | `baseurl=https://apt.inled.es/rpm/unstable/` |

Repository signing key: `https://apt.inled.es/archive.key`

## Release Workflow

```mermaid
flowchart LR
    A[Build in PKG] -->|Deploy to unstable| B[apt.inled.es/unstable]
    B -->|Build test ISO with --branch unstable| C[Unstable ISO]
    C -->|Verified| D[Promote to stable]
    D -->|Publish to stable| E[apt.inled.es/stable]
    E -->|Build final ISO with --branch stable| F[Official Stable ISO]
```

1. **Deploy to `unstable`**: Packages built in `PKG` are published to the `unstable` channel.
2. **Test on ISO**: Build a test ISO in `ISO` with `--branch unstable` to validate packages against `unstable`.
3. **Promote to `stable`**:
   - GitHub Actions in `PKG`: run `Promote Package to Stable`.
   - CLI in `PKG`: `./promote-package.sh <package_name>`.
   - GitHub Actions in `apt`: run `Promote Package (Unstable -> Stable)`.
4. **Build release ISO**: Run the ISO build with `--branch stable`.

## Repository Scripts

- `./update-repo.sh`: Syncs and signs APT (`stable`, `unstable`), Arch (`stable`, `unstable`), and RPM repositories.
- `./update-pacman-repo.sh`: Builds GPG-signed Pacman databases for `x86_64` and `aarch64`.
- `./update-rpm-repo.sh`: Generates and signs DNF/YUM metadata.
- `./promote-package.py <package>`: Promotes packages from `unstable` to `stable`.
- `./generate-web-index.py`: Generates `public/index.html` and `packages.json` from `index.html.template`.

## Hosting and Analytics

The static repository (`public/`) is deployed to Cloudflare Pages (`inled-apt`).

- `functions/_middleware.js`: Fail-open middleware that serves static repository files first and records aggregated download metrics asynchronously via `context.waitUntil` into Cloudflare D1 (`apt-db`).
- `migrations/0000_init.sql`: Daily aggregated schema (`apt_machines_daily`, `apt_package_daily`, `apt_setup_daily`) without storing IP addresses or cookies.
- `/login` and `/stats`: Admin-only dashboard protected with `ADMIN_PASSWORD`, `SESSION_SECRET`, and ALTCHA proof-of-work verification.
