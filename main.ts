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

/**
 * Persistent placeholder anchoring a managed label list inside a note.
 * Visible form (what the user types):  {{freshrss:list:AI-Ethics}}
 * After the first refresh it becomes an invisible anchor comment:
 *                                        <!-- freshrss:list:AI-Ethics -->
 * Both forms are recognised everywhere; the comment form keeps the
 * rendered list clean in reading view while still being movable/editable.
 */
const LIST_PLACEHOLDER_REGEX = /\{\{freshrss:list:([^}]+)\}\}/g;
const LIST_ANCHOR_REGEX = /<!--\s*freshrss:list:([^>]*?)\s*-->/g;

function listAnchor(label: string): string {
	return `<!-- freshrss:list:${label} -->`;
}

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
	private labelListCache: Map<string, string> = new Map();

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

		this.addCommand({
			id: "refresh-current-note",
			name: "Refresh label lists in this note now",
			checkCallback: (checking: boolean) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (checking) return true;
				this.manualRefresh(file);
				return true;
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

	/** Manual refresh: bypasses the on-open cooldown entirely. */
	private async manualRefresh(file: TFile): Promise<void> {
		try {
			const mapping = this.mappingFor(file.path);
			if (mapping) {
				await this.refreshMappedNote(mapping);
			}
			const count = await this.refreshCurrentNoteLabels(file);
			this.lastRefresh[file.path] = Date.now();
			new Notice(
				count > 0 || mapping
					? `Refreshed ${count || 1} label list(s)`
					: "No FreshRSS label lists found in this note"
			);
		} catch (error) {
			new Notice(`FreshRSS error: ${error?.message || "Unknown error"}`, 5000);
		}
	}

	/** Refresh a note on open, honouring the per-note cooldown. */
	private async refreshNoteIfMapped(file: TFile): Promise<void> {
		const mapping = this.mappingFor(file.path);
		const hasPlaceholderOrAnchor = await this.noteHasManagedLists(file);
		if (!mapping && !hasPlaceholderOrAnchor) return;

		const now = Date.now();
		const cooldownMs = this.settings.openCooldownMinutes * 60 * 1000;
		if ((this.lastRefresh[file.path] || 0) + cooldownMs > now) return;
		this.lastRefresh[file.path] = now;

		if (mapping) {
			await this.refreshMappedNote(mapping);
		}
		if (hasPlaceholderOrAnchor) {
			await this.refreshCurrentNoteLabels(file);
		}
	}

	/** Does the note contain placeholders, anchors, or map to any label? */
	private async noteHasManagedLists(file: TFile): Promise<boolean> {
		try {
			const content = await this.app.vault.read(file);
			return (
				LIST_PLACEHOLDER_REGEX.test(content) ||
				LIST_ANCHOR_REGEX.test(content) ||
				this.templateEngine.findVariables(content).some(
					(v) => (v as unknown as { type: string }).type === "label"
				) ||
				content.includes("{{freshrss:label:")
			);
		} catch {
			return false;
		}
	}

	/**
	 * Refresh every managed label section in an existing note — driven by
	 * mappings for this note plus any {{freshrss:list:...}} placeholders or
	 * anchors already present in the content. This is what the manual
	 * "Refresh this note" command runs.
	 */
	async refreshCurrentNoteLabels(file: TFile): Promise<number> {
		const content = await this.app.vault.read(file);
		const labels = await this.labelsInNote(file, content);
		if (labels.length === 0) return 0;

		await this.primeLabelListCache(labels);
		return await this.refreshNoteLabelSections(file, labels);
	}

	/**
	 * Legacy path: refresh a mapped note (from settings mappings). Now
	 * delegates to the section-based refresh so placeholders and markers
	 * both work. Creates the note with a default placeholder if missing.
	 */
	private async refreshMappedNote(mapping: LabelMapping): Promise<boolean> {
		const { label, notePath } = mapping;

		try {
			const existing = this.app.vault.getAbstractFileByPath(notePath);
			if (!(existing instanceof TFile)) {
				await this.app.vault.create(
					notePath,
					`# ${label}\n\n{{freshrss:list:${label}}}\n`
				);
				// Immediately fill it
				const created = this.app.vault.getAbstractFileByPath(notePath);
				if (created instanceof TFile) {
					await this.refreshCurrentNoteLabels(created);
				}
				return true;
			}

			await this.primeLabelListCache([label]);
			const updated = await this.refreshNoteLabelSections(existing, [label]);
			return updated > 0;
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

	/**
	 * Refresh one note's managed label sections. Handles three stages:
	 *   1. Placeholder {{freshrss:list:<Label>}} — convert to anchor + section
	 *   2. Anchor comment with existing markers — rewrite between markers
	 *   3. Anchor comment, markers missing — insert section right after anchor
	 */
	private async refreshNoteLabelSections(
		file: TFile,
		labels: string[]
	): Promise<number> {
		let updated = 0;

		await this.app.vault.process(file, (content) => {
			let result = content;

			for (const label of labels) {
				const placeholder = `{{freshrss:list:${label}}}`;
				const anchor = listAnchor(label);
				const startMarker = markerFor(label, "start");
				const endMarker = markerFor(label, "end");

				const hasPlaceholder = result.includes(placeholder);
				const hasAnchor = result.includes(anchor);
				// {{freshrss:label:<Label>}} inline variables count too: they
				// become anchors + sections on refresh.
				const labelVar = `{{freshrss:label:${label}}}`;
				const hasLabelVar = result.includes(labelVar);

				if (hasPlaceholder || hasLabelVar) {
					// Stage 1: replace first occurrence of the placeholder (or
					// label variable) with anchor + markers; list filled async.
					const target = hasPlaceholder ? placeholder : labelVar;
					result = result.replace(target, `${anchor}\n${startMarker}\n${endMarker}`);
					updated++;
				} else if (hasAnchor) {
					// Stage 2/3: ensure a filled section exists after the anchor.
					if (!result.includes(`${anchor}\n${startMarker}`)) {
						// Markers were removed or never existed: insert fresh ones
						result = result.replace(
							anchor,
							`${anchor}\n${startMarker}\n${endMarker}`
						);
					}
					updated++;
				}
			}

			return result;
		});

		if (updated === 0) return 0;

		// Second pass: fill every start/end marker pair with fresh content.
		await this.app.vault.process(file, (content) => {
			let result = content;
			for (const label of labels) {
				const startMarker = markerFor(label, "start");
				const endMarker = markerFor(label, "end");

				const startIdx = result.indexOf(startMarker);
				const endIdx = result.indexOf(endMarker);
				if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) continue;

				// Cache the formatted list to avoid duplicate fetches per label
				// (fetched below, outside vault.process to keep it synchronous).
				const list = this.labelListCache.get(label) ?? "";
				if (!list) continue;

				const prefix = result.slice(0, startIdx + startMarker.length);
				const suffix = result.slice(endIdx);
				result = `${prefix}\n${list}\n${suffix}`;
			}
			return result;
		});

		return updated;
	}

	/** Fill the list cache for the given labels (one fetch per label). */
	private async primeLabelListCache(labels: string[]): Promise<void> {
		this.labelListCache = new Map();
		for (const label of labels) {
			try {
				const articles = await this.fetchLabelArticles(label);
				this.labelListCache.set(
					label,
					this.templateEngine.formatArticles(articles)
				);
			} catch (error) {
				console.error(`FreshRSS plugin: failed to fetch label '${label}'`, error);
				this.labelListCache.set(label, "");
			}
		}
	}

	/** Labels managed inside a note: from mappings for that path, plus any placeholders present. */
	private async labelsInNote(file: TFile, content: string): Promise<string[]> {
		const labels = new Set<string>();

		// From mappings
		for (const m of this.settings.labelMappings) {
			if (m.notePath === file.path) labels.add(m.label);
		}

		// From explicit placeholders/anchors in the note itself
		const addMatches = (regex: RegExp) => {
			const re = new RegExp(regex.source, "g");
			let m: RegExpExecArray | null;
			while ((m = re.exec(content)) !== null) {
				labels.add(m[1].trim());
			}
		};
		addMatches(LIST_PLACEHOLDER_REGEX);
		addMatches(LIST_ANCHOR_REGEX);
		addMatches(LABEL_VAR_REGEX);

		return [...labels];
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
