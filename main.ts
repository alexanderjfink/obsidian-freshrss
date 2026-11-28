import {
	Plugin,
	TFile,
	Editor,
	MarkdownView,
	Notice,
} from "obsidian";
import { FreshRSSClient, FreshRSSArticle } from "./freshrss-client";
import { TemplateEngine, ArticleFilter } from "./template-engine";
import {
	FreshRSSPluginSettings,
	DEFAULT_SETTINGS,
	FreshRSSSettingTab,
} from "./settings";

interface SeenState {
	seenIds: Record<string, number>; // hex id -> epoch ms when first pulled
}

export default class FreshRSSPlugin extends Plugin {
	settings: FreshRSSPluginSettings;
	private client: FreshRSSClient | null = null;
	private templateEngine: TemplateEngine;
	private seen: SeenState = { seenIds: {} };

	async onload() {
		await this.loadSettings();
		await this.loadSeenState();
		this.templateEngine = new TemplateEngine(this.settings.articleTemplate);

		this.addSettingTab(new FreshRSSSettingTab(this.app, this));

		this.addCommand({
			id: "insert-starred",
			name: "Insert starred articles",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred");
			},
		});

		this.addCommand({
			id: "insert-starred-new",
			name: "Insert newly starred articles (since last pull)",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred-new");
			},
		});

		this.addCommand({
			id: "insert-starred-backlog",
			name: "Insert starred backlog (already pulled before)",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred-backlog");
			},
		});

		this.addCommand({
			id: "insert-unread",
			name: "Insert unread articles",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "unread");
			},
		});

		this.addCommand({
			id: "test-connection",
			name: "Test FreshRSS connection",
			callback: async () => {
				const result = await this.testConnection();
				new Notice(result, 8000);
			},
		});

		// Register file creation listener for Periodic Notes integration
		this.registerEvent(
			this.app.vault.on("create", (file) => {
				if (
					file instanceof TFile &&
					file.extension === "md" &&
					this.settings.dailyNoteIntegration &&
					this.settings.dailyNoteFolder
				) {
					this.handleFileCreate(file);
				}
			})
		);

		console.log("FreshRSS plugin loaded");
	}

	onunload() {
		console.log("FreshRSS plugin unloaded");
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		this.templateEngine = new TemplateEngine(this.settings.articleTemplate);
		this.client = null;
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.templateEngine = new TemplateEngine(this.settings.articleTemplate);
		this.client = null;
	}

	// ---- seen-state persistence (which stars have been pulled before) ----

	private async loadSeenState() {
		try {
			const adapter = this.app.vault.adapter;
			const path = `${this.manifest.dir}/seen-ids.json`;
			if (await adapter.exists(path)) {
				const raw = JSON.parse(await adapter.read(path));
				this.seen = { seenIds: raw.seenIds || {} };
			}
		} catch (error) {
			console.warn("FreshRSS plugin: could not load seen-ids.json, starting fresh");
			this.seen = { seenIds: {} };
		}
	}

	private async saveSeenState() {
		try {
			const adapter = this.app.vault.adapter;
			const path = `${this.manifest.dir}/seen-ids.json`;
			await adapter.write(path, JSON.stringify(this.seen));
		} catch (error) {
			console.error("FreshRSS plugin: could not save seen-ids.json", error);
		}
	}

	// --------------------------------------------------------------------

	private getClient(): FreshRSSClient {
		if (!this.client) {
			this.client = new FreshRSSClient(
				this.settings.freshrssUrl,
				this.settings.username,
				this.settings.password
			);
		}
		return this.client;
	}

	/** Shared connection test used by both the command palette and the settings button. */
	async testConnection(): Promise<string> {
		this.client = null; // always test with freshly typed credentials
		return this.getClient().testConnection();
	}

	/**
	 * Fetch articles for a filter. For "starred-new", also marks the fetched
	 * IDs as seen (so they won't show up as "new" again) and optionally
	 * removes the star from FreshRSS (unstar-after-pull).
	 */
	private async fetchArticles(filter: ArticleFilter): Promise<FreshRSSArticle[]> {
		const client = this.getClient();
		const limit = Math.min(this.settings.articleLimit, 1000);

		let articles: FreshRSSArticle[];

		switch (filter) {
			case "starred":
				articles = await client.getStarred(limit);
				break;
			case "starred-new": {
				const starred = await client.getStarred(limit);
				const before = { ...this.seen.seenIds };
				articles = starred.filter((a) => !(a.id in before));
				break;
			}
			case "starred-backlog": {
				const starred = await client.getStarred(limit);
				articles = starred.filter((a) => a.id in this.seen.seenIds);
				break;
			}
			case "unread":
				articles = await client.getUnread(limit);
				break;
			default:
				throw new Error(`Unknown filter: ${filter}`);
		}

		// Mark as seen whenever we pull (new or backlog), so the "new" set
		// tracks "starred since last successful pull".
		if (filter === "starred" || filter === "starred-new") {
			for (const a of articles) {
				if (!(a.id in this.seen.seenIds)) {
					this.seen.seenIds[a.id] = Date.now();
				}
			}
			await this.saveSeenState();
		}

		// Optional: consume the star once pulled
		if (
			this.settings.unstarAfterPull &&
			(filter === "starred" || filter === "starred-new") &&
			articles.length > 0
		) {
			for (const a of articles) {
				await client.removeStar(a.id);
			}
		}

		return articles;
	}

	private async insertArticles(editor: Editor, filter: ArticleFilter) {
		try {
			const articles = await this.fetchArticles(filter);
			const formatted = this.templateEngine.formatArticles(articles);
			editor.replaceSelection(formatted + "\n");
			new Notice(
				`Inserted ${articles.length} article(s) from FreshRSS (${filter})`
			);
		} catch (error) {
			const message = error?.message || "Unknown error";
			const errorMessage = `<!-- FreshRSS error: ${message} -->`;
			editor.replaceSelection(errorMessage + "\n");
			new Notice(`FreshRSS error: ${message}`, 5000);
		}
	}

	private async handleFileCreate(file: TFile) {
		const folderPath = this.settings.dailyNoteFolder;
		if (!folderPath) return;

		const normalizedFolder = folderPath.replace(/\/+$/, "");
		if (!file.path.startsWith(normalizedFolder + "/")) return;

		// Wait a moment for the file to be fully created (and Templates plugin to run)
		await new Promise((resolve) => setTimeout(resolve, 500));

		try {
			const content = await this.app.vault.read(file);
			const variables = this.templateEngine.findVariables(content);
			if (variables.length === 0) return;

			const newContent = await this.replaceVariablesInContent(content);
			if (newContent !== content) {
				await this.app.vault.modify(file, newContent);
				new Notice("Processed FreshRSS template variable(s)");
			}
		} catch (error) {
			console.error("FreshRSS file processing error:", error);
		}
	}

	/** Process a file for template variables (usable from Templater or other wrappers). */
	async processFile(file: TFile): Promise<void> {
		try {
			const content = await this.app.vault.read(file);
			const variables = this.templateEngine.findVariables(content);
			if (variables.length === 0) return;

			const newContent = await this.replaceVariablesInContent(content);
			if (newContent !== content) {
				await this.app.vault.modify(file, newContent);
				new Notice("Processed FreshRSS template variable(s)");
			}
		}catch (error) {
			console.error("FreshRSS file processing error:", error);
			new Notice(`FreshRSS error: ${error?.message || "Unknown error"}`, 5000);
		}
	}

	private async replaceVariablesInContent(content: string): Promise<string> {
		const variables = this.templateEngine.findVariables(content);
		if (variables.length === 0) return content;

		const sorted = [...variables].sort((a, b) => b.start - a.start);
		let result = content;

		for (const variable of sorted) {
			try {
				const articles = await this.fetchArticles(variable.type);
				const formatted = this.templateEngine.formatArticles(articles);
				result = result.slice(0, variable.start) + formatted + result.slice(variable.end);
			} catch (error) {
				const errorMessage = `<!-- FreshRSS error: ${error?.message || "Unknown error"} -->`;
				result = result.slice(0, variable.start) + errorMessage + result.slice(variable.end);
			}
		}

		return result;
	}
}
