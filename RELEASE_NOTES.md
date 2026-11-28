# v3.13.0 — The tool now runs for ENRA

This release moves the tool from Naval Defence to **EndlessRain [ENRA]**. Read this before you update:
the sign-in site, the alliance setup and some defaults have all changed.

## Sign in again — the auth site has moved

Doctrines, Market Readiness and SRP now use Alliance Auth at **auth.endlessrain.org**. Your old
sign-in was for a different site and won't carry over, so open the **Auth** tab and sign in once. After
that the session is remembered as before.

## One alliance: ENRA

The NLDF / NLDO split is gone. There's one alliance, ENRA, so:

- The **Build Planner** no longer asks which alliance a build is for. Older builds saved under NLDO now
  count as ENRA.
- **Build Overview** drops its alliance filter and legend entry.
- **Doctrine Stock** shows ENRA's snapshot.

## ENRA is the default corporation

**Corporation ID** now defaults to ENRA (539000123). If yours was blank it's filled in for you. If you had
a different corp saved, that's left alone, so check **Config → Corporation ID** if you moved over from
Naval Defence.

## Shared quota and stock repos start empty

Quotas, Doctrine Stock, builds and the stockpile now sync from ENRA's own repos, which start empty. Until an
admin pushes quotas and runs a Contracts scan, Doctrine Stock will say nothing has been published yet.
That's expected. If you got a new Config export from your admin, import it so the repo addresses are
right.

## Smaller changes

- The app, its windows and the splash screen are now titled **ENRA Management Tool**. Your settings,
  logins and updates aren't affected: the installed app keeps its existing name and data folder.
- The SRP tab no longer links to the Navy wiki. The payout maths is unchanged.

---

### Downloads

| Platform | File | Install |
|---|---|---|
| macOS (Apple Silicon) | `*.dmg` | Open the DMG, drag into Applications |
| Windows | `*.exe` | Run the installer |
| Linux — Debian/Ubuntu | `*.deb` | `sudo apt install ./<file>.deb` |
| Linux — Fedora/RHEL/openSUSE | `*.rpm` | `sudo rpm -U <file>.rpm` (or `sudo dnf install ./<file>.rpm`) |

The `.deb`/`.rpm` packages are unsigned (RPM tools may warn about a missing GPG signature — expected). The in-app updater picks the format matching your distro.

_Intel matcher & map ported from [Slazanger's SMT](https://github.com/Slazanger/SMT) (MIT); region layouts © Wollari & CCP (Dotlan); Thera/Turnur connections from [eve-scout](https://www.eve-scout.com/); market data, ship names and system positions from CCP's ESI/SDE._

_Full release history: see [CHANGELOG.md](CHANGELOG.md)._
