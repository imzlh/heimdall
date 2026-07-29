import {
	DatabaseSync,
	type SQLInputValue,
	type StatementResultingChanges,
	type StatementSync,
} from "node:sqlite"

function normalizeParameter(value: unknown): SQLInputValue {
	if (value === undefined) return null
	if (typeof value === "boolean") return value ? 1 : 0
	return value as SQLInputValue
}

class Statement {
	constructor(private readonly inner: StatementSync) {}

	run(...params: unknown[]): StatementResultingChanges {
		return this.inner.run(...params.map(normalizeParameter))
	}

	get<T>(...params: unknown[]): T | undefined {
		return this.inner.get(...params.map(normalizeParameter)) as T | undefined
	}

	all<T>(...params: unknown[]): T[] {
		return this.inner.all(...params.map(normalizeParameter)) as T[]
	}
}

/** Small compatibility surface over Deno's built-in node:sqlite implementation. */
export class Database {
	private readonly inner: DatabaseSync

	constructor(path: string) {
		this.inner = new DatabaseSync(path)
	}

	exec(sql: string): void {
		this.inner.exec(sql)
	}

	prepare(sql: string): Statement {
		return new Statement(this.inner.prepare(sql))
	}

	close(): void {
		this.inner.close()
	}
}
