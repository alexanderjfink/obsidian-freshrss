import { requestUrl } from "obsidian";

/**
 * Client for the FreshRSS Google Reader-compatible API
 * (https://freshrss.github.io/FreshRSS/en/developers/06_GoogleReader_API.html).
 *
 * Auth uses the FreshRSS "API password" (set in Settings -> API), not the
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

	constructor(baseUrl: string, username: string, password: string) {
		// e.g. https://freshrss.inhibitor.cloud
		this.baseUrl = baseUrl.replace(/\/+$/, "");
		this.username = username;
		this.password = password;
	}

	private get apiUrl(): string {
		return `${this.baseUrl}/api/greader.php`;
	}

	private authHeader(): string {
		return `GoogleLogin auth=${encodeURIComponent(this.username)}/${this.password}`;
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
				headers: { Authorization: this.authHeader() },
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

	/** All starred articles. */
	async getStarred(maxItems: number): Promise<FreshRSSArticle[]> {
		const raw = await this.fetchStream(
			"user/-/state/com.google/starred",
			maxItems
		);
		return raw.map((item) => this.toItem(item));
	}

	/** All items in the reading list (optionally excluding a state, e.g. unread via xt). */
	async getReadingList(
		maxItems: number,
		options?: { unreadOnly?: boolean }
	): Promise<FreshRSSArticle[]> {
		// For unread-only, take the full reading list and exclude read items
		const excludeStream = options?.unreadOnly
			? "user/-/state/com.google/read"
			: undefined;
		const raw = await this.fetchStream(
			"user/-/subscription/",
			maxItems,
			excludeStream
		);
		return raw.map((item) => this.toItem(item));
	}

	/** Remove the star from an article (used for "consume on pull" behaviour). */
	async removeStar(hexId: string): Promise<boolean> {
		try {
			const response = await requestUrl({
				url: `${this.apiUrl}/reader/api/0/edit-tag`,
				method: "POST",
				headers: {
					Authorization: this.authHeader(),
					"Content-Type": "application/x-www-form-urlencoded",
				},
				body: `i=tag:google.com,2005:reader/item/${hexId}&r=user/-/state/com.google/starred&ac=edit-tags`,
			});
			return response.text === "OK";
		} catch (error) {
			console.error("FreshRSS removeStar failed:", error);
			return false;
		}
	}

	/** Sanity check: does auth work? */
	async testConnection(): Promise<boolean> {
		try {
			const response = await requestUrl({
				url: `${this.apiUrl}/reader/api/0/subscription-list?output=json`,
				method: "GET",
				headers: { Authorization: this.authHeader() },
			});
			const data = response.json;
			return data && Array.isArray(data.subscriptions);
		} catch (error) {
			console.error("FreshRSS connection test failed:", error);
			return false;
		}
	}
}
