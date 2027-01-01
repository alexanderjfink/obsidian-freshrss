import { FreshRSSArticle } from "./freshrss-client";

/**
 * IMPORTANT: FreshRSS does not store a "starred at" timestamp. Therefore:
 *  - "starred" filters below are based on CRAWL time (when FreshRSS fetched
 *    the article), used only for rough ordering/tiling of the starred backlog.
 *  - True "what did I star since last time" is handled by the plugin main.ts
 *    via the seen-IDs tracker and the "starred-new"/"starred-backlog" filters.
 */
export type ArticleFilter =
	| "starred"
	| "starred-new"
	| "starred-backlog"
	| "unread";

export interface TemplateVariable {
	start: number;
	end: number;
	type: ArticleFilter;
}

const VALID_FILTERS: ArticleFilter[] = [
	"starred",
	"starred-new",
	"starred-backlog",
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
	 * Variables: {{title}}, {{url}}, {{feedTitle}}, {{publishedDate}}, {{crawledDate}}, {{excerpt}}
	 */
	formatArticle(article: FreshRSSArticle): string {
		const publishedDate = article.published
			? new Date(article.published * 1000).toISOString().split("T")[0]
			: "";
		const crawledDate = article.crawledAt
			? new Date(article.crawledAt * 1000).toISOString().split("T")[0]
			: "";

		return this.template
			.replace(/\{\{title\}\}/g, article.title)
			.replace(/\{\{url\}\}/g, article.link)
			.replace(/\{\{feedTitle\}\}/g, article.feedTitle || "")
			.replace(/\{\{publishedDate\}\}/g, publishedDate)
			.replace(/\{\{crawledDate\}\}/g, crawledDate)
			.replace(/\{\{excerpt\}\}/g, article.excerpt || "");
	}

	/** Format a list of articles. */
	formatArticles(articles: FreshRSSArticle[], emptyMessage = "*No articles found.*"): string {
		if (articles.length === 0) {
			return emptyMessage;
		}
		return articles.map((a) => this.formatArticle(a)).join("\n");
	}

	private isValidFilter(type: string): type is ArticleFilter {
		return VALID_FILTERS.includes(type as ArticleFilter);
	}
}
