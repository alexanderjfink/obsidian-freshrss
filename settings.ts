import { App, PluginSettingTab, Setting, Notice } from "obsidian";
import FreshRSSPlugin from "./main";
import { NotePathSuggest } from "./suggest";

export interface LabelMapping {
	label: string;
	notePath: string;
}

export interface FreshRSSPluginSettings {
	freshrssUrl: string;
	username: string;
	password: string;
	articleLimit: number;
	articleTemplate: string;
	dailyNoteIntegration: boolean;
	dailyNoteFolder: string;
	unstarAfterPull: boolean;
	includeExcerpt: boolean;
	labelMappings: LabelMapping[];
	refreshOnOpen: boolean;
	openCooldownMinutes: number;
	autoRefreshIntervalMinutes: number; // 0 = off
	excludedFolders: string[]; // never expand variables / manage lists in these
	seenIds: Record<string, number>; // ledger of pulled starred article IDs
}

export const DEFAULT_SETTINGS: FreshRSSPluginSettings = {
	freshrssUrl: "",
	username: "",
	password: "",
	articleLimit: 50,
	articleTemplate: "- [{{title}}]({{url}})",
	dailyNoteIntegration: false,
	dailyNoteFolder: "",
	unstarAfterPull: false,
	includeExcerpt: false,
	labelMappings: [],
	refreshOnOpen: true,
	openCooldownMinutes: 5,
	autoRefreshIntervalMinutes: 0,
	excludedFolders: [],
	seenIds: {},
};

export class FreshRSSSettingTab extends PluginSettingTab {
	plugin: FreshRSSPlugin;

	constructor(app: App, plugin: FreshRSSPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl("h2", { text: "FreshRSS Plugin Settings" });

		new Setting(containerEl)
			.setName("FreshRSS URL")
			.setDesc(
				"Base URL of your FreshRSS instance (e.g., https://freshrss.example.com)"
			)
			.addText((text) =>
				text
					.setPlaceholder("https://freshrss.example.com")
					.setValue(this.plugin.settings.freshrssUrl)
					.onChange(async (value) => {
						this.plugin.settings.freshrssUrl = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Username")
			.setDesc("Your FreshRSS username")
			.addText((text) =>
				text
					.setPlaceholder("username")
					.setValue(this.plugin.settings.username)
					.onChange(async (value) => {
						this.plugin.settings.username = value;
						await this.plugin.saveSettings();
					})
			);

		const passwordSetting = new Setting(containerEl)
			.setName("API password")
			.setDesc(
				"The API password from Settings -> API in FreshRSS (not your web login password)"
			)
			.addText((text) => {
				text.inputEl.type = "password";
				text
					.setPlaceholder("API password")
					.setValue(this.plugin.settings.password)
					.onChange(async (value) => {
						this.plugin.settings.password = value;
						await this.plugin.saveSettings();
					});
			});

		const statusEl = containerEl.createEl("p", {
			text: "",
			attr: { style: "min-height: 1.2em; margin: 0.5em 0;" },
		});

		passwordSetting.addExtraButton((button) => {
			button
				.setIcon("sync-small")
				.setTooltip("Test connection")
				.onClick(async () => {
					button.setDisabled(true);
					statusEl.setText("Testing connection…");
					try {
						const result = await this.plugin.testConnection();
						statusEl.setText(result);
					} catch (error) {
						statusEl.setText(`✗ ${error?.message || "Unknown error"}`);
					} finally {
						button.setDisabled(false);
					}
				});
		});

		new Setting(containerEl)
			.setName("Article limit")
			.setDesc("Maximum number of starred articles to list (max 1000); the starred stream is scanned up to 1000 articles before filtering")
			.addSlider((slider) =>
				slider
					.setLimits(1, 1000, 5)
					.setValue(this.plugin.settings.articleLimit)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.articleLimit = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Article template")
			.setDesc(
				"Template for each article. Variables: {{title}}, {{url}}, {{feedTitle}}, {{publishedDate}}, {{crawledDate}}, {{excerpt}}"
			)
			.addTextArea((text) =>
				text
					.setPlaceholder("- [{{title}}]({{url}})")
					.setValue(this.plugin.settings.articleTemplate)
					.onChange(async (value) => {
						this.plugin.settings.articleTemplate = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Unstar after pull")
			.setDesc(
				"After pulling starred articles, remove the star from FreshRSS — the star becomes a one-shot 'log this to Obsidian' gesture"
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.unstarAfterPull)
					.onChange(async (value) => {
						this.plugin.settings.unstarAfterPull = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Daily Note integration")
			.setDesc(
				"Automatically insert article lists when new notes are created in the Periodic Notes folder"
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.dailyNoteIntegration)
					.onChange(async (value) => {
						this.plugin.settings.dailyNoteIntegration = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Periodic Notes folder")
			.setDesc("Path to your Periodic/Daily Notes folder (e.g., Daily Notes/)")
			.addText((text) =>
				text
					.setPlaceholder("Daily Notes/")
					.setValue(this.plugin.settings.dailyNoteFolder)
					.onChange(async (value) => {
						this.plugin.settings.dailyNoteFolder = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Protected folders")
			.setDesc(
				"One folder path per line. Notes in these folders are never modified automatically — use this for template folders (Templater, Periodic Notes, etc.). The core Templates folder is protected automatically."
			)
			.addTextArea((text) =>
				text
					.setPlaceholder("Templates/\nMeta/Templates/")
					.setValue((this.plugin.settings.excludedFolders || []).join("\n"))
					.onChange(async (value) => {
						this.plugin.settings.excludedFolders = value
							.split(/\r?\n/)
							.map((line) => line.trim())
							.filter((line) => line.length > 0);
						await this.plugin.saveSettings();
					})
			);

		containerEl.createEl("h3", { text: "Template Variables" });
		containerEl.createEl("p", {
			text: "Use these in your Core Templates or Periodic Notes templates:",
		});

		const varList = containerEl.createEl("ul");
		[
			"{{freshrss:starred}} — Everything currently starred",
			"{{freshrss:starred-new}} — Starred since the last pull (the daily 'actually read' log)",
			"{{freshrss:starred-backlog}} — Backlog of starred articles not yet pulled since the last pull",
			"{{freshrss:unread}} — All currently unread articles",
			"{{freshrss:list:<Label>}} — Managed running list for a label: place it anywhere in a note; it anchors a self-updating section there",
			"{{freshrss:label:<Label>}} — One-off insertion of all articles with that label (not auto-updating)",
		].forEach((item) => varList.createEl("li", { text: item }));

		containerEl.createEl("h3", { text: "Article Template Variables" });
		containerEl.createEl("p", {
			text: "Use these inside the article template above:",
		});

		const articleVarList = containerEl.createEl("ul");
		[
			"{{title}} — Article title",
			"{{url}} — Article URL",
			"{{feedTitle}} — Feed name",
			"{{publishedDate}} — Publication date (YYYY-MM-DD)",
			"{{crawledDate}} — Date FreshRSS fetched the article (YYYY-MM-DD)",
			"{{excerpt}} — Short plain-text excerpt",
		].forEach((item) => articleVarList.createEl("li", { text: item }));

		containerEl.createEl("h3", { text: "Label → Note mappings" });
		containerEl.createEl("p", {
			text:
				"Each mapping maintains a running article list for a FreshRSS label. " +
				"The mapped note gets a marked section that is rewritten with the current " +
				"label contents — on open (with a cooldown) and/or on an interval, whichever you enable.",
		});

		const mappingsEl = containerEl.createDiv("freshrss-mappings");
		this.renderMappings(mappingsEl);

		new Setting(containerEl)
			.setName("Refresh mapped notes on open")
			.setDesc("Fetch fresh label contents each time a mapped note is opened (subject to the cooldown)")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.refreshOnOpen)
					.onChange(async (value) => {
						this.plugin.settings.refreshOnOpen = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Open cooldown (minutes)")
			.setDesc("Minimum minutes between server fetches for the same mapped note when reopening it")
			.addText((text) =>
				text
					.setValue(String(this.plugin.settings.openCooldownMinutes))
					.onChange(async (value) => {
						const n = parseInt(value, 10);
						if (Number.isFinite(n) && n >= 0) {
							this.plugin.settings.openCooldownMinutes = n;
							await this.plugin.saveSettings();
						}
					})
			);

		new Setting(containerEl)
			.setName("Background refresh interval (minutes, 0 = off)")
			.setDesc("Also refresh all mapped notes on a timer while Obsidian runs. 0 disables.")
			.addDropdown((dropdown) =>
				dropdown
					.addOption("0", "Off")
					.addOption("15", "Every 15 minutes")
					.addOption("30", "Every 30 minutes")
					.addOption("60", "Every 60 minutes")
					.setValue(String(this.plugin.settings.autoRefreshIntervalMinutes))
					.onChange(async (value) => {
						this.plugin.settings.autoRefreshIntervalMinutes = parseInt(value, 10);
						await this.plugin.saveSettings();
						this.plugin.setupAutoRefresh();
					})
			);
	}

	private renderMappings(container: HTMLElement): void {
		container.empty();

		const mappings = this.plugin.settings.labelMappings;

		if (mappings.length === 0) {
			container.createEl("p", {
				text: "No mappings yet. Add one below — pick one of your live FreshRSS labels and the note to maintain.",
			});
		}

		for (const mapping of mappings) {
			const row = new Setting(container)
				.setName(mapping.label)
				.setClass("freshrss-mapping-row");

			row.addText((text) => {
				text
					.setValue(mapping.notePath)
					.setPlaceholder("Reading Lists/AI Ethics.md")
					.onChange(async (value) => {
						mapping.notePath = value.trim();
						await this.plugin.saveSettings();
					});
				new NotePathSuggest(
					this.app,
					text.inputEl,
					async (path) => {
						mapping.notePath = path;
						await this.plugin.saveSettings();
					}
				);
			});

			row.addExtraButton((btn) =>
				btn
					.setIcon("trash")
					.setTooltip("Remove mapping (note file is left untouched)")
					.onClick(async () => {
						this.plugin.settings.labelMappings = mappings.filter(
							(m) => !(m.label === mapping.label && m.notePath === mapping.notePath)
						);
						await this.plugin.saveSettings();
						this.renderMappings(container);
					})
			);
		}

		// ---- add row ----
		let chosenLabel = "";
		let notePathValue = "";

		const addRow = new Setting(container).setName("Add mapping").setClass("freshrss-mapping-add");

		addRow.addDropdown((dropdown) =>
			dropdown
				.addOption("", "Choose label…")
				.onChange(async (value) => {
					chosenLabel = value;
				})
		).then((setting) => {
			// populate options after construction (labels may load async)
			const dd = setting.components[setting.components.length - 1] as any;
			if (dd && dd.selectEl) {
				for (const label of this.plugin.availableLabels) {
					dd.selectEl.createEl("option", { value: label, text: label });
				}
			}
		});

		addRow.addText((text) => {
			text.setPlaceholder("Reading Lists/AI Ethics.md").onChange((value) => {
				notePathValue = value;
			});
			new NotePathSuggest(this.app, text.inputEl, (path) => {
				notePathValue = path;
			});
		});

		addRow.addExtraButton((btn) =>
			btn
				.setIcon("plus")
				.setTooltip("Add mapping")
				.onClick(async () => {
					if (!chosenLabel || !notePathValue.trim()) {
						new Notice("Pick a label and enter a note path first");
						return;
					}
					if (mappings.some((m) => m.label === chosenLabel)) {
						new Notice("That label already has a mapping");
						return;
					}
					this.plugin.settings.labelMappings.push({
						label: chosenLabel,
						notePath: notePathValue.trim(),
					});
					await this.plugin.saveSettings();
					this.renderMappings(container);
				})
		);

		new Setting(container)
			.setName("Labels")
			.setDesc("Reload the label list from your FreshRSS account; the dropdown updates immediately")
			.addButton((button) =>
				button
					.setButtonText("Refresh labels")
					.onClick(async () => {
						button.setDisabled(true);
						try {
							await this.plugin.loadAvailableLabels();
							const count = this.plugin.availableLabels.length;
							new Notice(
								count
									? `Loaded ${count} label(s) — dropdown updated`
									: "No labels found. Either the account has no applied labels, or the connection failed (check console for details).",
								8000
							);
						} finally {
							button.setDisabled(false);
							// Repopulate the add-mapping dropdown right away
							this.renderMappings(container);
						}
					})
			);
	}
}
