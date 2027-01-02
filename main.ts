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

const LABEL_VAR_REGEX = /\{\{freshrss:label:([^}]+)\}\}/g;

/**
 * Compact managed-list markers, using Obsidian's %% comment syntax
 * (invisible in reading view and exports, tidy in edit mode):
 *
 *   %% freshrss:list:<Label> %%
 *   - [article](url)
 *   %% freshrss:list %%
 *
 * The opening marker names the label and anchors the section; the bare
 * closing marker ends it. Older formats are migrated automatically:
 *   {{freshrss:list:<Label>}}              (initial placeholder)
 *   <!-- freshrss:list:<Label> --> ... <!-- freshrss:label:<Label>:end -->  (v1.4.0)
 */
const LIST_OPEN_PREFIX = "%% freshrss:list:";
const LIST_OPEN_SUFFIX = " %%";
const LIST_CLOSE = "%% freshrss:list %%";

function listOpen(label: string): string {
	return `${LIST_OPEN_PREFIX}${label}${LIST_OPEN_SUFFIX}`;
}

/** Prefixes/lengths for the legacy v1.4.0 HTML-comment format, for migration. */
const LEGACY_ANCHOR_PREFIX = "<!-- freshrss:list:";

export default class FreshRSSPlugin extends Plugin {
	settings: FreshRSSPluginSettings;
	private client: FreshRSSClient | null = null;
	private templateEngine: TemplateEngine;
	availableLabels: string[] = [];
	private lastRefresh: Record<string, number> = {}; // notePath -> epoch ms
	private autoRefreshTimer: number | null = null;
	private labelListCache: Map<string, string> = new Map();
	private processing = new Set<string>(); // paths with a fetch/expand in flight

	async onload() {
		await this.loadSettings();
		await this.migrateLegacySeenState();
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
			name: "Insert starred backlog (since last pull)",
			editorCallback: (editor: Editor, view: MarkdownView) => {
				this.insertArticles(editor, "starred-backlog");
			},
		});

		this.addCommand({
			id: "reset-seen-ledger",
			name: "Reset pulled-stars ledger (re-allow starred articles)",
			callback: async () => {
				const count = Object.keys(this.settings.seenIds).length;
				this.settings.seenIds = {};
				await this.persistLedger();
				new Notice(
					`Cleared ${count} pulled-stars ledger entry(ies). Starred articles can be pulled again.`
				);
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

		this.addCommand({
			id: "expand-template-variables",
			name: "Expand FreshRSS template variables in this note",
			checkCallback: (checking: boolean) => {
				const file = this.app.workspace.getActiveFile();
				if (!file || file.extension !== "md") return false;
				if (checking) return true;
				this.expandTemplatesInOpenedFile(file).then(() => {
					new Notice("Template variable expansion complete");
				});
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

		// Label-notes: refresh mapped notes when opened; also expand any
		// unprocessed {{freshrss:...}} template variables (covers templates
		// inserted into EXISTING notes, which vault.on("create") never sees).
		this.registerEvent(
			this.app.workspace.on("file-open", (file) => {
				if (!(file instanceof TFile) || file.extension !== "md") return;

				if (this.settings.refreshOnOpen) {
					this.refreshNoteIfMapped(file);
				}
				this.expandTemplatesInOpenedFile(file);
			})
		);

		// Template inserted into an EXISTING note (Core Templates, Templater,
		// paste): fires 'modify', not 'create' or 'file-open'. Debounced.
		this.registerEvent(
			this.app.vault.on("modify", (file) => {
				if (file instanceof TFile && file.extension === "md") {
					this.scheduleExpandOnModify(file);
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
		for (const timer of this.modifyDebounceTimers.values()) {
			window.clearTimeout(timer);
		}
		this.modifyDebounceTimers.clear();
		console.log("FreshRSS plugin unloaded");
	}

	async loadSettings() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		// Merge nested defaults for users upgrading from older versions
		if (!Array.isArray(this.settings.labelMappings)) {
			this.settings.labelMappings = [];
		}
		if (!Array.isArray(this.settings.excludedFolders)) {
			this.settings.excludedFolders = [];
		}
		if (
			!this.settings.seenIds ||
			typeof this.settings.seenIds !== "object" ||
			Array.isArray(this.settings.seenIds)
		) {
			this.settings.seenIds = {};
		} else {
			// Copy so mutating the ledger never touches DEFAULT_SETTINGS
			this.settings.seenIds = { ...this.settings.seenIds };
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
	//
	// The ledger of pulled starred article IDs now lives inside the plugin's
	// regular data.json (settings.seenIds), which Obsidian loads/saves
	// reliably on every platform. Older versions wrote a separate
	// <plugin dir>/seen-ids.json; migrate it once on load so an existing
	// backlog is not lost (which used to make every pull look "new" again).

	private async migrateLegacySeenState() {
		const dir = this.manifest.dir;
		if (!dir) return;
		const adapter = this.app.vault.adapter;
		const path = `${dir}/seen-ids.json`;
		try {
			if (!(await adapter.exists(path))) return;
			const raw = JSON.parse(await adapter.read(path));
			const legacy = raw?.seenIds;
			if (legacy && typeof legacy === "object" && !Array.isArray(legacy)) {
				let changed = false;
				for (const [id, ts] of Object.entries(legacy)) {
					if (!(id in this.settings.seenIds)) {
						this.settings.seenIds[id] =
							typeof ts === "number" ? ts : Date.now();
						changed = true;
					}
				}
				if (changed) await this.persistLedger();
			}
			// Migration is complete; remove the old file so it cannot be
			// read again after future ledger changes.
			await adapter.remove(path);
		} catch (error) {
			console.warn(
				"FreshRSS plugin: could not migrate legacy seen-ids.json",
				error
			);
		}
	}

	private async persistLedger() {
		try {
			await this.saveData(this.settings);
		} catch (error) {
			console.error("FreshRSS plugin: could not save seen ledger", error);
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

	/**
	 * Fetch articles for a filter against a snapshot of the seen ledger.
	 * Read-only: commands preview without side effects, and the template
	 * pipeline commits ledger updates once after formatting *all* variables
	 * in the note. "starred-new" and "starred-backlog" both return the
	 * backlog of starred articles not yet pulled since the last pull.
	 */
	private async fetchArticles(
		filter: ArticleFilter,
		snapshot: Record<string, number> = this.settings.seenIds
	): Promise<FreshRSSArticle[]> {
		const client = this.getClient();
		const limit = Math.min(this.settings.articleLimit, 1000);

		// The starred stream is ordered by FreshRSS crawl time, not by when
		// an article was starred. Newly starred older articles can therefore
		// sit deep in the stream, past the article-limit window. Scan the
		// whole starred stream (up to 1000) before filtering to unseen, then
		// cap the returned list at articleLimit.
		const scanLimit = Math.max(limit, 1000);

		switch (filter) {
			case "starred":
				return await client.getStarred(limit);
			case "starred-new":
			case "starred-backlog": {
				const starred = await client.getStarred(scanLimit);
				return starred
					.filter((a) => !(a.id in snapshot))
					.slice(0, limit);
			}
			case "unread":
				return await client.getUnread(limit);
			default:
				throw new Error(`Unknown filter: ${filter}`);
		}
	}

	/** Record pulled articles in the ledger and optionally remove their stars. */
	private async commitPulls(articles: FreshRSSArticle[]): Promise<void> {
		let changed = false;
		for (const a of articles) {
			if (!(a.id in this.settings.seenIds)) {
				this.settings.seenIds[a.id] = Date.now();
				changed = true;
			}
		}
		if (changed) {
			await this.persistLedger();
		}
		if (this.settings.unstarAfterPull && articles.length > 0) {
			const client = this.getClient();
			for (const a of articles) {
				await client.removeStar(a.id);
			}
		}
	}

	/** Fetch all articles for a given label (no seen-tracking: lists are idempotent rewrites). */
	private async fetchLabelArticles(label: string): Promise<FreshRSSArticle[]> {
		const client = this.getClient();
		const limit = Math.min(this.settings.articleLimit, 1000);
		return client.getLabeled(label, limit);
	}
	private async insertArticles(editor: Editor, filter: ArticleFilter) {
		try {
			// Commands are read-only previews: do NOT consume the ledger or
			// unstar, so manual testing never starves the daily-note pipeline.
			const articles = await this.fetchArticles(filter);
			const emptyMsg =
				filter === "starred-new" || filter === "starred-backlog"
					? "*Nothing new starred since the last pull.*"
					: "*No articles found.*";
			const formatted = this.templateEngine.formatArticles(articles, emptyMsg);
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
		if (this.isProtectedNote(file)) return;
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
				content.includes("{{freshrss:list:") ||
				content.includes(LIST_OPEN_PREFIX) ||
				content.includes(LEGACY_ANCHOR_PREFIX) ||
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
	 * Refresh one note's managed label sections. Handles the stages:
	 *   1. New placeholder {{freshrss:list:<Label>}} — convert to open/close markers
	 *   2. Legacy v1.4.0 HTML-comment format — migrate to compact form
	 *   3. Compact open/close markers — rewrite the section between them
	 */
	private async refreshNoteLabelSections(
		file: TFile,
		labels: string[]
	): Promise<number> {
		let updated = 0;

		// First pass (structure): resolve placeholders, migrate legacy, ensure pairs.
		await this.app.vault.process(file, (content) => {
			let result = content;

			for (const label of labels) {
				const placeholder = `{{freshrss:list:${label}}}`;
				const open = listOpen(label);
				const close = LIST_CLOSE;
				// Legacy v1.4.0 scaffolding
				const legacyAnchor = `<!-- freshrss:list:${label} -->`;
				const legacyStart = `<!-- freshrss:label:${label}:start -->`;
				const legacyEnd = `<!-- freshrss:label:${label}:end -->`;

				if (result.includes(placeholder)) {
					// Stage 1: placeholder becomes the compact marker pair
					result = result.replace(placeholder, `${open}\n${close}`);
					updated++;
				} else if (
					result.includes(legacyAnchor) &&
					result.includes(legacyEnd)
				) {
					// Stage 2: migrate v1.4.0 layout to compact form.
					// <legacyAnchor>\n<legacyStart>\n ... \n<legacyEnd> -> open\n...\nclose
					const startIdx = result.indexOf(legacyStart);
					const endIdx = result.indexOf(legacyEnd);
					if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
						const inner = result.slice(
							startIdx + legacyStart.length,
							endIdx
						);
						const sect = `${open}${inner}${close}`;
						const from = result.indexOf(legacyAnchor);
						const to = endIdx + legacyEnd.length;
						result = result.slice(0, from) + sect + result.slice(to);
					} else {
						// Degenerate: just swap the pieces we can find
						result = result.replace(legacyAnchor, open);
						result = result.replace(legacyStart + "\n", "");
						result = result.replace("\n" + legacyEnd, close);
					}
					updated++;
				} else if (result.includes(open)) {
					// Stage 3: compact form present — validate the closer exists
					if (!result.includes(close)) {
						result = result.replace(open, `${open}\n${close}`);
					}
					updated++;
				} else if (result.includes(`{{freshrss:label:${label}}}`)) {
					// Inline label variable used as anchor: convert too
					result = result.replace(
						`{{freshrss:label:${label}}}`,
						`${open}\n${close}`
					);
					updated++;
				}
			}

			return result;
		});

		if (updated === 0) return 0;

		// Second pass (content): fill each open/close pair with fresh content.
		await this.app.vault.process(file, (content) => {
			let result = content;
			for (const label of labels) {
				const open = listOpen(label);
				const close = LIST_CLOSE;

				const openIdx = result.indexOf(open);
				if (openIdx === -1) continue;
				const closeIdx = result.indexOf(close, openIdx + open.length);
				if (closeIdx === -1) continue;

				const list = this.labelListCache.get(label) ?? "";
				if (!list) continue;

				const prefix = result.slice(0, openIdx + open.length);
				const suffix = result.slice(closeIdx);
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

		// From explicit placeholders/anchors/markers in the note itself
		const addMatches = (regex: RegExp) => {
			const re = new RegExp(regex.source, "g");
			let m: RegExpExecArray | null;
			while ((m = re.exec(content)) !== null) {
				labels.add(m[1].trim());
			}
		};
		addMatches(/\{\{freshrss:list:([^}]+)\}\}/g);
		// Compact form: %% freshrss:list:<Label> %%
		addMatches(/%%\s*freshrss:list:([^%]+?)\s*%%/g);
		// Legacy v1.4.0 HTML-comment anchor
		addMatches(/<!--\s*freshrss:list:([^>]*?)\s*-->/g);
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

	/**
	 * Should this note be left completely alone by automatic processing?
	 * True for notes in the core Templates folder, or any excluded folder
	 * the user has configured. Guards the case where a template containing
	 * {{freshrss:*}} variables gets expanded in the template itself when opened.
	 */
	private isProtectedNote(file: TFile): boolean {
		const path = file.path;

		const protectedFolders: string[] = [];

		// Core Templates plugin folder
		const templatesPlugin = (this.app as any).internalPlugins?.plugins?.templates;
		const templatesFolder = templatesPlugin?.instance?.options?.folder;
		if (typeof templatesFolder === "string" && templatesFolder.trim() !== "") {
			protectedFolders.push(templatesFolder.trim());
		}
		// Core Templates defaults to a root "Templates" folder; protect it
		// even when the plugin has not been configured explicitly.
		protectedFolders.push("Templates", "templates");

		// Templater template folder, if the plugin is installed
		const templaterFolder = (this.app as any).plugins?.plugins?.[
			"templater-obsidian"
		]?.settings?.templates_folder;
		if (
			typeof templaterFolder === "string" &&
			templaterFolder.trim() !== ""
		) {
			protectedFolders.push(templaterFolder.trim());
		}

		// Core Daily Notes template file, if configured
		const dailyTemplate = (this.app as any).internalPlugins?.plugins?.[
			"daily-notes"
		]?.instance?.options?.template;
		if (typeof dailyTemplate === "string" && dailyTemplate.trim() !== "") {
			const normalized = dailyTemplate.trim().replace(/^\/+/, "");
			if (path === normalized || path === `${normalized}.md`) return true;
		}

		// User-configured exclusions
		protectedFolders.push(...(this.settings.excludedFolders || []));

		for (const folder of protectedFolders) {
			const normalized = (folder || "").trim().replace(/^\/+|\/+$/g, "");
			if (!normalized) continue;
			if (path === normalized || path.startsWith(normalized + "/")) return true;
		}
		return false;
	}

	/**
	 * Expand any unprocessed {{freshrss:...}} template variables in a note
	 * that was just opened. Covers templates inserted into existing notes
	 * (Core Templates "Insert template", Templater, or pasting), which the
	 * vault.on("create") path never sees.
	 */
	private async expandTemplatesInOpenedFile(file: TFile): Promise<void> {
		if (this.isProtectedNote(file)) return;
		// If any handler is working on this note, stand down entirely.
		if (this.processing.has(file.path)) return;
		this.processing.add(file.path);
		try {
			const content = await this.app.vault.read(file);
			const hasStandard = this.templateEngine.findVariables(content).length > 0;
			const hasLabel = content.includes("{{freshrss:label:");
			const hasList = content.includes("{{freshrss:list:");
			if (!hasStandard && !hasLabel && !hasList) return;

			const newContent = await this.replaceVariablesInContent(content);
			if (newContent !== content) {
				await this.app.vault.modify(file, newContent);
				new Notice("Expanded FreshRSS template variable(s)");
			}
		} catch (error) {
			console.error("FreshRSS template expansion error:", error);
		} finally {
			this.processing.delete(file.path);
		}
	}

	/**
	 * Debounced expansion on note modification. This is the path that
	 * actually matches "I inserted a template into my note": template
	 * insertion (Core Templates, Templater, paste) modifies an EXISTING
	 * note, which fires neither 'create' nor 'file-open'. Debounce lets the
	 * editor settle; idempotence comes free because after expansion no raw
	 * {{freshrss:...}} variables remain, so our own writes re-trigger nothing.
	 */
	private modifyDebounceTimers: Map<string, number> = new Map();

	private scheduleExpandOnModify(file: TFile): void {
		if (this.isProtectedNote(file)) return;
		const path = file.path;

		const existing = this.modifyDebounceTimers.get(path);
		if (existing !== undefined) {
			window.clearTimeout(existing);
		}

		const timer = window.setTimeout(async () => {
			this.modifyDebounceTimers.delete(path);
			if (this.processing.has(path)) return; // another handler owns it

			// Only act if raw variables are actually present
			try {
				const content = await this.app.vault.read(file);
				const hasRaw =
					this.templateEngine.findVariables(content).length > 0 ||
					content.includes("{{freshrss:label:") ||
					content.includes("{{freshrss:list:");
				if (!hasRaw) return;
			} catch {
				return;
			}

			this.processing.add(path);
			try {
				const content = await this.app.vault.read(file);
				const newContent = await this.replaceVariablesInContent(content);
				if (newContent !== content) {
					await this.app.vault.modify(file, newContent);
					new Notice("Expanded FreshRSS template variable(s)");
				}
			} catch (error) {
				console.error("FreshRSS template expansion error:", error);
			} finally {
				this.processing.delete(path);
			}
		}, 1200);

		this.modifyDebounceTimers.set(path, timer);
	}

	private async handleFileCreate(file: TFile) {
		// Single-owner rule: only the create handler processes brand-new notes.
		if (this.isProtectedNote(file)) return;
		if (this.processing.has(file.path)) return;
		this.processing.add(file.path);
		try {
			const folderPath = this.settings.dailyNoteFolder;
			if (!folderPath) return;

			const normalizedFolder = folderPath.replace(/\/+$/, "");
			if (!file.path.startsWith(normalizedFolder + "/")) return;

			await new Promise((resolve) => setTimeout(resolve, 500));

			const content = await this.app.vault.read(file);
			const hasStandard = this.templateEngine.findVariables(content).length > 0;
			const hasLabel = content.includes("{{freshrss:label:");
			const hasList = content.includes("{{freshrss:list:");

			if (!hasStandard && !hasLabel && !hasList) return;

			const newContent = await this.replaceVariablesInContent(content);
			if (newContent !== content) {
				await this.app.vault.modify(file, newContent);
				new Notice("Processed FreshRSS template variable(s)");
			}
		} catch (error) {
			console.error("FreshRSS file processing error:", error);
		} finally {
			this.processing.delete(file.path);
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
		// 1. Standard filters. Freeze the ledger for the whole note, then
		// commit once after every variable has been formatted.
		const snapshot = { ...this.settings.seenIds };
		const pulled: Map<string, FreshRSSArticle> = new Map();
		const variables = this.templateEngine.findVariables(content);
		let result = content;

		// Later offsets first so earlier replacements do not shift indices.
		for (const variable of [...variables].sort((a, b) => b.start - a.start)) {
			try {
				const articles = await this.fetchArticles(variable.type, snapshot);
				if (
					variable.type === "starred-new" ||
					variable.type === "starred-backlog"
				) {
					for (const a of articles) pulled.set(a.id, a);
				}
				let emptyMsg = "*No articles found.*";
				if (
					articles.length === 0 &&
					(variable.type === "starred-new" ||
						variable.type === "starred-backlog")
				) {
					// Distinguish "nothing starred" from "consumed by an earlier pull"
					const client = this.getClient();
					const totalStarred = (await client.getStarred(1000)).length;
					emptyMsg =
						totalStarred > 0
							? `*Nothing new — ${totalStarred} starred article(s) were already pulled earlier.*`
							: "*Nothing new starred since the last pull.*";
				}
				const formatted = this.templateEngine.formatArticles(articles, emptyMsg);
				result = result.slice(0, variable.start) + formatted + result.slice(variable.end);
			} catch (error) {
				const errorMessage = `<!-- FreshRSS error: ${error?.message || "Unknown error"} -->`;
				result = result.slice(0, variable.start) + errorMessage + result.slice(variable.end);
			}
		}
		await this.commitPulls([...pulled.values()]);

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
