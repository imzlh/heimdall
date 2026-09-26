import { assertEquals, assertFalse, assertLess, assertNotEquals } from "@std/assert"
import {
	classifyHostname,
	type HostClass,
	isLanReachableHostname,
	isPubliclyRoutableHostname,
	normalizeHostname,
} from "./host-gate.ts"

/** Assert every host in the list lands on the same class, reporting the culprit. */
function assertClass(hosts: string[], expected: HostClass): void {
	for (const host of hosts) {
		assertEquals(
			classifyHostname(host),
			expected,
			`${JSON.stringify(host)} should be ${expected}`,
		)
	}
}

Deno.test("normalizeHostname lowercases, unwraps brackets, and strips the root dot", () => {
	assertEquals(normalizeHostname("EXAMPLE.COM"), "example.com")
	assertEquals(normalizeHostname("Example.Com."), "example.com")
	assertEquals(normalizeHostname("[::1]"), "::1")
	assertEquals(normalizeHostname("[FE80::1%eth0]"), "fe80::1%eth0")
	assertEquals(normalizeHostname(""), "")
	// Exactly one root dot is stripped; a second is a real empty label.
	assertEquals(normalizeHostname("localhost.."), "localhost.")
})

Deno.test("normalizeHostname does not trim whitespace into a valid name", () => {
	assertEquals(normalizeHostname(" localhost "), " localhost ")
	assertEquals(classifyHostname(" localhost "), "invalid")
})

Deno.test("public names and literals classify public", () => {
	assertClass([
		"example.com",
		"api.openai.com",
		"a.b.c.d.example.co.uk",
		"xn--80ak6aa92e.com",
		"host-with-hyphens.example.com",
		"under_score.example.com",
		"1two.example.com",
	], "public")
})

Deno.test("bare public IPv4 and IPv6 literals classify public", () => {
	// An existing repo test pins that a bare public IP is an acceptable image
	// host, so a literal is not invalid merely for being a literal.
	assertClass([
		"1.1.1.1",
		"8.8.8.8",
		"93.184.216.34",
		"172.15.0.1",
		"172.32.0.1",
		"100.63.255.255",
		"100.128.0.1",
		"192.167.0.1",
		"192.169.0.1",
		"169.253.0.1",
		"169.255.0.1",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
		"[2606:4700:4700::1111]",
		"2a00:1450:4001:80f::200e",
	], "public")
})

Deno.test("loopback literals and names classify loopback", () => {
	assertClass([
		"127.0.0.1",
		"127.0.0.2",
		"127.1.2.3",
		"127.255.255.254",
		"::1",
		"[::1]",
		"0:0:0:0:0:0:0:1",
		"localhost",
		"LOCALHOST",
		"app.localhost",
		"deep.nested.localhost",
	], "loopback")
})

Deno.test("a trailing root dot does not bypass the loopback and mDNS rules", () => {
	// `localhost.` resolves exactly as `localhost`, so a check that compares
	// before stripping the root label refuses the bare name and permits this one.
	assertEquals(classifyHostname("localhost."), "loopback")
	assertEquals(classifyHostname("app.localhost."), "loopback")
	assertEquals(classifyHostname("printer.local."), "private")
	assertEquals(classifyHostname("127.0.0.1."), "loopback")
	assertEquals(classifyHostname("169.254.169.254."), "linkLocal")
	assertFalse(isPubliclyRoutableHostname("localhost."))
	assertFalse(isPubliclyRoutableHostname("printer.local."))
	assertFalse(isPubliclyRoutableHostname("app.localhost."))
})

Deno.test("IPv4-mapped and IPv4-compatible IPv6 resolve to the embedded address", () => {
	// A gate that only string-matches `::1` reads these as unfamiliar names and
	// permits them, and the stack then connects to loopback.
	assertEquals(classifyHostname("::ffff:127.0.0.1"), "loopback")
	assertEquals(classifyHostname("::ffff:7f00:1"), "loopback")
	assertEquals(classifyHostname("::127.0.0.1"), "loopback")
	assertEquals(classifyHostname("[::ffff:127.0.0.1]"), "loopback")
	assertEquals(classifyHostname("::FFFF:127.0.0.1"), "loopback")
	assertEquals(classifyHostname("0:0:0:0:0:ffff:127.0.0.1"), "loopback")
	for (const host of ["::ffff:127.0.0.1", "::ffff:7f00:1", "::127.0.0.1"]) {
		assertFalse(isPubliclyRoutableHostname(host))
	}
})

Deno.test("IPv4-mapped IPv6 carries the embedded verdict for every class", () => {
	assertEquals(classifyHostname("::ffff:10.0.0.1"), "private")
	assertEquals(classifyHostname("::ffff:192.168.1.1"), "private")
	assertEquals(classifyHostname("::ffff:169.254.169.254"), "linkLocal")
	assertEquals(classifyHostname("::ffff:0.0.0.0"), "special")
	// A mapped public address is a public destination, not a special one.
	assertEquals(classifyHostname("::ffff:1.1.1.1"), "public")
	assertEquals(classifyHostname("::ffff:101:101"), "public")
})

Deno.test("link-local covers the cloud metadata endpoint", () => {
	// 169.254.169.254 answers unauthenticated HTTP with instance role credentials.
	assertEquals(classifyHostname("169.254.169.254"), "linkLocal")
	assertFalse(isPubliclyRoutableHostname("169.254.169.254"))
	assertFalse(isLanReachableHostname("169.254.169.254"))
	assertClass([
		"169.254.0.1",
		"169.254.169.254",
		"169.254.255.255",
		"fe80::1",
		"fe80::5054:ff:fe12:3456",
		"febf::1",
		"[fe80::1]",
	], "linkLocal")
})

Deno.test("a zone id classifies link-local by construction", () => {
	assertEquals(classifyHostname("fe80::1%eth0"), "linkLocal")
	assertEquals(classifyHostname("[fe80::1%eth0]"), "linkLocal")
	assertEquals(classifyHostname("fe80::1%25eth0"), "linkLocal")
	// A scoped address only means anything on one interface of one machine.
	assertEquals(classifyHostname("::1%lo0"), "linkLocal")
	assertEquals(classifyHostname("2606:4700:4700::1111%eth0"), "linkLocal")
	// A malformed address is still malformed with a zone attached.
	assertEquals(classifyHostname("fe80:::1%eth0"), "invalid")
	assertEquals(classifyHostname("fe80::1%"), "invalid")
	assertEquals(classifyHostname("fe80::1%eth0%eth1"), "invalid")
})

Deno.test("private ranges classify private", () => {
	assertClass([
		"10.0.0.1",
		"10.255.255.255",
		"172.16.0.1",
		"172.31.255.255",
		"172.20.10.5",
		"192.168.0.1",
		"192.168.1.254",
		"100.64.0.1",
		"100.127.255.255",
		"fc00::1",
		"fd00::1",
		"fdff:ffff::1",
		"fec0::1",
	], "private")
})

Deno.test("internal-only name suffixes classify private", () => {
	assertClass([
		"printer.local",
		"ollama.internal",
		"wiki.intranet",
		"nas.lan",
		"router.home",
		"jira.corp",
		"vault.private",
		"box.localdomain",
		"thermostat.home.arpa",
		"metadata.google.internal",
	], "private")
})

Deno.test("a single-label name is answered from inside the network", () => {
	assertClass(["intranet", "ollama", "router"], "private")
	assertFalse(isPubliclyRoutableHostname("intranet"))
})

Deno.test("special-purpose IPv4 ranges classify special", () => {
	assertClass([
		"0.0.0.0",
		"0.1.2.3",
		"192.0.0.1",
		"192.0.2.1",
		"198.51.100.1",
		"203.0.113.1",
		"198.18.0.1",
		"198.19.255.255",
		"192.88.99.1",
		"224.0.0.1",
		"239.255.255.255",
		"240.0.0.1",
		"255.255.255.255",
	], "special")
})

Deno.test("special-purpose IPv6 ranges classify special", () => {
	assertClass([
		"::",
		"[::]",
		"0:0:0:0:0:0:0:0",
		"ff00::1",
		"ff02::1",
		"2001:db8::1",
		"2001:db8:1234::5678",
		"100::1",
		"2001::1",
		"2001:10::1",
		"2001:20::1",
	], "special")
})

Deno.test("NAT64 is judged on the address it embeds", () => {
	// 64:ff9b::/96 carries an IPv4 destination in its low 32 bits, so this is a
	// request to 10.0.0.1 in an IPv6 spelling.
	assertEquals(classifyHostname("64:ff9b::a00:1"), "private")
	assertFalse(isPubliclyRoutableHostname("64:ff9b::a00:1"))
	assertEquals(classifyHostname("64:ff9b::10.0.0.1"), "private")
	assertEquals(classifyHostname("64:ff9b::7f00:1"), "loopback")
	assertEquals(classifyHostname("64:ff9b::a9fe:a9fe"), "linkLocal")
	// A routable embedded address still only reaches a translator.
	assertEquals(classifyHostname("64:ff9b::101:101"), "special")
})

Deno.test("6to4 is judged on the address it embeds", () => {
	assertEquals(classifyHostname("2002:7f00:1::1"), "loopback")
	assertEquals(classifyHostname("2002:a00:1::1"), "private")
	assertEquals(classifyHostname("2002:a9fe:a9fe::1"), "linkLocal")
	assertEquals(classifyHostname("2002:101:101::1"), "special")
})

Deno.test("non-dotted integer and hex spellings of IPv4 are not public", () => {
	// 2130706433 and 0x7f000001 are both 127.0.0.1 to a real HTTP client. Reading
	// them as names is what lets them past a name-based check.
	assertFalse(isPubliclyRoutableHostname("2130706433"))
	assertFalse(isPubliclyRoutableHostname("0x7f000001"))
	assertClass([
		"2130706433",
		"0x7f000001",
		"0x7F000001",
		"017700000001",
		"127.1",
		"0x7f.0x0.0x0.0x1",
		"0177.0.0.1",
		"3232235777",
		"2852039166",
	], "invalid")
})

Deno.test("malformed IPv4 is invalid rather than a name", () => {
	assertClass(["1.2.3", "1.2.3.4.5", "256.1.1.1", "01.2.3.4"], "invalid")
})

Deno.test("leading zeros in an IPv4 octet are refused, not interpreted", () => {
	// `010.0.0.1` is 10.0.0.1 to one reader and 8.0.0.1 in octal to another. Two
	// readings of one string is the bypass, so neither is accepted.
	assertClass([
		"01.2.3.4",
		"010.0.0.1",
		"127.00.0.1",
		"192.168.01.1",
		"0127.0.0.1",
		"00.0.0.0",
	], "invalid")
	// The unpadded spellings of the same addresses still classify normally.
	assertEquals(classifyHostname("10.0.0.1"), "private")
	assertEquals(classifyHostname("0.0.0.0"), "special")
})

Deno.test("IPv6 compression parses at the start, middle, and end", () => {
	assertEquals(classifyHostname("::1"), "loopback")
	assertEquals(classifyHostname("2606:4700::1111"), "public")
	assertEquals(classifyHostname("fe80::"), "linkLocal")
	assertEquals(classifyHostname("fc00::"), "private")
	assertEquals(classifyHostname("1:2:3:4:5:6:7:8"), "public")
	assertEquals(classifyHostname("1:2:3:4:5:6:7::"), "public")
	assertEquals(classifyHostname("::2:3:4:5:6:7:8"), "public")
})

Deno.test("malformed IPv6 is invalid", () => {
	assertClass([
		// Two `::` make the number of elided zero groups ambiguous.
		"1::2::3",
		"::1::",
		"fe80::1::2",
		// Nine groups.
		"1:2:3:4:5:6:7:8:9",
		"1:2:3:4:5:6:7:8:9:10",
		// A five-hex-digit group.
		"12345::1",
		"1:2:3:4:5:6:7:88888",
		"fe80::12345",
		// Seven groups with no compression.
		"1:2:3:4:5:6:7",
		// Stray and trailing colons.
		":1:2:3:4:5:6:7:8",
		"1:2:3:4:5:6:7:8:",
		":",
		"1:",
		":::",
		"1:::2",
		// Non-hex in a group.
		"fe80::zz",
		"gggg::1",
		// A fully written address leaves no room for `::`.
		"1:2:3:4:5:6:7:8::",
		// The embedded IPv4 form must occupy the low 32 bits.
		"::1.2.3.4:5",
		"::127.0.0.1.5",
		"::1.2.3",
		"::256.1.1.1",
		"::01.2.3.4",
	], "invalid")
})

Deno.test("oversized names and labels are invalid", () => {
	assertEquals(classifyHostname("a".repeat(300)), "invalid")
	assertEquals(classifyHostname(`${"a".repeat(300)}.example.com`), "invalid")
	// A 64-character label exceeds the DNS limit even in a short name.
	assertEquals(classifyHostname(`${"a".repeat(64)}.com`), "invalid")
	assertEquals(classifyHostname(`www.${"b".repeat(64)}.example.com`), "invalid")
	// A 63-character label is legal, and 253 characters total is legal.
	assertEquals(classifyHostname(`${"a".repeat(63)}.com`), "public")
	const maxLength = `${"a".repeat(63)}.${"b".repeat(63)}.${"c".repeat(63)}.${"d".repeat(61)}`
	assertEquals(maxLength.length, 253)
	assertEquals(classifyHostname(maxLength), "public")
	assertEquals(classifyHostname(`${maxLength}x`), "invalid")
	// The root dot is not counted against the limit.
	assertEquals(classifyHostname(`${maxLength}.`), "public")
})

Deno.test("structural URL characters make the input invalid", () => {
	// A hostname carrying one of these was sliced by hand, and it may hold a
	// userinfo section: `example.com@169.254.169.254` reads as a name to a suffix
	// check and as the metadata endpoint to a socket.
	assertClass([
		"example.com@169.254.169.254",
		"example .com",
		"example\t.com",
		"example\n.com",
		"exam ple.com",
		"example.com/path",
		"example.com\\path",
		"example.com?q=1",
		"example.com#frag",
		"http://example.com",
		"example.com:8080/x",
		" ",
		"\n",
	], "invalid")
})

Deno.test("empty labels and stray punctuation are invalid", () => {
	assertClass([
		"",
		".",
		"..",
		"localhost..",
		"example..com",
		".example.com",
		"-example.com",
		"example-.com",
		"exa!mple.com",
		"exa|mple.com",
		"exa%mple.com",
		"[example.com",
		"exam]ple.com",
		"exämple.com",
		"日本.com",
		// An all-numeric final label is a half-written literal, not a TLD.
		"example.123",
		"foo.0x1",
	], "invalid")
})

Deno.test("brackets come off only as a matched pair", () => {
	assertEquals(classifyHostname("[::1]"), "loopback")
	assertEquals(classifyHostname("[::1]."), "loopback")
	assertEquals(classifyHostname("[2606:4700:4700::1111]"), "public")
	// A stray bracket is input that was never a hostname. Discarding it would
	// turn `[example.com` into a name that classifies clean.
	assertClass([
		"[example.com",
		"example.com]",
		"[::1",
		"::1]",
		"[]",
		"[",
		"]",
	], "invalid")
})

Deno.test("classifyHostname never throws and always returns a class", () => {
	const classes: HostClass[] = [
		"public",
		"loopback",
		"private",
		"linkLocal",
		"special",
		"invalid",
	]
	const inputs: unknown[] = [
		"",
		" ",
		"\0",
		"::::::::",
		"%",
		"[]",
		"\uD800",
		"\uFFFD",
		"a".repeat(10000),
		undefined,
		null,
		0,
		{},
		[],
		Symbol.iterator.toString(),
	]
	for (const input of inputs) {
		const result = classifyHostname(input as string)
		assertEquals(
			classes.includes(result),
			true,
			`${String(input).slice(0, 24)} produced ${result}`,
		)
	}
	assertEquals(normalizeHostname(undefined as unknown as string), "")
	assertEquals(normalizeHostname(null as unknown as string), "")
})

Deno.test("a long garbage string is rejected promptly", () => {
	const garbage = [
		"a".repeat(100_000),
		":".repeat(100_000),
		"1.".repeat(50_000),
		`${"0".repeat(50_000)}1`,
		"[".repeat(100_000),
	]
	const start = performance.now()
	for (const input of garbage) {
		assertEquals(classifyHostname(input), "invalid")
	}
	// Length is checked before any parsing, so this is a handful of comparisons.
	assertLess(performance.now() - start, 250)
})

Deno.test("isPubliclyRoutableHostname is true only for the public class", () => {
	const nonPublic = [
		"localhost",
		"localhost.",
		"127.0.0.1",
		"::1",
		"::ffff:127.0.0.1",
		"10.0.0.1",
		"172.16.0.1",
		"192.168.1.1",
		"100.64.0.1",
		"fc00::1",
		"printer.local",
		"ollama.internal",
		"nas.lan",
		"169.254.169.254",
		"fe80::1",
		"fe80::1%eth0",
		"0.0.0.0",
		"255.255.255.255",
		"224.0.0.1",
		"2001:db8::1",
		"64:ff9b::a00:1",
		"2130706433",
		"0x7f000001",
		"1.2.3",
		"256.1.1.1",
		"01.2.3.4",
		"",
		"a".repeat(300),
	]
	for (const host of nonPublic) {
		assertNotEquals(
			classifyHostname(host),
			"public",
			`${JSON.stringify(host)} must not be public`,
		)
		assertFalse(
			isPubliclyRoutableHostname(host),
			`${JSON.stringify(host)} must not be routable`,
		)
	}
	for (const host of ["example.com", "1.1.1.1", "2606:4700:4700::1111", "sub.example.co.uk"]) {
		assertEquals(isPubliclyRoutableHostname(host), true, host)
	}
})

Deno.test("isLanReachableHostname permits private targets but never loopback or mDNS", () => {
	// A LAN inference box is a supported deployment, so private ranges pass.
	for (const host of ["10.0.0.5", "192.168.1.10", "172.16.0.9", "ollama.internal", "nas.lan"]) {
		assertEquals(isLanReachableHostname(host), true, host)
	}
	for (const host of ["example.com", "1.1.1.1", "2606:4700:4700::1111"]) {
		assertEquals(isLanReachableHostname(host), true, host)
	}
	// A development certificate for `localhost` would satisfy TLS on its own.
	for (const host of ["localhost", "localhost.", "127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
		assertFalse(isLanReachableHostname(host), host)
	}
	// mDNS is answered by whichever host on the segment claims the name.
	for (const host of ["printer.local", "printer.local.", "a.b.local"]) {
		assertFalse(isLanReachableHostname(host), host)
	}
	// Nothing is served from these, so no deployment can depend on them.
	for (const host of ["169.254.169.254", "fe80::1", "0.0.0.0", "224.0.0.1", "2001:db8::1"]) {
		assertFalse(isLanReachableHostname(host), host)
	}
	assertFalse(isLanReachableHostname("example.com@169.254.169.254"))
})

Deno.test("the lenient policy agrees with the existing image-URL gate", () => {
	// `isSafeGeneratedImageUrl` refuses loopback and `.local`/`.localhost` names
	// and permits private ranges. The pairs below are the cases that gate decides,
	// so this module can take over without changing which providers work.
	const cases: [string, boolean][] = [
		["images.example.com", true],
		["1.2.3.4", true],
		["10.0.0.5", true],
		["192.168.1.10", true],
		["provider.internal", true],
		["localhost", false],
		["localhost.", false],
		["app.localhost", false],
		["printer.local", false],
		["127.0.0.1", false],
		["127.1.1.1", false],
		["::1", false],
	]
	for (const [host, expected] of cases) {
		assertEquals(isLanReachableHostname(host), expected, host)
	}
})
