---
name: keenetic-troubleshoot
description: Use when someone reports the internet is down, Wi-Fi is bad, a device cannot connect, or the network is slow on a Keenetic or Netcraze router - an ordered playbook that narrows the fault instead of guessing
---

# Working out what is wrong with the network

Start from the symptom and work outward. Each step below either finds the fault
or rules out a whole class of them, so do not skip ahead.

## "The internet is down"

**1. Is it the internet or the router?**

```
get_internet_status
```

The flags separate the cases:

- `internet: false`, `gatewayAccessible: false` - the link to the provider is
  down. Go to step 2.
- `gatewayAccessible: true`, `dnsAccessible: false` - the connection is up and
  DNS is the problem. Go to step 3.
- `captiveAccessible: false` on a hotel or public uplink - a captive portal is
  intercepting traffic.
- everything true - the router is fine and the problem is on one device. Go to
  the device section.

**2. The uplink itself**

```
list_interfaces { "kind": "wan" }
```

`link: "down"` means no signal on the physical port: cable, provider, or modem.
`link: "up"` with `state: "down"` means the interface is administratively
disabled, which someone or something turned off.

Check which link actually carries traffic:

```
list_routes { "kind": "default" }
```

If the default route points at a VPN tunnel rather than the physical WAN, and
that tunnel is down, the internet is unreachable even though the provider is
fine. That is a common cause and easy to miss.

**3. DNS**

```
rci_call { "method": "GET", "path": "show/dns-proxy" }
```

Then confirm the tunnel or upstream the DNS traffic depends on is actually up
with `list_interfaces { "kind": "vpn" }`.

Read the `proxy-stat` table in that output: compare `R.Sent` with `A.Rcvd` per
upstream. A tunnel can be up and carry everything else while one upstream
barely answers through it (seen: 1.1.1.1 bound to the default WireGuard
tunnel, 297 sent / 12 answered — clients got timeouts or REFUSED for random
hosts, while `get_internet_status` still said `dnsAccessible: true`). Upstreams
are in `show/rc/ip/name-server`, bound per interface. Fix: add a second and
third upstream on the default-gateway interface only
(`{"ip":{"name-server":{"address":"9.9.9.9","domain":"","interface":"Wireguard1"}}}`);
ndnproxy ranks them and prefers the one that answers. Verify with
`dig @<router> <host>` for several hosts and re-read `proxy-stat`.

From a Mac, test the router directly (`dig +short <host> @192.168.1.1`): the
LAN ACL may block clients from 1.1.1.1 on purpose, so `dig @1.1.1.1` timing
out from the Mac says nothing about the router's own upstream.

## "One device cannot get online"

```
get_device { "mac": "..." }
```

Read in this order:

- `blocked: true` - access is denied for it. That is the answer.
- `schedule` set - it may be outside its allowed hours.
- `policy` set - it leaves through a specific link. Check that link is up with
  `list_interfaces { "kind": "vpn" }`.
- `active: false` - the router has not seen it recently. This is a connectivity
  problem between the device and the router, not a policy problem.

## "Wi-Fi is bad"

```
get_wifi_status
```

Then look at signal strength per device:

```
list_devices { "filter": "wireless", "sort": "rssi" }
```

Reading `rssi`, which is negative and closer to zero is better:

- above -60: good
- -60 to -70: usable
- below -70: expect drops and low speed; the device is too far from the access
  point or something is in the way

If a device is on the 2.4 GHz radio with a strong signal but poor speed, the
band is congested rather than weak. If several devices sit below -70, that is a
coverage problem no setting will fix.

## "The network is slow"

**Who is using it:**

```
list_devices { "sort": "traffic", "limit": 10 }
```

`rxBytes` and `txBytes` are totals since the device was first seen, not a
current rate, so a large number can simply mean it has been connected a long
time. Compare against `active` and treat it as a hint, not proof.

**Is the router itself struggling:**

```
get_system_info
```

`cpuLoad` steadily high, or `connectionsFree` small relative to
`connectionsTotal`, points at the router being the bottleneck. A nearly full
connection table usually means one device is opening huge numbers of
connections, which is worth chasing.

## "Something changed and now it does not work"

```
get_config_state
```

This reports when the configuration last changed, which user did it, through
which interface, and whether there are unsaved changes. If `unsavedChanges` is
true, a reboot returns the router to its last saved state, which is the fastest
way back if a recent change is the cause.

## "One site does not open, the rest do" (domain-based routing)

When the default route is a VPN tunnel and some domains go direct via an
`object-group fqdn` + `dns-proxy route` (for example a `RU-DIRECT` list), a
domain that is already in the list can still leave through the tunnel. The
router installs the direct route only when **it** answers the DNS query. If the
client resolves names elsewhere (a VPN app on the laptop that sets its own DNS,
DoH in the browser), the router never sees the query and no route appears.

- On a Mac, check `scutil --dns`: if resolver #1 is not the router, this is it.
- Confirm with `dig @<router> <host>`, then retry the site: it opens right away
  because the route now exists.
- If the client's DNS must stay (a corporate VPN), add the service's **IP
  subnets** to the same group. IP entries route without DNS. Asking the user to
  drop the VPN's DNS breaks their corporate access.
- One company can own several networks. Yandex services sit in AS13238, but
  sign-in for Tracker and Cloud goes through `auth.cloud.yandex.ru` in Yandex
  Cloud's AS200350 (`185.206.164.0/22`). Follow the page's redirect chain
  (`curl -L -w '%{url_effective}'`) and check every host on it.
- A service listed only in part breaks in its own way: sign-in leaves direct
  and the rest through the tunnel, so the service sees one session from two
  countries. Seen with Genshin Impact: the login hosts (`hk4e-sdk-os.hoyoverse.com`)
  were in the list, the dispatch hosts (`*.yuanshen.com`) were not, and the game
  answered "Network Error 4201" on Wi-Fi while mobile data worked. Adding the
  whole domains (`yuanshen.com`, `hoyoverse.com`, `mihoyo.com`) fixed it. Compare
  the paths with `traceroute -n -m 3 <ip>` per host: hop 2 shows which link it
  took.
- After adding a domain the route appears only when the router's cached DNS
  answer expires (minutes). A host still leaving through the tunnel right after
  the change is not a failed change: retry before concluding anything.

## Before changing anything

Read [keenetic-safe-changes](../keenetic-safe-changes/SKILL.md). Diagnosis is
read-only; the moment you want to fix something, the rules there apply.
