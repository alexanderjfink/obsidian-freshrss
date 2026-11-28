import { FreshRSSArticle } from "./freshrss-client";

export type ArticleFilter =
	| "starred"
	| "starred-yesterday"
	| "starred-today"
	| "starred-week"
	| "starred-month"
	| "unread";

export interface TemplateVariable {
	start: number;
	end: number;
	type: ArticleFilter;
}

const VALID_FILTERS: ArticleFilter[] = [
	"starred",
	"starred-yesterday",
	"starred-today",
	"starred-week",
	"starred-month",
	"unread",
];

export class TemplateEngine {
	private template: string;

	constructor(template: string) {
		this.template = template;
	}

	/**
	 * Find all {{freshrss:*}} variables in content and return their positions and types.
	 */
	findVariables(content: string): TemplateVariable[] {
		const regex = /\{\{freshrss:([a-z-]+)\}\}/g;
		const matches: TemplateVariable[] = [];
		let match;

		while ((match = regex.exec(content)) !== null) {
			const type = match[1] as ArticleFilter;
			if (this.isValidFilter(type)) {
				matches.push({
					start: match.index,
					end: match.index + match[0].length,
					type,
				});
			}
		}

		return matches;
	}

	/**
	 * Format a single article using the template.
	 * Variables: {{title}}, {{url}}, {{feedTitle}}, {{publishedDate}}, {{starredDate}}, {{excerpt}}
	 */
	formatArticle(article: FreshRSSArticle): string {
		const publishedDate = article.published
			? new Date(article.published * 1000).toISOString().split("T")[0]
			: "";
		const starredDate = article.starredAt
			? new Date(article.starredAt * 1000).toISOString().split("T")[0]
			: "";

		return this.template
			.replace(/\{\{title\}\}/g, article.title)
			.replace(/\{\{url\}\}/g, article.link)
			.replace(/\{\{feedTitle\}\}/g, article.feedTitle || "")
			.replace(/\{\{publishedDate\}\}/g, publishedDate)
			.replace(/\{\{starredDate\}\}/g, starredDate)
			.replace(/\{\{excerpt\}\}/g, article.excerpt || "");
	}

	/** Format a list of articles. */
	formatArticles(articles: FreshRSSArticle[]): string {
		if (articles.length === 0) {
			return "*No articles found.*";
		}
		return articles.map((a) => this.formatArticle(a)).join("\n");
	}

	/** Articles starred on the current calendar day (local time). */
	filterStarredToday(articles: FreshRSSArticle[]): FreshRSSArticle[] {
		const now = new Date();
		const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
		return this.filterByStarWindow(articles, start, end);
	}

	/** Articles starred on the previous calendar day (local time). */
	filterStarredYesterday(articles: FreshRSSArticle[]): FreshRSSArticle[] {
		const now = new Date();
		const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
		const end = new Date(now.getFullYear(), now.getMonth(), now.getDate());
		return this.filterByStarWindow(articles, start, end);
	}

	/** Articles starred within the last N days (rolling window). */
	filterByStarDays(articles: FreshRSSArticle[], days: number): FreshRSSArticle[] {
		const cutoff = Date.now() - days * 24 * 60 * 60 * 1000;
		return articles
			.filter((a) => a.starredAt * 1000 >= cutoff)
			.sort((a, b) => b.starredAt - a.starredAt);
	}

	private filterByStarWindow(
		articles: FreshRSSArticle[],
		start: Date,
		end: Date
	): FreshRSSArticle[] {
		return articles
			.filter((a) => {
				const t = a.starredAt * 1000;
				return t >= start.getTime() && t < end.getTime();
			})
			.sort((a, b) => b.starredAt - a.starredAt);
	}

	private isValidFilter(type: string): type is ArticleFilter {
		return VALID_FILTERS.includes(type as ArticleFilter);
	}
}
