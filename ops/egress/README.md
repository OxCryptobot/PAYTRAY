# Backend egress templates

These are **templates, not verified in any real network by this repository**.
Adapt and test them before use; they are independent of, not substitutes for,
application checks. Set `WEBHOOK_ALLOWED_ORIGINS` to exact approved HTTPS
origins and, preferably, `WEBHOOK_ALLOWED_IPV4_CIDRS` to their approved public
IPv4 ranges. The latter is optional at the application layer, applies globally
across origins, and does not itself enforce network egress. Keep the network
CIDRs and ports consistent with both settings and update them when DNS or
provider addresses change. Neither template maps a particular origin to a
particular CIDR. The examples use documentation-only addresses and will not
reach a real provider.

## Kubernetes

`network-policy.yaml` isolates pods labeled `app=paytray-backend` in namespace
`paytray` for egress, permits DNS to selected CoreDNS pods on UDP/TCP 53, and
permits TCP 443 only to the example `203.0.113.10/32`. Change the namespace,
backend labels, DNS namespace/pod selectors, addresses and ports for your
cluster. DNS is a separate selector-based exception: DNS packets to those pods
are allowed even if their IPs are private; this is not a general private-network
webhook allowance. NodeLocal DNSCache, service DNAT, host-network DNS and CNI
behavior may require a different, carefully scoped DNS rule. Do not select an
untrusted pod as DNS.

The webhook rule uses an IPv4 `/0` **with a complete `except` list**: the first
entries explicitly exclude unsafe ranges (including metadata in link-local),
and the rest exclude all addresses other than the example operator-approved
CIDR. Kubernetes requires every `except` to be a subnet of its containing CIDR;
for a narrower `ipBlock`, remove non-overlapping exceptions and exclude any
unsafe subranges that do overlap. Never remove the complement exclusions while
retaining `/0`: doing so would allow most of the internet. To regenerate the
complete exception list for one or more approved, non-overlapping public CIDRs,
run this locally with your CIDRs as arguments and replace the entire list:

```sh
python3 - 203.0.113.10/32 <<'PY'
import ipaddress, sys
blocked = [ipaddress.ip_network(c) for c in (
    '0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8',
    '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16')]
allowed = [ipaddress.ip_network(c, strict=True) for c in sys.argv[1:]]
if not allowed or any(n.version != 4 for n in allowed):
    raise SystemExit('Specify at least one IPv4 CIDR')
if any(a.overlaps(b) for a in allowed for b in blocked):
    raise SystemExit('An approved CIDR overlaps a blocked range')
if any(a.overlaps(b) for i, a in enumerate(allowed) for b in allowed[i + 1:]):
    raise SystemExit('Approved CIDRs must not overlap')
remaining = [ipaddress.ip_network('0.0.0.0/0')]
for excluded in blocked + allowed:
    remaining = [part for net in remaining for part in
                 (list(net.address_exclude(excluded)) if excluded.subnet_of(net) else [net])]
for net in blocked + remaining:
    print('              -', net)
PY
```

Apply with `kubectl apply -f ops/egress/network-policy.yaml` only after review.
NetworkPolicies are **additive**, not explicit global deny rules: any other
policy selecting these pods can widen egress. This also applies to DNS selector
rules. Use a CNI that enforces egress NetworkPolicy; Kubernetes policies may
not control pod-local loopback, host-network pods, node traffic, DNS proxies,
or pre/post-NAT destinations in the same way across implementations. IPv6 has
no webhook `ipBlock` allowance here; DNS selectors may still permit IPv6 DNS.
Review all other policies, address families, sidecars, and traffic paths. A
backend that needs database, chain RPC, or other outbound services will need
additional narrowly scoped policies; these additions can widen egress.

## VM / host nftables

`nftables.conf` is an example **host OUTPUT** filter for locally generated
traffic from dedicated UID `12345`; replace the UID, public DNS address, webhook
address and port. Its blocked list precedes all allow rules, so it cannot use a
private or loopback DNS resolver without a carefully reviewed exception. IPv6
is dropped for the UID. Review the full existing ruleset and, after checking
syntax and deployment access, load with `nft -f ops/egress/nftables.conf`.
The named table must not already exist. Arrange persistent loading and a safe
rollback using your host's firewall management. This is not a complete host
firewall. An accept in one nftables base chain does not override drops in later
chains; flow offload and other hooks can affect enforcement.

The UID match is not a reliable control for forwarded/bridged container traffic,
other network namespaces, proxies or processes using other UIDs. For containers,
install an equivalent policy at the actual namespace/forwarding boundary with
an identity that cannot be changed by the workload; verify routing, NAT and
any offload paths. The example filters **all** traffic from that UID, not just
webhooks, so required database/RPC/other traffic needs separate reviewed rules.

## Deployment checks

* Verify selectors, UID, IPv4/IPv6, active CNI/firewall rules, DNS routing,
  NAT, namespaces, other policies and persistence after reboot/redeploy.
* From the actual backend context, confirm approved DNS UDP/TCP and approved
  webhook IP/port work, and unrelated public IPs, wrong ports, private RFC1918,
  loopback, link-local (including `169.254.169.254`), CGNAT and IPv6 webhook
  destinations fail. Test the effective DNS exception separately.
* Test app-level allowed and disallowed origins and resolved IPs, including DNS
  changes, and confirm any intentionally permitted database/RPC dependencies.
* Monitor denied traffic and repeat tests after infrastructure or rules change.
  The repository test checks YAML structure and configured exclusions, not live
  reachability, firewall syntax, CNI behavior, or a deployed network.
