// The kernel's one loopback check (@jskit-ai/kernel/shared/support/loopback): `localhost` or a name under it, an IPv4
// loopback address (`127.x.y.z`, four numbers, so `127.attacker.example` is not one) or `::1`, with or without brackets.
export { isLoopbackHostname } from "@jskit-ai/kernel/shared/support/loopback";
