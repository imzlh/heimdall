/** One outbound proxy available for channel-bound HTTP traffic. */
export interface OutboundProxy {
	id: string
	name: string
	/** Credential-free proxy URL. Authentication is stored separately below. */
	url: string
	enabled: boolean
	username?: string
	/** SECRET: never serialized by the admin API. */
	password?: string
	createdAt: string
	updatedAt: string
}

/** Display-safe proxy shape returned by the admin API. */
export interface SerializedOutboundProxy {
	id: string
	name: string
	url: string
	enabled: boolean
	username?: string
	hasPassword: boolean
	createdAt: string
	updatedAt: string
}
