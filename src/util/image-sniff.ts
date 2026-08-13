/**
 * Identify an image by the bytes it opens with, not by what something claimed.
 *
 * Every caller has a declared content type in hand and none of them can use it,
 * because in this feature the label and the bytes disagree in both directions
 * and each direction has already cost something:
 *
 *  - Under-declared. Object stores and CDNs serve a perfectly good PNG as
 *    `application/octet-stream`, or with no type at all, and image providers
 *    hand back exactly those URLs. Refusing on the declared type failed valid
 *    generations outright — which is what {@linkcode isAmbiguousBinaryType} is
 *    for: those spellings are not evidence against the body, so the bytes get
 *    the final say.
 *  - Over-declared. A body labelled `image/png` that is HTML or SVG would be
 *    stored and served back from the gateway's own origin. On the upload route
 *    the label is `file.type`, a string the client chose, and that route is the
 *    only place untrusted bytes enter the asset store: the mime derived there is
 *    what the orchestrator later trusts when it offers an attachment to a
 *    provider as an image, and a file that is not an image makes the provider
 *    reject the whole turn.
 *  - Guessed. The generated-image path once hardcoded `image/png` for inline
 *    base64. That label survived into the stored asset, and a stored asset is
 *    the source for the next edit, so an edit uploaded WebP bytes as
 *    `generated.png` with `image/png`: a paid request spent on a file the
 *    provider may refuse or misread, and a picture that did not render because
 *    the reader was served the wrong content type under `nosniff`.
 *
 * Scope is the four formats the chat product can store, send to a provider and
 * serve inline. SVG is deliberately absent: it is a script container, and these
 * bytes are served from the gateway's own origin.
 *
 * `fetch_page` asks a different question of the same bytes — "is this text at
 * all" — against a table that carries PDF, archives and executables and that
 * deliberately omits GIF, because `GIF89a` is exactly what a page documenting
 * the format opens by quoting. That table stays in
 * `src/chat/tools/fetch-page.ts` next to the reasoning for its omissions; only
 * {@linkcode matchesByteSignature} is shared with it, so the matching rules
 * cannot drift apart again while the policies stay separate.
 */

/**
 * A leading byte run, plus optionally a second run further in.
 *
 * The second run exists for container formats: RIFF says "this is a RIFF file"
 * and nothing more, and the four bytes after the chunk length are what separate
 * WebP from WAV and AVI. A prefix that is also ordinary prose is only ever
 * trusted alongside one.
 */
export interface ByteSignature {
	prefix: readonly number[]
	/** `[offset, bytes]` — a second required run, for container formats. */
	at?: readonly [number, readonly number[]]
}

/** Does `bytes` open with this signature, including any run at an offset? */
export function matchesByteSignature(bytes: Uint8Array, signature: ByteSignature): boolean {
	if (bytes.length < signature.prefix.length) return false
	for (let i = 0; i < signature.prefix.length; i++) {
		if (bytes[i] !== signature.prefix[i]) return false
	}
	if (!signature.at) return true
	const [offset, expected] = signature.at
	if (bytes.length < offset + expected.length) return false
	for (let i = 0; i < expected.length; i++) {
		if (bytes[offset + i] !== expected[i]) return false
	}
	return true
}

/**
 * Leading bytes that identify each supported format.
 *
 * The GIF version stamps are written out in full. A four-byte `GIF8` prefix was
 * the looser of the two spellings this table replaced, and nothing legitimate
 * needs it: `87a` and `89a` are the only versions that exist, so `GIF8` plus
 * anything admits a file that is not a GIF and labels it `image/gif` — which is
 * then the type the asset is stored under, served under, and handed to a
 * provider on the next edit. Four printable characters is also a short enough
 * run to appear at the start of something that was never an image at all.
 */
const IMAGE_SIGNATURES: ReadonlyArray<ByteSignature & { mime: string }> = [
	{ mime: "image/png", prefix: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
	// JPEG has several third SOI-marker bytes in the wild (JFIF, Exif, raw), so
	// the signature stops at the three that are always the same.
	{ mime: "image/jpeg", prefix: [0xff, 0xd8, 0xff] },
	{ mime: "image/gif", prefix: [0x47, 0x49, 0x46, 0x38, 0x37, 0x61] },
	{ mime: "image/gif", prefix: [0x47, 0x49, 0x46, 0x38, 0x39, 0x61] },
	{
		mime: "image/webp",
		prefix: [0x52, 0x49, 0x46, 0x46],
		at: [8, [0x57, 0x45, 0x42, 0x50]],
	},
]

/**
 * The types the sniffer can vouch for.
 *
 * Derived from the table rather than written out again, because every list of
 * these four types in the product answers the same question: the upload route's
 * refusal message, the asset route's decision to serve `inline` rather than as
 * an attachment, and the generated-image download's screen of a declared
 * content type. They were separate copies and a format added to one would not
 * have reached the others.
 */
export const SUPPORTED_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set(
	IMAGE_SIGNATURES.map((signature) => signature.mime),
)

/** The supported image type these bytes actually are, or `undefined`. */
export function sniffImageMime(bytes: Uint8Array): string | undefined {
	for (const signature of IMAGE_SIGNATURES) {
		if (matchesByteSignature(bytes, signature)) return signature.mime
	}
	return undefined
}

/**
 * Content types that carry no information about the payload.
 *
 * A CDN or object store that was never told the file type serves one of these
 * for a perfectly good PNG, so they are not evidence against the body — the
 * bytes get the final say. `image/*` subtypes that are not supported are
 * excluded on purpose: those are a positive claim to be something else.
 */
export function isAmbiguousBinaryType(declared: string): boolean {
	return declared === "application/octet-stream" || declared === "binary/octet-stream" ||
		declared === "application/binary"
}

/**
 * Extension per sniffed type.
 *
 * Kept beside the signature table because it has to track it: a format the
 * sniffer learns but this map does not gets stored as `.png`, and the extension
 * is what the asset directory and the next edit see. `store/chat.ts` holds the
 * matching allowlist, which only accepts spellings the verified mime already
 * permits.
 */
const IMAGE_EXTENSIONS = new Map([
	["image/jpeg", "jpg"],
	["image/webp", "webp"],
	["image/gif", "gif"],
	["image/png", "png"],
])

/**
 * Filename for an image the gateway produced itself.
 *
 * The name never comes from the provider: only the sniffed type chooses the
 * extension, so a provider cannot pick what lands in the asset directory.
 */
export function generatedImageName(mime: string): string {
	return `generated.${IMAGE_EXTENSIONS.get(mime) ?? "png"}`
}
