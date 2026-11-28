import { App, PluginSettingTab, Setting } from "obsidian";
import FreshRSSPlugin from "./main";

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
			.setDesc("Maximum number of starred articles to fetch (max 1000)")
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
				"Template for each article. Variables: {{title}}, {{url}}, {{feedTitle}}, {{publishedDate}}, {{starredDate}}, {{excerpt}}"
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
				"When inserting starred articles, remove the star from FreshRSS afterwards — the star becomes a one-shot 'log this to Obsidian' gesture"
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

		containerEl.createEl("h3", { text: "Template Variables" });
		containerEl.createEl("p", {
			text: "Use these in your Core Templates or Periodic Notes templates:",
		});

		const varList = containerEl.createEl("ul");
		[
			"{{freshrss:starred}} — Everything currently starred",
			"{{freshrss:starred-yesterday}} — Articles starred yesterday (the 'actually read' log)",
			"{{freshrss:starred-today}} — Articles starred today",
			"{{freshrss:starred-week}} — Articles starred in the last 7 days",
			"{{freshrss:starred-month}} — Articles starred in the last 30 days",
			"{{freshrss:unread}} — All currently unread articles",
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
			"{{starredDate}} — Date you starred (i.e. read) the article (YYYY-MM-DD)",
			"{{excerpt}} — Short plain-text excerpt",
		].forEach((item) => articleVarList.createEl("li", { text: item }));
	}
}
