import { requestUrl } from "obsidian";

/**
 * Client for the FreshRSS Google Reader-compatible API
 * (https://freshrss.github.io/FreshRSS/en/developers/06_GoogleReader_API.html).
 *
 * Authentication is the documented two-step ClientLogin flow:
 *   1. POST Email/Passwd to <base>/api/greader.php/accounts/ClientLogin
 *   2. Use the returned "Auth=<user>/<token>" value in the
 *      Authorization: GoogleLogin header for subsequent requests.
 *
 * The Passwd is the FreshRSS "API password" (Settings -> API), not the
 * web login password.
 */
export interface FreshRSSArticle {
	id: string; // hex item id
	title: string;
	link: string;
	feedId: string; // hex feed id
	feedTitle: string;
	published: number; // unix seconds: when the article was published
	starredAt: number; // unix seconds: when the star was applied
	excerpt: string;
}

interface StreamItem {
	id?: string;
	title?: string;
	canonical?: { href: string }[];
	origin?: { streamId?: string; title?: string };
	published?: number;
	timestampUsec?: string;
	crawlTimeMsec?: string;
	summary?: { content?: string };
}

export class FreshRSSClient {
	private baseUrl: string;
	private username: string;
	private password: string;
	private authToken: string | null = null;

	constructor(baseUrl: string, username: string, password: string) {
		// e.g. https://freshrss.inhibitor.cloud
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.username = username;
		this.password = password;
	}

	private get apiUrl(): string {
		return `${this.baseUrl}/api/greader.php`;
	}

	/** Step 1 of ClientLogin: exchange username + API password for an auth token. */
	private async login(): Promise<string> {
		if (!this.baseUrl || !this.username || !this.password) {
			throw new Error(
				"Incomplete configuration — set URL, username, and API password"
			);
		}

		const body = new URLSearchParams({
			Email: this.username,
			Passwd: this.password,
		}).toString();

		const response = await requestUrl({
			url: `${this.apiUrl}/accounts/ClientLogin`,
			method: "POST",
			headers: {
				"Content-Type": "application/x-www-form-urlencoded",
			},
			body,
		});

		const authLine = response.text
			.split("\n")
			.find((line) => line.startsWith("Auth="));

		if (!authLine) {
			throw new Error(
				"Login rejected — check username and API password (the one from Settings -> API, not your web password)"
			);
		}

		this.authToken = authLine.substring("Auth=".length).trim();
		return this.authToken;
	}

	private async token(): Promise<string> {
		if (this.authToken) return this.authToken;
		return this.login();
	}

	private async authHeader(): Promise<string> {
		return `GoogleLogin auth=${await this.token()}`;
	}

	/** Force re-login (e.g. after a 401 from a stale token). */
	invalidate(): void {
		this.authToken = null;
	}

	/** Convert a Google Reader long-form id ("tag:google.com,2005:reader/item/<hex>") to the bare hex id. */
	private hexId(longId: string): string {
		const m = /(?:reader\/)?item\/([0-9a-fA-F]+)$/.exec(longId);
		if (m) return m[1];
		const n = /^feed\/([0-9]+)$/.exec(longId);
		if (n) return n[1];
		return longId;
	}

	/** Plain-text excerpt from the HTML summary, if present. */
	private excerptFrom(item: StreamItem, maxLen = 120): string {
		if (!item.summary?.content) return "";
		const text = item.summary.content
			.replace(/<[^>]+>/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return text.length > maxLen ? text.slice(0, maxLen).trimEnd() + "…" : text;
	}

	/**
	 * Fetch all items of a stream (e.g. "user/-/state/com.google/starred"),
	 * following continuation tokens up to maxItems.
	 */
	private async fetchStream(
		stream: string,
		maxItems: number,
		excludeStream?: string
	): Promise<StreamItem[]> {
		const items: StreamItem[] = [];
		let continuation: string | undefined;
		let guard = 0;

		do {
			const params = new URLSearchParams({
				s: stream,
				n: String(Math.min(1000, maxItems - items.length)),
				output: "json",
			});
			if (excludeStream) params.set("xt", excludeStream);
			if (continuation) params.set("c", continuation);

			const response = await requestUrl({
				url: `${this.apiUrl}/reader/api/0/stream/items/full/...?${params.toString()}`,
				method: "GET",
				headers: { Authorization: await this.authHeader() },
			});

			const data = response.json;
			if (!data || !Array.isArray(data.items)) {
				throw new Error("Malformed API response");
			}

			for (const item of data.items) {
				items.push(item);
			}

			continuation =
				typeof data.continuation === "string" && data.continuation.length > 0
					? data.continuation
					: undefined;
			guard++;
		} while (continuation && items.length < maxItems && guard < 50);

		return items;
	}

	/** GET a stream, retrying once with a fresh login if the token went stale. */
	private async getStreamWithRetry(
		stream: string,
		maxItems: number,
		excludeStream?: string
	): Promise<StreamItem[]> {
		try {
			return await this.fetchStream(stream, maxItems, excludeStream);
		} catch (error) {
			const msg = String(error?.message || error);
			if (msg.includes("401") || msg.toLowerCase().includes("unauthorized")) {
				this.invalidate();
				return await this.fetchStream(stream, maxItems, excludeStream);
			}
			throw error;
		}
	}

	private toItem(item: StreamItem): FreshRSSArticle {
		// timestampUsec (microseconds) is when the item entered this stream —
		// i.e. when the star was applied, for the starred stream.
		// Fall back to crawl time, then publish time.
		let starredAtMs = 0;
		if (item.timestampUsec) {
			starredAtMs = parseInt(item.timestampUsec, 10) / 1000;
		} else if (item.crawlTimeMsec) {
			starredAtMs = parseInt(item.crawlTimeMsec, 10);
		} else if (item.published) {
			starredAtMs = item.published * 1000;
		}
		return {
			id: this.hexId(item.id || ""),
			title: item.title || "Untitled",
			link: item.canonical?.[0]?.href || "",
			feedId: item.origin?.streamId ? this.hexId(item.origin.streamId) : "",
			feedTitle: item.origin?.title || "",
			published: item.published || 0,
			starredAt: Math.floor(starredAtMs / 1000),
			excerpt: this.excerptFrom(item),
		};
	}

	/** All starred articles, newest star first. */
	async getStarred(maxItems: number): Promise<FreshRSSArticle[]> {
		const raw = await this.getStreamWithRetry(
			"user/-/state/com.google/starred",
			maxItems
		);
		return raw.map((item) => this.toItem(item));
	}

	/** All items in the reading list (optionally unread-only via xt exclusion). */
	async getReadingList(
		maxItems: number,
		options?: { unreadOnly?: boolean }
	): Promise<FreshRSSArticle[]> {
		const excludeStream = options?.unreadOnly
			? "user/-/state/com.google/read"
			: undefined;
		const raw = await this.getStreamWithRetry(
			"user/-/subscription/",
			maxItems,
			excludeStream
		);
		return raw.map((item) => this.toItem(item));
	}

	/** Fetch the short-lived T token required for modification requests. */
	private async getEditToken(): Promise<string> {
		const response = await requestUrl({
			url: `${this.apiUrl}/reader/api/0/token`,
			method: "GET",
			headers: { Authorization: await this.authHeader() },
		});
		const data = response.json;
		if (!data?.token) {
			throw new Error("Could not obtain edit token");
		}
		return data.token;
	}

	/** Remove the star from an article (used for "unstar after pull" behaviour). */
	async removeStar(hexId: string): Promise<boolean> {
		try {
			const editToken = await this.getEditToken();
			const body = new URLSearchParams({
				i: `tag:google.com,2005:reader/item/${hexId}`,
				r: "user/-/state/com.google/starred",
				ac: "edit-tags",
				T: editToken,
			}).toString();

			const response = await requestUrl({
				url: `${this.apiUrl}/reader/api/0/edit-tag`,
				method: "POST",
				headers: {
					Authorization: await this.authHeader(),
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body,
			});
			return response.text === "OK";
		} catch (error) {
			console.error("FreshRSS removeStar failed:", error);
			return false;
		}
	}

	/**
	 * Connectivity + auth check. Returns a human-readable result message
	 * so callers (command palette, settings button) can show specifics.
	 */
	async testConnection(): Promise<string> {
		if (!this.baseUrl) {
			return "✗ No FreshRSS URL configured";
		}
		if (!this.username || !this.password) {
			return "✗ Username or API password missing";
		}

		// Step 1: login
		try {
			await this.login();
		} catch (error) {
			const msg = error?.message || String(error);
			if (msg.includes("401") || msg.toLowerCase().includes("unauthorized")) {
				return "✗ Login rejected (401) — wrong username or API password. Use the API password from Settings -> API, not your web login password.";
			}
			if (msg.includes("404")) {
				return "✗ 404 — the URL seems wrong. Check that <url>/api/greader.php/accounts/ClientLogin exists (usually just your FreshRSS base URL).";
			}
			return `✗ Could not reach FreshRSS: ${msg}`;
		}

		// Step 2: verify with a real authenticated query
		try {
			const response = await requestUrl({
				url: `${this.apiUrl}/reader/api/0/subscription-list?output=json`,
				method: "GET",
				headers: { Authorization: await this.authHeader() },
			});
			const data = response.json;
			const count = Array.isArray(data?.subscriptions) ? data.subscriptions.length : 0;
			return `✓ Connected — login OK, ${count} subscription(s) visible.`;
		} catch (error) {
			return `✓ Login OK, but subscription query failed: ${error?.message || String(error)}`;
		}
	}
}
