/**
 * Hostname classification for URLs a model chooses.
 *
 * `fetch_url` and `web_search` hand the gateway a hostname that came out of
 * prose on the internet: the model reads a page, the page contains a link, and
 * the gateway issues the request. There is no configured trust anchor to pin
 * against — any host is a candidate — so the only thing standing between that
 * and a request into the machine's own network is what the hostname says. This
 * module classifies it before a socket is opened.
 *
 * What this promises: the *literal* is understood. Every spelling of an address
 * that HTTP clients accept — dotted quad, bare integer, hex, an IPv4 address
 * embedded in IPv6, a trailing root dot — is reduced to the address it denotes
 * and matched against the special-purpose registries. A gate built on string
 * comparison misses most of those spellings, and each one it misses is a way to
 * write `127.0.0.1` or `169.254.169.254` that the gate reads as a name.
 *
 * What this deliberately does not do: consult DNS. Resolving here buys little
 * and costs a lot. It adds a DNS side channel driven by untrusted input, it
 * opens a TOCTOU gap because the answer at check time need not be the answer at
 * connect time, and behind a fake-IP DNS proxy every name resolves into a
 * synthetic non-routable range, so no name could ever pass. `channels.ts`
 * reaches the same conclusion for its probe, and `isSafeGeneratedImageUrl`
 * records what happened when image downloads tried to depend on it.
 *
 * The honest consequence: `evil.example.com` with an A record for `10.0.0.1`
 * classifies `public`. This is a necessary control, not a sufficient one. TLS
 * certificate verification carries the rest — a name the model picked can only
 * be reached if the endpoint presents a valid certificate for that name, which
 * is what rules out internal services that were never issued one. Callers must
 * require HTTPS and must not weaken verification; this module cannot do either
 * on their behalf, and on its own it would let a public name that points inward
 * through.
 *
 * Two policies live here because the repo needs two. Model-chosen URLs take
 * `isPubliclyRoutableHostname`: public only, nothing else. Operator-configured
 * providers take `isLanReachableHostname`, because a LAN inference box is a
 * supported deployment and hard-blocking private ranges would break normal
 * operation.
 */

/**
 * What a hostname denotes, once its literal form is understood.
 *
 * Exactly one class is returned for any input, and only `"public"` means the
 * literal is a globally routable destination. Anything unrecognised lands on
 * `"invalid"` rather than `"public"`, so a spelling this module does not
 * understand fails closed instead of being waved through as a name.
 */
export type HostClass =
	| "public"
	| "loopback"
	| "private"
	| "linkLocal"
	| "special"
	| "invalid"

/**
 * Longest a DNS name may be, in the presentation form this module compares.
 *
 * The wire-format limit is 255 octets including the length byte of the root
 * label; 253 is the corresponding text length.
 */
const MAX_HOSTNAME_LENGTH = 253

/** Longest a single DNS label may be. */
const MAX_LABEL_LENGTH = 63

/**
 * Longest raw input worth normalising.
 *
 * Nothing above `MAX_HOSTNAME_LENGTH` plus two brackets and one root dot can
 * become a valid hostname, so oversized input is rejected before any parsing
 * runs. A caller handing over 10 KB of garbage pays one length comparison.
 */
const MAX_RAW_HOSTNAME_LENGTH = MAX_HOSTNAME_LENGTH + 3

/**
 * Longest IPv6 text worth parsing.
 *
 * The longest legal form is a fully expanded address with an embedded IPv4
 * address, `0000:0000:0000:0000:0000:ffff:255.255.255.255`, at 45 characters. A
 * zone id is measured separately, so this bounds the address portion alone.
 */
const MAX_IPV6_TEXT_LENGTH = 45

/** Number of 16-bit groups in an IPv6 address. */
const IPV6_GROUP_COUNT = 8

/** Longest run of hex digits allowed in one IPv6 group. */
const MAX_IPV6_GROUP_DIGITS = 4

/**
 * Characters that mean the caller handed over more than a hostname.
 *
 * Whitespace, `/`, `\`, `@`, `?` and `#` are all structural URL characters. If
 * one survives to here the caller sliced the URL by hand rather than reading
 * `URL.hostname`, and the "hostname" may carry a userinfo section or a path —
 * `evil.example.com@169.254.169.254` reads as a name to a suffix check and as
 * the metadata endpoint to a socket. Refusing the input is the only safe answer
 * because this module cannot know which end the connecting code will believe.
 */
const FORBIDDEN_HOST_CHARS = /[\s/\\@?#]/

/** The name that always means this machine, whatever the resolver is told. */
const LOOPBACK_NAME = "localhost"

/**
 * Suffix reserved for multicast DNS.
 *
 * A `.local` name is answered by whatever host on the local segment claims it,
 * which is a name a model must never be able to reach and an operator may
 * legitimately configure. It is the one suffix the two policies here disagree
 * about, so it is held separately from the rest.
 */
const MDNS_SUFFIX = ".local"

/**
 * Suffixes that only resolve inside a network.
 *
 * These names have no meaning on the public internet: they are answered by
 * internal DNS, or by a search-domain rewrite, or not at all. A model reading a
 * web page has no legitimate reason to reach one, and a name that only resolves
 * inside means the target is inside. `.localdomain` and `.home.arpa` are
 * carried to stay consistent with the operator-facing check in
 * `src/api/admin/channels.ts`.
 */
const INTERNAL_ONLY_SUFFIXES = [
	".internal",
	".intranet",
	".lan",
	".home",
	".corp",
	".private",
	".localdomain",
	".home.arpa",
]

/** Are all characters ASCII decimal digits? */
function isAllDigits(text: string): boolean {
	if (text.length === 0) return false
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		if (code < 0x30 || code > 0x39) return false
	}
	return true
}

/** Are all characters ASCII hex digits? Input is already lowercased. */
function isAllHex(text: string): boolean {
	if (text.length === 0) return false
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i)
		const digit = code >= 0x30 && code <= 0x39
		const letter = code >= 0x61 && code <= 0x66
		if (!digit && !letter) return false
	}
	return true
}

/** Is this an unsigned integer literal in decimal or `0x` hex form? */
function isNumericLiteral(text: string): boolean {
	if (text.startsWith("0x")) return isAllHex(text.slice(2))
	return isAllDigits(text)
}

/**
 * Does every dot-separated part read as a number?
 *
 * This is the test for "the caller meant an address, not a name", and it is
 * deliberately wider than the dotted quad. `2130706433`, `0x7f000001`,
 * `0177.0.0.1` and `0x7f.0x0.0x0.0x1` are all `127.0.0.1` to some HTTP client
 * or resolver. Every one of them also passes a DNS label check, so a gate that
 * only knows the dotted quad classifies them as names and fetches loopback. A
 * hostname can never be entirely numeric — no top-level domain is — so nothing
 * legitimate is caught by routing these into the strict IPv4 parser, which
 * accepts only the one unambiguous spelling and rejects the rest.
 */
function looksLikeIpv4Literal(host: string): boolean {
	const parts = host.split(".")
	for (const part of parts) {
		if (!isNumericLiteral(part)) return false
	}
	return true
}

/**
 * Parse the single unambiguous IPv4 spelling: four decimal octets, no padding.
 *
 * Leading zeros are rejected rather than interpreted. `01.2.3.4` is 1.2.3.4 to
 * one reader and 1.2.3.4 in octal to another, and `0177.0.0.1` is loopback to
 * the second and nothing to the first. Two readings of one string is the whole
 * problem, so a padded octet is not an address this module will vouch for.
 */
function parseIpv4(text: string): number[] | null {
	const parts = text.split(".")
	if (parts.length !== 4) return null
	const octets: number[] = []
	for (const part of parts) {
		if (part.length === 0 || part.length > 3) return null
		if (!isAllDigits(part)) return null
		if (part.length > 1 && part.charCodeAt(0) === 0x30) return null
		const value = Number(part)
		if (value > 255) return null
		octets.push(value)
	}
	return octets
}

/** An IPv6 address reduced to its numeric groups. */
interface Ipv6Address {
	/** Eight 16-bit groups, most significant first. */
	groups: number[]
	/** A zone id was present, as in `fe80::1%eth0`. */
	zoned: boolean
}

/**
 * Parse IPv6 by walking the string once.
 *
 * Written as an index walk rather than one large regular expression: the format
 * has a compression marker that may appear at the start, the middle or the end,
 * an optional embedded IPv4 address in the low 32 bits, and an optional zone
 * id, and expressing all of that as alternations produces a pattern nobody can
 * review and one that can backtrack on hostile input. A walk cannot backtrack
 * at all, and each rejection sits next to the rule it enforces.
 */
function parseIpv6(text: string): Ipv6Address | null {
	let address = text
	let zoned = false
	const separator = text.indexOf("%")
	if (separator >= 0) {
		address = text.slice(0, separator)
		const zone = text.slice(separator + 1)
		// An empty zone, or a second separator, is not an address any stack would
		// accept, and guessing at the intent of a malformed one is how a bypass
		// gets built.
		if (zone.length === 0 || zone.includes("%")) return null
		zoned = true
	}
	if (address.length === 0 || address.length > MAX_IPV6_TEXT_LENGTH) return null

	const head: number[] = []
	const tail: number[] = []
	let groups = head
	let compressed = false
	let index = 0

	if (address.charCodeAt(0) === 0x3a) {
		// A single leading colon is malformed; only the `::` marker may start one.
		if (address.charCodeAt(1) !== 0x3a) return null
		compressed = true
		groups = tail
		index = 2
	}

	while (index < address.length) {
		const start = index
		while (index < address.length && address.charCodeAt(index) !== 0x3a) index++
		const token = address.slice(start, index)
		// Reached only via `a::` handled below, or a doubled colon after a group,
		// so an empty token here means a third colon or a trailing one.
		if (token.length === 0) return null
		if (token.includes(".")) {
			// The embedded IPv4 form occupies the low 32 bits, so nothing may follow.
			if (index < address.length) return null
			const octets = parseIpv4(token)
			if (!octets) return null
			groups.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
			break
		}
		if (token.length > MAX_IPV6_GROUP_DIGITS || !isAllHex(token)) return null
		groups.push(Number.parseInt(token, 16))
		if (index === address.length) break
		index++
		if (index < address.length && address.charCodeAt(index) === 0x3a) {
			// A second `::` makes the number of zero groups on each side ambiguous,
			// so two different addresses share one spelling. Refuse both readings.
			if (compressed) return null
			compressed = true
			groups = tail
			index++
			if (index === address.length) break
		} else if (index === address.length) {
			// A trailing single colon.
			return null
		}
	}

	if (compressed) {
		const filled = IPV6_GROUP_COUNT - head.length - tail.length
		// `::` stands for at least one group of zeros; a fully written address has
		// no room for it.
		if (filled < 1) return null
		const zeros = new Array<number>(filled).fill(0)
		return { groups: [...head, ...zeros, ...tail], zoned }
	}
	if (head.length !== IPV6_GROUP_COUNT) return null
	return { groups: head, zoned }
}

/** Are the groups in `[start, end)` all zero? */
function allZero(groups: number[], start: number, end: number): boolean {
	for (let i = start; i < end; i++) {
		if (groups[i] !== 0) return false
	}
	return true
}

/** Read the IPv4 address embedded in the low 32 bits of an IPv6 address. */
function embeddedIpv4(groups: number[], at: number): number[] {
	return [groups[at] >> 8, groups[at] & 0xff, groups[at + 1] >> 8, groups[at + 1] & 0xff]
}

/**
 * Classify an IPv4 address against the special-purpose registries.
 *
 * Ordered so the ranges that must never be reachable are decided before the
 * broad fallthrough, and `public` is only reached by exhausting every entry.
 */
function classifyIpv4(octets: number[]): HostClass {
	const [a, b, c] = octets
	// 127.0.0.0/8. The whole /8 is loopback, not just 127.0.0.1, so 127.1.2.3 and
	// 127.0.0.2 reach the same listeners a check for the single address misses.
	if (a === 127) return "loopback"
	// 169.254.0.0/16, which contains 169.254.169.254: the cloud instance metadata
	// endpoint. It answers unauthenticated HTTP with the instance's role
	// credentials, so one fetch of a model-supplied URL turns into long-lived
	// access to the whole cloud account. It is the highest-value target reachable
	// from an SSRF and it must never be classified as anything a policy permits.
	if (a === 169 && b === 254) return "linkLocal"
	// RFC1918.
	if (a === 10) return "private"
	if (a === 172 && b >= 16 && b <= 31) return "private"
	if (a === 192 && b === 168) return "private"
	// RFC6598 carrier-grade NAT. Routable-looking but internal to a provider, and
	// a common home-router LAN range.
	if (a === 100 && b >= 64 && b <= 127) return "private"
	// 0.0.0.0/8. `0.0.0.0` reaches every local listener on many stacks, which
	// makes it a loopback synonym that looks like nothing at all.
	if (a === 0) return "special"
	// 192.0.0.0/24 IETF protocol assignments.
	if (a === 192 && b === 0 && c === 0) return "special"
	// RFC5737 documentation ranges.
	if (a === 192 && b === 0 && c === 2) return "special"
	if (a === 198 && b === 51 && c === 100) return "special"
	if (a === 203 && b === 0 && c === 113) return "special"
	// RFC2544 benchmarking, 198.18.0.0/15.
	if (a === 198 && (b === 18 || b === 19)) return "special"
	// 192.88.99.0/24, the deprecated 6to4 relay anycast address.
	if (a === 192 && b === 88 && c === 99) return "special"
	// 224.0.0.0/4 multicast, 240.0.0.0/4 reserved, and 255.255.255.255 broadcast,
	// which falls inside the reserved range.
	if (a >= 224) return "special"
	return "public"
}

/**
 * Classify an IPv6 address against the special-purpose registries.
 *
 * The embedded-IPv4 prefixes are decided first, because those addresses denote
 * an IPv4 destination and must be judged as one.
 */
function classifyIpv6(groups: number[]): HostClass {
	// RFC6052 NAT64, 64:ff9b::/96. The low 32 bits are an IPv4 address that a
	// translator will connect to, so `64:ff9b::a00:1` is a request to 10.0.0.1
	// wearing an IPv6 spelling. Judge the embedded address; if it is itself
	// routable the prefix is still special-purpose, because reaching it means
	// traversing someone's translator rather than the address it claims.
	if (groups[0] === 0x64 && groups[1] === 0xff9b) {
		if (allZero(groups, 2, 6)) {
			const embedded = classifyIpv4(embeddedIpv4(groups, 6))
			return embedded === "public" ? "special" : embedded
		}
		return "special"
	}
	if (allZero(groups, 0, 4)) {
		// IPv4-mapped, ::ffff:0:0/96. This is the classic bypass: a gate that
		// string-matches `::1` sees `::ffff:127.0.0.1` as an unfamiliar name and
		// permits it, and the stack then opens a loopback connection. Both
		// spellings of the low bits, `::ffff:127.0.0.1` and `::ffff:7f00:1`, parse
		// to the same groups here, so neither one is a way around the other. These
		// addresses denote an IPv4 destination outright, so the embedded verdict
		// stands unaltered, including `public`.
		if (groups[4] === 0 && groups[5] === 0xffff) {
			return classifyIpv4(embeddedIpv4(groups, 6))
		}
		// IPv4-translated, ::ffff:0:0:0/96. Deprecated, and still carries an IPv4
		// destination in the low bits.
		if (groups[4] === 0xffff && groups[5] === 0) {
			const embedded = classifyIpv4(embeddedIpv4(groups, 6))
			return embedded === "public" ? "special" : embedded
		}
		if (groups[4] === 0 && groups[5] === 0) {
			// ::1 loopback, and :: unspecified, which binds and connects locally.
			if (groups[6] === 0 && groups[7] === 1) return "loopback"
			if (groups[6] === 0 && groups[7] === 0) return "special"
			// IPv4-compatible, ::/96. Deprecated but still parsed by stacks, so
			// `::127.0.0.1` is another spelling of loopback.
			return classifyIpv4(embeddedIpv4(groups, 6))
		}
	}
	// fe80::/10 link-local.
	if ((groups[0] & 0xffc0) === 0xfe80) return "linkLocal"
	// fc00::/7 unique local.
	if ((groups[0] & 0xfe00) === 0xfc00) return "private"
	// fec0::/10, deprecated site-local. Still only meaningful inside a site.
	if ((groups[0] & 0xffc0) === 0xfec0) return "private"
	// ff00::/8 multicast.
	if ((groups[0] & 0xff00) === 0xff00) return "special"
	// 100::/64 discard-only.
	if (groups[0] === 0x0100 && allZero(groups, 1, 4)) return "special"
	// 2001:db8::/32 documentation.
	if (groups[0] === 0x2001 && groups[1] === 0x0db8) return "special"
	// 2001::/32 Teredo, which tunnels to an address the literal obscures.
	if (groups[0] === 0x2001 && groups[1] === 0) return "special"
	// 2001:10::/28 and 2001:20::/28 ORCHID, which are identifiers, not locations.
	if (
		groups[0] === 0x2001 && ((groups[1] & 0xfff0) === 0x0010 || (groups[1] & 0xfff0) === 0x0020)
	) {
		return "special"
	}
	// 2002::/16 6to4, which embeds the IPv4 address of the tunnel endpoint in the
	// next 32 bits, so `2002:7f00:1::` is a spelling of loopback.
	if (groups[0] === 0x2002) {
		const embedded = classifyIpv4(embeddedIpv4(groups, 1))
		return embedded === "public" ? "special" : embedded
	}
	return "public"
}

/** Is this a legal DNS label: LDH plus underscore, alphanumeric at both ends? */
function isValidLabel(label: string): boolean {
	if (label.length === 0 || label.length > MAX_LABEL_LENGTH) return false
	for (let i = 0; i < label.length; i++) {
		const code = label.charCodeAt(i)
		const digit = code >= 0x30 && code <= 0x39
		const letter = code >= 0x61 && code <= 0x7a
		const inner = code === 0x2d || code === 0x5f
		if (!digit && !letter && !inner) return false
		// A leading or trailing hyphen is not a resolvable label, and a name that
		// cannot resolve is one this module has no reason to vouch for.
		if ((i === 0 || i === label.length - 1) && !digit && !letter) return false
	}
	return true
}

/** Classify a name, having established it is not an address literal. */
function classifyName(host: string): HostClass {
	const labels = host.split(".")
	for (const label of labels) {
		// An empty label means consecutive dots. The one legitimate empty label,
		// the root, is stripped during normalisation.
		if (!isValidLabel(label)) return "invalid"
	}
	// A final label that is entirely a number, in any base spelling, is not a
	// top-level domain that exists. It is a half-written address literal, and
	// which reading a client picks is exactly the ambiguity this module refuses to
	// resolve on its behalf.
	if (isNumericLiteral(labels[labels.length - 1])) return "invalid"
	if (host === LOOPBACK_NAME || host.endsWith(`.${LOOPBACK_NAME}`)) return "loopback"
	if (host === MDNS_SUFFIX.slice(1) || host.endsWith(MDNS_SUFFIX)) return "private"
	for (const suffix of INTERNAL_ONLY_SUFFIXES) {
		if (host.endsWith(suffix)) return "private"
		if (host === suffix.slice(1)) return "private"
	}
	// A single-label name has no public meaning: it is completed by the resolver's
	// search domain or read from the hosts file, either way answered by something
	// inside the network. `channels.ts` treats a bare label the same way.
	if (labels.length === 1) return "private"
	return "public"
}

/**
 * Reduce a hostname to the form every comparison here is made against:
 * lowercase, no surrounding IPv6 brackets, no trailing root dot.
 *
 * The root dot is a real bypass, not a cosmetic difference. `localhost.` and
 * `localhost` resolve identically, and a certificate issued for the bare name
 * validates against either, so a suffix or equality check that runs before the
 * dot is stripped sees an unfamiliar name and permits the very host it was
 * written to refuse. The same holds for `printer.local.` and `app.localhost.`.
 *
 * Brackets come off only as a matched pair. A lone `[` is not an IPv6 literal
 * that lost its closing bracket, it is input that was never a hostname, and
 * discarding the stray character would turn `[example.com` into a name that
 * classifies clean. Leaving it in place lets the label rules reject it.
 *
 * Whitespace is not trimmed: input with spaces in it is not a hostname that was
 * read from a parsed URL, and silently repairing it would hide that.
 */
export function normalizeHostname(raw: string): string {
	if (typeof raw !== "string") return ""
	const lowered = raw.toLowerCase().replace(/\.$/, "")
	if (lowered.length > 1 && lowered.startsWith("[") && lowered.endsWith("]")) {
		return lowered.slice(1, -1)
	}
	return lowered
}

/**
 * Classify what a hostname denotes, without resolving it.
 *
 * Never throws and always returns a class, for any input including the empty
 * string and megabytes of garbage. Unrecognised input is `"invalid"`, never
 * `"public"`: a spelling this module cannot reduce to an address is a spelling
 * whose meaning it does not know, and the safe reading of an unknown meaning is
 * that it may be an internal one.
 */
export function classifyHostname(raw: string): HostClass {
	if (typeof raw !== "string") return "invalid"
	// Length is checked before any parsing so hostile input cannot buy work.
	if (raw.length === 0 || raw.length > MAX_RAW_HOSTNAME_LENGTH) return "invalid"
	const host = normalizeHostname(raw)
	if (host.length === 0 || host.length > MAX_HOSTNAME_LENGTH) return "invalid"
	if (FORBIDDEN_HOST_CHARS.test(host)) return "invalid"
	if (host.includes(":")) {
		const parsed = parseIpv6(host)
		if (!parsed) return "invalid"
		// A zone id is only meaningful on one interface of one machine, which is
		// what a scoped address is: a destination reachable solely from inside.
		if (parsed.zoned) return "linkLocal"
		return classifyIpv6(parsed.groups)
	}
	if (looksLikeIpv4Literal(host)) {
		const octets = parseIpv4(host)
		return octets ? classifyIpv4(octets) : "invalid"
	}
	return classifyName(host)
}

/**
 * The strict policy: is this hostname a globally routable destination?
 *
 * True only for `"public"`. This is the gate for URLs a model chose, where
 * every other class means the request would land somewhere the model was never
 * entitled to reach and the gateway happens to have network access to.
 *
 * A public classification is not permission to fetch. The name may still
 * resolve inward, so callers require HTTPS with verification intact and let the
 * certificate decide whether the host is who the name claims.
 */
export function isPubliclyRoutableHostname(raw: string): boolean {
	return classifyHostname(raw) === "public"
}

/**
 * The lenient policy: is this hostname one an operator may point the gateway at?
 *
 * Private ranges pass. Pointing the gateway at a LAN inference box is the
 * product's primary use case, so `10.0.0.5` and `ollama.internal` are ordinary
 * configuration rather than an attack, and the same holds for a provider that
 * hands back an image URL on the same network.
 *
 * Loopback does not pass, in any spelling, because a development certificate
 * for `localhost` would otherwise satisfy the TLS requirement that carries the
 * rest of the check. mDNS does not pass either: a `.local` name is answered by
 * whichever host on the segment claims it, so the operator does not choose the
 * destination.
 *
 * Link-local and special-purpose addresses do not pass. Nothing is served from
 * `169.254.0.0/16`, `0.0.0.0/8` or the multicast ranges, so no deployment can
 * depend on them, and leaving the metadata endpoint to TLS alone makes one
 * control the only thing between a misconfigured provider URL and the cloud
 * account's credentials.
 */
export function isLanReachableHostname(raw: string): boolean {
	if (normalizeHostname(raw).endsWith(MDNS_SUFFIX)) return false
	const classified = classifyHostname(raw)
	return classified === "public" || classified === "private"
}
