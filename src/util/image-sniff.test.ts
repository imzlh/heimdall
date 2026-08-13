import { assert, assertEquals, assertFalse } from "@std/assert"

import {
	generatedImageName,
	isAmbiguousBinaryType,
	matchesByteSignature,
	sniffImageMime,
	SUPPORTED_IMAGE_MIME_TYPES,
} from "./image-sniff.ts"

/** Bytes for a format's header, padded so a signature has room to fail on. */
function header(prefix: number[] | string, trailing = 8): Uint8Array {
	const head = typeof prefix === "string" ? Array.from(new TextEncoder().encode(prefix)) : prefix
	return new Uint8Array([...head, ...new Array(trailing).fill(0)])
}

/** A RIFF container whose four-byte type tag is `tag`. */
function riff(tag: string): Uint8Array {
	const bytes = new Uint8Array(16)
	const encoder = new TextEncoder()
	bytes.set(encoder.encode("RIFF"), 0)
	bytes.set(encoder.encode(tag), 8)
	return bytes
}

Deno.test("every signature the sniffer claims is detected", () => {
	assertEquals(
		sniffImageMime(header([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
		"image/png",
	)
	// All three third SOI-marker bytes seen in the wild: JFIF, Exif and raw.
	assertEquals(sniffImageMime(header([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg")
	assertEquals(sniffImageMime(header([0xff, 0xd8, 0xff, 0xe1])), "image/jpeg")
	assertEquals(sniffImageMime(header([0xff, 0xd8, 0xff, 0xdb])), "image/jpeg")
	// Both GIF version stamps exist, and both are the whole six bytes.
	assertEquals(sniffImageMime(header("GIF87a")), "image/gif")
	assertEquals(sniffImageMime(header("GIF89a")), "image/gif")
	assertEquals(sniffImageMime(riff("WEBP")), "image/webp")
	// The set the product screens declared content types against is the same four.
	assertEquals([...SUPPORTED_IMAGE_MIME_TYPES].sort(), [
		"image/gif",
		"image/jpeg",
		"image/png",
		"image/webp",
	])
})

Deno.test("a GIF8 prefix alone is not a GIF", () => {
	// The looser of the two spellings this module replaced matched `GIF8` and
	// stopped. `87a` and `89a` are the only versions that exist, so anything else
	// after `GIF8` is a file that is not a GIF being labelled `image/gif` — the
	// type it is then stored under, served under, and sent to a provider as on the
	// next edit.
	assertEquals(sniffImageMime(header("GIF8")), undefined)
	assertEquals(sniffImageMime(header("GIF80a")), undefined)
	assertEquals(sniffImageMime(header("GIF8 is not a version stamp")), undefined)
})

Deno.test("a RIFF container that is not WebP is refused", () => {
	// RIFF alone says nothing: WAV and AVI carry the same four leading bytes, and
	// only the type tag after the chunk length separates them.
	assertEquals(sniffImageMime(riff("WAVE")), undefined)
	assertEquals(sniffImageMime(riff("AVI ")), undefined)
	// Truncated before the tag, so there is nothing to vouch for.
	assertEquals(sniffImageMime(new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0])), undefined)
})

Deno.test("bodies that are not images are refused", () => {
	const text = (value: string) => new TextEncoder().encode(value)
	// SVG is the case that matters: it agrees with an `image/` declaration and is a
	// script container served from the gateway's own origin.
	assertEquals(sniffImageMime(text('<svg xmlns="http://www.w3.org/2000/svg"></svg>')), undefined)
	assertEquals(sniffImageMime(text("<html><script>alert(1)</script></html>")), undefined)
	assertEquals(sniffImageMime(text("%PDF-1.7")), undefined)
	assertEquals(sniffImageMime(new Uint8Array()), undefined)
	// A prefix cut short of its signature must not match on what is present.
	assertEquals(sniffImageMime(new Uint8Array([0x89, 0x50, 0x4e])), undefined)
})

Deno.test("ambiguous binary types are the ones a real image arrives under", () => {
	// An object store that was never told the file type serves a valid PNG as one
	// of these, so they are not evidence against the body.
	assert(isAmbiguousBinaryType("application/octet-stream"))
	assert(isAmbiguousBinaryType("binary/octet-stream"))
	assert(isAmbiguousBinaryType("application/binary"))
	// A positive claim to be something else, image or not, is not ambiguous — the
	// caller refuses those before spending a body read.
	assertFalse(isAmbiguousBinaryType("image/svg+xml"))
	assertFalse(isAmbiguousBinaryType("image/tiff"))
	assertFalse(isAmbiguousBinaryType("text/html"))
	assertFalse(isAmbiguousBinaryType(""))
})

Deno.test("the generated name takes its extension from the sniffed type", () => {
	assertEquals(generatedImageName("image/png"), "generated.png")
	assertEquals(generatedImageName("image/jpeg"), "generated.jpg")
	assertEquals(generatedImageName("image/webp"), "generated.webp")
	assertEquals(generatedImageName("image/gif"), "generated.gif")
	// A type outside the table cannot invent an extension: the asset directory only
	// ever holds names this map chose.
	assertEquals(generatedImageName("application/octet-stream"), "generated.png")
})

Deno.test("matchesByteSignature honours a required run at an offset", () => {
	const signature = { prefix: [0x52, 0x49, 0x46, 0x46], at: [8, [0x57, 0x45, 0x42, 0x50]] } as const
	assert(matchesByteSignature(riff("WEBP"), signature))
	assertFalse(matchesByteSignature(riff("WAVE"), signature))
	// Too short for the offset run, so the answer is no rather than a read past the
	// end of the buffer reading `undefined` as a match.
	assertFalse(matchesByteSignature(new Uint8Array([0x52, 0x49, 0x46, 0x46]), signature))
	assert(matchesByteSignature(new Uint8Array([1, 2, 3]), { prefix: [1, 2] }))
	assertFalse(matchesByteSignature(new Uint8Array([1]), { prefix: [1, 2] }))
})
