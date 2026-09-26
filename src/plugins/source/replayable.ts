import type { ReplayableRequest } from "./types.ts"

function copyBytes(bytes: Uint8Array): Uint8Array {
	const copy = new Uint8Array(bytes.byteLength)
	copy.set(bytes)
	return copy
}

/** Build a replayable request whose byte body is independently copied per attempt. */
export function replayableByteRequest(input: {
	method: string
	url: URL
	headers?: HeadersInit
	body?: Uint8Array | null
}): ReplayableRequest {
	const stored = input.body ? copyBytes(input.body) : null
	return {
		method: input.method,
		url: new URL(input.url),
		headers: new Headers(input.headers),
		bodyFactory: () => Promise.resolve(stored ? copyBytes(stored) : null),
	}
}
