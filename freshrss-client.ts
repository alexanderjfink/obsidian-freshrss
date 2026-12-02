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
 * Endpoints verified against FreshRSS's greader.php source (edge branch):
 *   - reader/api/0/subscription/list
 *   - reader/api/0/stream/contents?s=<stream>
 *   - reader/api/0/token
 *   - reader/api/0/edit-tag
 *
 * NOTE: FreshRSS does not store or expose a "starred at" timestamp.
 * timestampUsec on streamed items is the crawl date, not the star date.
 * Star-recency must therefore be tracked client-side (see plugin main.ts).
 */
export interface FreshRSSArticle {
	id: string; // hex item id
	title: string;
	link: string;
	feedTitle: string;
	published: number; // unix seconds: when the article was published
	crawledAt: number; // unix seconds: when FreshRSS fetched the article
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
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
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

	private async authHeader(): Promise<string> {
		if (!this.authToken) {
			await this.login();
		}
		return `GoogleLogin auth=${this.authToken}`;
	}

	/** Force re-login (e.g. after a 401 from a stale token). */
	invalidate(): void {
		this.authToken = null;
	}

	/** Convert a Google Reader long-form id ("tag:google.com,2005:reader/item/<hex>") to the bare hex id. */
	private hexId(longId: string): string {
		const m = /(?:reader\/)?item\/([0-9a-fA-F]+)$/.exec(longId);
		if (m) return m[1];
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
	 * Fetch all items of a stream, following continuation tokens up to maxItems.
	 * Uses the s= query parameter form of stream/contents, which FreshRSS
	 * supports explicitly (BazQux compatibility path in greader.php).
	 */
	private async fetchStream(stream: string, maxItems: number): Promise<StreamItem[]> {
		const items: StreamItem[] = [];
		let continuation = 0;
		let guard = 0;

		do {
			const params = new URLSearchParams({
				s: stream,
				n: String(Math.min(200, maxItems - items.length)),
				r: "d", // descending date order
				output: "json",
			});
			if (continuation > 0) params.set("c", String(continuation));

			const response = await requestUrl({
				url: `${this.apiUrl}/reader/api/0/stream/contents?${params.toString()}`,
				method: "GET",
				headers: { Authorization: await this.authHeader() },
			});

			const data = response.json;
			if (!data || !Array.isArray(data.items)) {
				throw new Error("Malformed API response from stream/contents");
			}

			for (const item of data.items) {
				items.push(item);
			}

			const next = typeof data.continuation === "string" ? parseInt(data.continuation, 10) : NaN;
			continuation = Number.isFinite(next) && next > 0 ? next : 0;
			guard++;
		} while (continuation > 0 && items.length < maxItems && guard < 50);

		return items;
	}

	/** GET a stream, retrying once with a fresh login if the token went stale. */
	private async getStreamWithRetry(stream: string, maxItems: number): Promise<StreamItem[]> {
		try {
			return await this.fetchStream(stream, maxItems);
		} catch (error) {
			const msg = String(error?.message || error);
			if (msg.includes("401") || msg.toLowerCase().includes("unauthorized")) {
				this.invalidate();
				return await this.fetchStream(stream, maxItems);
			}
			throw error;
		}
	}

	private toItem(item: StreamItem): FreshRSSArticle {
		let crawledMs = 0;
		if (item.timestampUsec) {
			crawledMs = parseInt(item.timestampUsec, 10) / 1000;
		} else if (item.crawlTimeMsec) {
			crawledMs = parseInt(item.crawlTimeMsec, 10);
		}
		return {
			id: this.hexId(item.id || ""),
			title: item.title || "Untitled",
			link: item.canonical?.[0]?.href || "",
			feedTitle: item.origin?.title || "",
			published: item.published || 0,
			crawledAt: Math.floor(crawledMs / 1000),
			excerpt: this.excerptFrom(item),
		};
	}

	/** All starred articles (FreshRSS "favourites"), newest crawl first. */
	async getStarred(maxItems: number): Promise<FreshRSSArticle[]> {
		const raw = await this.getStreamWithRetry(
			"user/-/state/com.google/starred",
			maxItems
		);
		return raw.map((item) => this.toItem(item));
	}

	/** All unread articles, newest first. */
	async getUnread(maxItems: number): Promise<FreshRSSArticle[]> {
		const raw = await this.getStreamWithRetry(
			"user/-/state/com.google/unread",
			maxItems
		);
		return raw.map((item) => this.toItem(item));
	}

	/**
	 * All articles carrying a FreshRSS user label (tag), e.g. "AI-Ethics".
	 * Uses the s= query-parameter form so label names with spaces work too.
	 */
	async getLabeled(label: string, maxItems: number): Promise<FreshRSSArticle[]> {
		const trimmed = label.trim();
		if (!trimmed) {
			throw new Error("Empty label name");
		}
		const raw = await this.getStreamWithRetry(
			`user/-/label/${trimmed}`,
			maxItems
		);
		return raw.map((item) => this.toItem(item));
	}

	/**
	 * List all user labels (tags) in the account, via tag/list.
	 * Used to populate the settings dropdown; FreshRSS mixes in state
	 * streams and categories (type: folder), so only the user/-/label/
	 * prefix entries are kept. Categories and labels share the same
	 * user/-/label/ namespace, so both appear; users may want either.
	 */
	async getLabels(): Promise<{ name: string; type: "folder" | "tag" }[]> {
		const response = await requestUrl({
			url: `${this.apiUrl}/reader/api/0/tag/list?output=json`,
			method: "GET",
			headers: { Authorization: await this.authHeader() },
		});
		const data = response.json;
		if (!data || !Array.isArray(data.tags)) {
			console.debug("FreshRSS tag/list response:", JSON.stringify(data));
			throw new Error("Malformed tag/list response (see console for details)");
		}
		const labels: { name: string; type: "folder" | "tag" }[] = [];
		for (const t of data.tags) {
			const id = typeof t === "string" ? t : t?.id;
			const type = typeof t === "object" && t?.type === "folder" ? "folder" : "tag";
			if (typeof id === "string" && id.startsWith("user/-/label/")) {
				labels.push({
					name: id.substring("user/-/label/".length),
					type,
				});
			}
		}
		return labels.sort((a, b) => a.name.localeCompare(b.name));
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

		// Step 2: verify with a real authenticated query (note: subscription/list, hyphenated)
		try {
			const response = await requestUrl({
				url: `${this.apiUrl}/reader/api/0/subscription/list?output=json`,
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
