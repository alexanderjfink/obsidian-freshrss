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

export default class FreshRSSPlugin extends Plugin {
	settings: FreshRSSPluginSettings;
	private client: FreshRSSClient | null = null;
	private templateEngine: TemplateEngine;

	async onload() {
		await this.loadSettings();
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
			id: "insert-starred-yesterday",
			name: "Insert articles starred yesterday",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred-yesterday");
			},
		});

		this.addCommand({
			id: "insert-starred-today",
			name: "Insert articles starred today",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred-today");
			},
		});

		this.addCommand({
			id: "insert-starred-week",
			name: "Insert articles starred in the last week",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred-week");
			},
		});

		this.addCommand({
			id: "insert-starred-month",
			name: "Insert articles starred in the last month",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred-month");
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
				const result = await this.getClient().testConnection();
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
		this.client = null; // force re-login with any changed credentials
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.templateEngine = new TemplateEngine(this.settings.articleTemplate);
		this.client = null; // force re-login with any changed credentials
	}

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

	private async fetchArticles(filter: ArticleFilter): Promise<FreshRSSArticle[]> {
		const client = this.getClient();
		const limit = Math.min(this.settings.articleLimit, 1000);

		switch (filter) {
			case "starred": {
				const starred = await client.getStarred(limit);
				return starred.sort((a, b) => b.starredAt - a.starredAt);
			}
			case "starred-today": {
				const all = await client.getStarred(limit);
				return this.templateEngine.filterStarredToday(all);
			}
			case "starred-yesterday": {
				// Pull extra headroom: stars older than yesterday are irrelevant,
				// but we need enough items to cover a busy day.
				const all = await client.getStarred(limit);
				return this.templateEngine.filterStarredYesterday(all);
			}
			case "starred-week": {
				const all = await client.getStarred(limit);
				return this.templateEngine.filterByStarDays(all, 7);
			}
			case "starred-month": {
				const all = await client.getStarred(limit);
				return this.templateEngine.filterByStarDays(all, 30);
			}
			case "unread": {
				return client.getReadingList(limit, { unreadOnly: true });
			}
			default:
				throw new Error(`Unknown filter: ${filter}`);
		}
	}

	private async insertArticles(editor: Editor, filter: ArticleFilter) {
		try {
			const articles = await this.fetchArticles(filter);
			const formatted = this.templateEngine.formatArticles(articles);
			editor.replaceSelection(formatted + "\n");
			new Notice(`Inserted ${articles.length} article(s) from FreshRSS`);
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

	/**
	 * Process a file's content for template variables (callable externally,
	 * e.g. from Templater or a hotkey command wrapper).
	 */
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
		} catch (error) {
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
