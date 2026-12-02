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
	LabelMapping,
} from "./settings";

interface SeenState {
	seenIds: Record<string, number>; // hex id -> epoch ms when first pulled
}

const LABEL_VAR_REGEX = /\{\{freshrss:label:([^}]+)\}\}/g;

function markerFor(label: string, kind: "start" | "end"): string {
	return `<!-- freshrss:label:${label}:${kind} -->`;
}

export default class FreshRSSPlugin extends Plugin {
	settings: FreshRSSPluginSettings;
	private client: FreshRSSClient | null = null;
	private templateEngine: TemplateEngine;
	private seen: SeenState = { seenIds: {} };
	availableLabels: string[] = [];
	private lastRefresh: Record<string, number> = {}; // notePath -> epoch ms
	private autoRefreshTimer: number | null = null;

	async onload() {
		await this.loadSettings();
		await this.loadSeenState();
		this.templateEngine = new TemplateEngine(this.settings.articleTemplate);

		this.addSettingTab(new FreshRSSSettingTab(this.app, this));

		// Fire-and-forget: populate label list for the settings dropdown
		this.loadAvailableLabels().catch(() => {});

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

		this.addCommand({
			id: "refresh-mapped-notes",
			name: "Refresh all label-mapped notes now",
			callback: async () => {
				const count = await this.refreshAllMappedNotes();
				new Notice(`Refreshed ${count} mapped note(s)`);
			},
		});

		// Periodic Notes integration (existing behaviour)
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

		// Label-notes: refresh mapped notes when opened
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (
					this.settings.refreshOnOpen &&
					file instanceof TFile &&
					file.extension === "md"
				) {
					this.refreshNoteIfMapped(file);
				}
			})
		);

		this.setupAutoRefresh();

		console.log("FreshRSS plugin loaded");
	}

	onunload() {
		if (this.autoRefreshTimer !== null) {
			window.clearInterval(this.autoRefreshTimer);
			this.autoRefreshTimer = null;
		}
		console.log("FreshRSS plugin unloaded");
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		// Merge nested defaults for users upgrading from older versions
		if (!Array.isArray(this.settings.labelMappings)) {
			this.settings.labelMappings = [];
		}
		this.templateEngine = new TemplateEngine(this.settings.articleTemplate);
		this.client = null;
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.templateEngine = new TemplateEngine(this.settings.articleTemplate);
		this.client = null;
	}

	// ---- seen-state persistence ----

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
		this.client = null;
		return this.getClient().testConnection();
	}

	/** Fetch the account's label names (for the settings dropdown). */
	async loadAvailableLabels(): Promise<void> {
		try {
			const all = await this.getClient().getLabels();
			this.availableLabels = all.map((l) =>
				l.type === "folder" ? `${l.name} (category)` : l.name
			);
		} catch (error) {
			console.warn("FreshRSS plugin: could not load labels", error);
			this.availableLabels = [];
		}
	}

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

		if (filter === "starred" || filter === "starred-new") {
			for (const a of articles) {
				if (!(a.id in this.seen.seenIds)) {
					this.seen.seenIds[a.id] = Date.now();
				}
			}
			await this.saveSeenState();
		}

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

	/** Fetch all articles for a given label (no seen-tracking: lists are idempotent rewrites). */
	private async fetchLabelArticles(label: string): Promise<FreshRSSArticle[]> {
		const client = this.getClient();
		const limit = Math.min(this.settings.articleLimit, 1000);
		return client.getLabeled(label, limit);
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

	// ---- label-mapped notes ----

	/** Find the mapping for a note path, if any. */
	private mappingFor(notePath: string): LabelMapping | undefined {
		return this.settings.labelMappings.find((m) => m.notePath === notePath);
	}

	/** Refresh a note on open, honouring the per-note cooldown. */
	private async refreshNoteIfMapped(file: TFile): Promise<void> {
		const mapping = this.mappingFor(file.path);
		if (!mapping) return;

		const now = Date.now();
		const cooldownMs = this.settings.openCooldownMinutes * 60 * 1000;
		if ((this.lastRefresh[file.path] || 0) + cooldownMs > now) return;
		this.lastRefresh[file.path] = now;

		await this.refreshMappedNote(mapping);
	}

	/**
	 * Rewrite the marked section of the mapped note with the current label
	 * contents. Creates the note (with markers) if it does not exist yet.
	 */
	private async refreshMappedNote(mapping: LabelMapping): Promise<boolean> {
		const { label, notePath } = mapping;

		try {
			const articles = await this.fetchLabelArticles(label);
			const list = this.templateEngine.formatArticles(articles);

			const startMarker = markerFor(label, "start");
			const endMarker = markerFor(label, "end");
			const section = `${startMarker}\n${list}\n${endMarker}`;

			// Create note if missing
			const existing = this.app.vault.getAbstractFileByPath(notePath);
			if (!(existing instanceof TFile)) {
				await this.app.vault.create(notePath, `# ${label}\n\n${section}\n`);
				return true;
			}

			await this.app.vault.process(existing, (content) => {
				const startIdx = content.indexOf(startMarker);
				const endIdx = content.indexOf(endMarker);

				if (startIdx === -1 && endIdx === -1) {
					// No markers yet: append a fresh section
					return content.trimEnd() + `\n\n${section}\n`;
				}

				const prefix = startIdx === -1 ? content : content.slice(0, startIdx);
				const suffix = content.slice(endIdx === -1 ? content.length : endIdx + endMarker.length);
				return `${prefix}${startMarker}\n${list}\n${endMarker}${suffix}`;
			});

			return true;
		} catch (error) {
			console.error(`FreshRSS plugin: failed to refresh ${notePath} (${label})`, error);
			return false;
		}
	}

	/** Refresh every mapped note (timer + manual command). */
	private async refreshAllMappedNotes(): Promise<number> {
		let count = 0;
		for (const mapping of this.settings.labelMappings) {
			const ok = await this.refreshMappedNote(mapping);
			if (ok) count++;
		}
		return count;
	}

	setupAutoRefresh(): void {
		if (this.autoRefreshTimer !== null) {
			window.clearInterval(this.autoRefreshTimer);
			this.autoRefreshTimer = null;
		}
		const minutes = this.settings.autoRefreshIntervalMinutes;
		if (minutes > 0) {
			this.autoRefreshTimer = window.setInterval(
				() => this.refreshAllMappedNotes(),
				minutes * 60 * 1000
			);
		}
	}

	// ---- template variable processing (daily notes + label variables) ----

	private async handleFileCreate(file: TFile) {
		const folderPath = this.settings.dailyNoteFolder;
		if (!folderPath) return;

		const normalizedFolder = folderPath.replace(/\/+$/, "");
		if (!file.path.startsWith(normalizedFolder + "/")) return;

		await new Promise((resolve) => setTimeout(resolve, 500));

		try {
			const content = await this.app.vault.read(file);
			const hasStandard = this.templateEngine.findVariables(content).length > 0;
			const hasLabel = content.includes("{{freshrss:label:");

			if (!hasStandard && !hasLabel) return;

			const newContent = await this.replaceVariablesInContent(content);
			if (newContent !== content) {
				await this.app.vault.modify(file, newContent);
				new Notice("Processed FreshRSS template variable(s)");
			}
		} catch (error) {
			console.error("FreshRSS file processing error:", error);
		}
	}

	async processFile(file: TFile): Promise<void> {
		try {
			const content = await this.app.vault.read(file);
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
		// 1. Standard filters
		const variables = this.templateEngine.findVariables(content);
		let result = content;

		const sorted = [...variables].sort((a, b) => b.start - a.start);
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

		// 2. Label variables {{freshrss:label:<Name>}}
		const labelMatches: { start: number; end: number; label: string }[] = [];
		const regex = new RegExp(LABEL_VAR_REGEX.source, "g");
		let match: RegExpExecArray | null;
		while ((match = regex.exec(result)) !== null) {
			labelMatches.push({
				start: match.index,
				end: match.index + match[0].length,
				label: match[1],
			});
		}
		for (const lm of labelMatches.sort((a, b) => b.start - a.start)) {
			try {
				const articles = await this.fetchLabelArticles(lm.label);
				const formatted = this.templateEngine.formatArticles(articles);
				result = result.slice(0, lm.start) + formatted + result.slice(lm.end);
			} catch (error) {
				const errorMessage = `<!-- FreshRSS error: ${error?.message || "Unknown error"} -->`;
				result = result.slice(0, lm.start) + errorMessage + result.slice(lm.end);
			}
		}

		return result;
	}
}
