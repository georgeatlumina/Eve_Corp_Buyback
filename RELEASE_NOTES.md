# v3.14.0 — Freight with Inordinate Logistics

Courier contracts now use **Inordinate Logistics** instead of PushX, and the Freight tab can tell you whether
a pile of loot is worth shipping to Jita.

## Is it worth shipping to Jita?

Copy items from your in-game inventory, paste them into the **Freight** tab and click **Check**. You get a
straight verdict, plus:

- The profit after the courier reward, Jita fees and what you paid (90% of Jita buy unless you change it).
- Each item's profit, worst first, and what you'd make without the loss-makers.
- A warning if the load is too big for one contract.

It uses the best current Jita price for the whole stack, so a very large stack may sell for less. Leave
blueprint copies out, as they may be priced as originals.

## Inordinate Logistics replaces PushX

- The **PushX** tab is now **Freight**. Pick a route and it works out the reward for you.
- The **Liquidation** tab and **PI** planner use the same rates, so their courier costs will change.
- Make the contract private to Inordinate Logistics: 7 days to expire, 3 days to complete, and the Janice
  link in the description.
- Rush routes aren't included. Use the **Open calculator** button for those.

## Check your home structure

**Acquisitions** now labels the home market P-ZMZV. Prices still come from the structure saved in **Config →
Home structure ID**, so update that if yours is still the old Navy one.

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
